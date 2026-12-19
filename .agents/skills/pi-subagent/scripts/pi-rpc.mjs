#!/usr/bin/env node
/**
 * Minimal disk-backed RPC bridge & event sentinel for headless `pi --mode rpc`.
 *
 * Files inside <stateDir> (default: .tmp/pi-subagents/<name>):
 *   inbox.jsonl   - append-only commands written by `send` / `stop`
 *   events.jsonl  - append-only { seq, ts, event } lines emitted by `pi`
 *   cursor.txt    - last event seq consumed by `wait`
 *   meta.json     - daemon/child PID and lifecycle state
 *
 * Uses append-only files instead of Unix sockets so it works reliably on FUSE
 * workspaces without 108-byte socket path limits.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";

function usage() {
  console.error(`Usage:
  pi-rpc.mjs start <name> [--state-dir <dir>] [--cwd <dir>] -- [pi args...]
  pi-rpc.mjs send  <name> [--state-dir <dir>] <prompt|steer|follow_up|abort|reply|confirm|raw> [args...]
  pi-rpc.mjs wait  <name> [--state-dir <dir>] [--after <seq>] [--types <csv>] [--timeout <sec>]
  pi-rpc.mjs status <name> [--state-dir <dir>]
  pi-rpc.mjs stop  <name> [--state-dir <dir>]`);
  process.exit(2);
}

function parseCommon(args) {
  const name = args[0];
  if (!name || name.startsWith("-")) usage();
  let stateDir = path.resolve(process.cwd(), ".tmp", "pi-subagents", name);
  let cwd = process.cwd();
  let after = null;
  let types = ["extension_ui_request", "agent_end", "process_exit"];
  let timeoutSec = 0;
  const rest = [];
  let piArgs = [];

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      piArgs = args.slice(i + 1);
      break;
    } else if (a === "--state-dir") {
      stateDir = path.resolve(args[++i]);
    } else if (a === "--cwd") {
      cwd = path.resolve(args[++i]);
    } else if (a === "--after") {
      after = Number(args[++i]);
    } else if (a === "--types") {
      types = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--timeout") {
      timeoutSec = Number(args[++i]);
    } else {
      rest.push(a);
    }
  }
  return { name, stateDir, cwd, after, types, timeoutSec, rest, piArgs };
}

function pathsFor(stateDir) {
  return {
    inbox: path.join(stateDir, "inbox.jsonl"),
    events: path.join(stateDir, "events.jsonl"),
    cursor: path.join(stateDir, "cursor.txt"),
    meta: path.join(stateDir, "meta.json"),
    stderr: path.join(stateDir, "stderr.log"),
  };
}

function writeMeta(metaPath, data) {
  fs.writeFileSync(metaPath, JSON.stringify(data, null, 2) + "\n");
}

function extractAssistantText(event) {
  const msgs = Array.isArray(event?.messages) ? event.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role === "assistant") {
      if (typeof m.content === "string") return m.content;
      if (Array.isArray(m.content)) {
        return m.content
          .filter((b) => b?.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("");
      }
    }
  }
  return null;
}

function cmdStart(opts) {
  const { name, stateDir, cwd, piArgs } = opts;
  fs.mkdirSync(stateDir, { recursive: true });
  const p = pathsFor(stateDir);

  // Fresh files for a new run
  fs.writeFileSync(p.inbox, "");
  fs.writeFileSync(p.events, "");
  fs.writeFileSync(p.cursor, "0\n");
  fs.writeFileSync(p.stderr, "");

  const finalArgs = piArgs.includes("--mode") ? [...piArgs] : ["--mode", "rpc", ...piArgs];
  const child = spawn("pi", finalArgs, { cwd, stdio: ["pipe", "pipe", "pipe"] });

  let seq = 0;
  const appendEvent = (event) => {
    seq += 1;
    const record = { seq, ts: Date.now(), event };
    fs.appendFileSync(p.events, JSON.stringify(record) + "\n");
  };

  const meta = {
    name,
    daemonPid: process.pid,
    piPid: child.pid,
    cwd,
    stateDir,
    status: "running",
    startedAt: new Date().toISOString(),
  };
  writeMeta(p.meta, meta);
  console.log(JSON.stringify({ status: "started", name, piPid: child.pid, stateDir }));

  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      appendEvent(JSON.parse(line));
    } catch {
      appendEvent({ type: "raw_stdout", line });
    }
  });

  child.stderr.on("data", (chunk) => {
    fs.appendFileSync(p.stderr, chunk);
  });

  let inboxOffset = 0;
  let inboxBuf = "";
  const drainInbox = () => {
    let stat;
    try {
      stat = fs.statSync(p.inbox);
    } catch {
      return;
    }
    if (stat.size <= inboxOffset) return;
    const fd = fs.openSync(p.inbox, "r");
    try {
      const len = stat.size - inboxOffset;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, inboxOffset);
      inboxOffset = stat.size;
      inboxBuf += buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const lines = inboxBuf.split("\n");
    inboxBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let cmd;
      try {
        cmd = JSON.parse(line);
      } catch {
        continue;
      }
      if (cmd.type === "__shutdown__") {
        try {
          child.stdin.end();
        } catch {}
        setTimeout(() => {
          if (!child.killed) {
            try { child.kill("SIGTERM"); } catch {}
          }
        }, 500).unref();
        return;
      }
      if (!child.stdin.destroyed) {
        child.stdin.write(JSON.stringify(cmd) + "\n");
      }
    }
  };

  const pollTimer = setInterval(drainInbox, 100);
  let watcher = null;
  try {
    watcher = fs.watch(stateDir, () => drainInbox());
  } catch {}

  const cleanup = () => {
    clearInterval(pollTimer);
    if (watcher) {
      try { watcher.close(); } catch {}
    }
  };

  child.on("exit", (code, signal) => {
    cleanup();
    appendEvent({ type: "process_exit", code, signal });
    writeMeta(p.meta, {
      ...meta,
      status: "exited",
      exitCode: code,
      exitSignal: signal,
      exitedAt: new Date().toISOString(),
    });
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    try { child.kill("SIGTERM"); } catch {}
  });
  process.on("SIGINT", () => {
    try { child.kill("SIGINT"); } catch {}
  });
}

function cmdSend(opts) {
  const { stateDir, rest } = opts;
  const p = pathsFor(stateDir);
  if (!fs.existsSync(p.inbox)) {
    console.error(`No active inbox at ${p.inbox}`);
    process.exit(1);
  }
  const kind = rest[0];
  if (!kind) usage();

  let payload;
  const id = `cmd-${Date.now()}`;
  switch (kind) {
    case "prompt":
      payload = { id, type: "prompt", message: rest.slice(1).join(" ") };
      break;
    case "steer":
      payload = { id, type: "steer", message: rest.slice(1).join(" ") };
      break;
    case "follow_up":
      payload = { id, type: "follow_up", message: rest.slice(1).join(" ") };
      break;
    case "abort":
      payload = { id, type: "abort" };
      break;
    case "get_state":
      payload = { id, type: "get_state" };
      break;
    case "reply":
      payload = { type: "extension_ui_response", id: rest[1], value: rest.slice(2).join(" ") };
      break;
    case "confirm":
      payload = { type: "extension_ui_response", id: rest[1], confirmed: rest[2] === "true" };
      break;
    case "cancel":
      payload = { type: "extension_ui_response", id: rest[1], cancelled: true };
      break;
    case "raw":
      payload = JSON.parse(rest.slice(1).join(" "));
      break;
    default:
      usage();
  }
  fs.appendFileSync(p.inbox, JSON.stringify(payload) + "\n");
  console.log(JSON.stringify({ sent: true, payload }));
}

function cmdWait(opts) {
  const { stateDir, after, types, timeoutSec } = opts;
  const p = pathsFor(stateDir);
  const typeSet = new Set(types);

  let cursor = after;
  if (cursor === null) {
    try {
      cursor = Number(fs.readFileSync(p.cursor, "utf8").trim()) || 0;
    } catch {
      cursor = 0;
    }
  }

  const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : 0;

  const check = () => {
    if (fs.existsSync(p.events)) {
      const lines = fs.readFileSync(p.events, "utf8").split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.seq <= cursor) continue;
        const evType = rec.event?.type;
        if (typeSet.has(evType)) {
          fs.writeFileSync(p.cursor, `${rec.seq}\n`);
          const out = {
            seq: rec.seq,
            type: evType,
            ts: rec.ts,
          };
          if (evType === "agent_end") {
            out.assistantText = extractAssistantText(rec.event);
          } else {
            out.event = rec.event;
          }
          console.log(JSON.stringify(out, null, 2));
          process.exit(0);
        }
      }
    }
    if (deadline > 0 && Date.now() >= deadline) {
      console.log(JSON.stringify({ type: "wait_timeout", after: cursor }));
      process.exit(124);
    }
  };

  check();
  setInterval(check, 150);
}

function cmdStatus(opts) {
  const p = pathsFor(opts.stateDir);
  if (!fs.existsSync(p.meta)) {
    console.log(JSON.stringify({ status: "not_found", stateDir: opts.stateDir }));
    process.exit(1);
  }
  const meta = JSON.parse(fs.readFileSync(p.meta, "utf8"));
  let lastSeq = 0;
  let lastType = null;
  if (fs.existsSync(p.events)) {
    const lines = fs.readFileSync(p.events, "utf8").trim().split("\n").filter(Boolean);
    if (lines.length > 0) {
      try {
        const last = JSON.parse(lines[lines.length - 1]);
        lastSeq = last.seq;
        lastType = last.event?.type ?? null;
      } catch {}
    }
  }
  console.log(JSON.stringify({ ...meta, lastSeq, lastType }, null, 2));
}

function cmdStop(opts) {
  const p = pathsFor(opts.stateDir);
  if (fs.existsSync(p.inbox)) {
    fs.appendFileSync(p.inbox, JSON.stringify({ type: "__shutdown__" }) + "\n");
  }
  console.log(JSON.stringify({ stopping: true, stateDir: opts.stateDir }));
}

const [subcmd, ...restArgs] = process.argv.slice(2);
if (!subcmd) usage();
const opts = parseCommon(restArgs);

switch (subcmd) {
  case "start":
    cmdStart(opts);
    break;
  case "send":
    cmdSend(opts);
    break;
  case "wait":
    cmdWait(opts);
    break;
  case "status":
    cmdStatus(opts);
    break;
  case "stop":
    cmdStop(opts);
    break;
  default:
    usage();
}
