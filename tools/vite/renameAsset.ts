import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import ts from 'typescript';
import { AssetReferenceIndex, QueryError } from './assetReferenceIndex';
import { assetPath, extractReferences, isSource, scriptFields } from './referenceExtractors';
import type { RenameDocument } from '../../src/engine/assets/AssetRename';
import type { ReferenceLocation } from '../../src/engine/assets/AssetReferences';

type Edit = { start: number; end: number; value: string };
const conflict = (message: string): never => {
  throw new QueryError(409, message);
};
const exists = (f: string) => !!fs.lstatSync(f, { throwIfNoEntry: false }); // includes dangling symlinks
// Some project mounts (including FUSE) don't implement hard links. Both paths must be no-clobber.
function linkOrCopy(src: string, dest: string) {
  try {
    fs.linkSync(src, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw e;
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  }
}
const meta = (p: string) => p.replace(/\.(?:glb|gltf)$/i, '.dmesh.json');
const extension = (p: string) => p.match(/(?:\.d[^.\/]+\.json|\.d\.ts|\.[^.\/]+)$/i)?.[0] ?? '';

// Include membership as well as versions: a newly created referencer also invalidates a plan.
function snapshot(root: string, extra: Set<string>) {
  const stamps = new Map<string, string>();
  function walk(dir: string) {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && (extra.has(p) || isSource(p))) {
        const s = fs.lstatSync(path.join(root, p), { bigint: true });
        stamps.set(p, `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`);
      }
    }
  }
  walk('');
  return stamps;
}

/** Locate exact JSON tokens (including override *keys*), never reserialize unrelated data. */
function jsonEdits(text: string, rows: ReferenceLocation[], moves: Map<string, string>): Edit[] {
  JSON.parse(text);
  const ast = ts.parseJsonText('asset.json', text);
  const stmt = ast.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt)) throw Error('Expected JSON document');
  const maps = new Map<ts.ObjectLiteralExpression, Map<string, ts.PropertyAssignment>>();
  function properties(obj: ts.ObjectLiteralExpression) {
    let map = maps.get(obj);
    if (!map) {
      map = new Map();
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name) || map.has(prop.name.text))
          throw Error('Ambiguous JSON property');
        map.set(prop.name.text, prop);
      }
      maps.set(obj, map);
    }
    return map;
  }
  return rows.map((row) => {
    const keys = row.fieldPath
      .slice(1)
      .split('/')
      .map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'));
    let node: ts.Expression | undefined = stmt.expression;
    const next = moves.get(row.targetPath)!;
    for (const [i, key] of keys.entries()) {
      if (node && ts.isObjectLiteralExpression(node)) {
        const map = properties(node),
          prop = map.get(key);
        if (row.usage === 'overrideKey' && i === keys.length - 1) {
          if (map.has(next)) conflict(`Override key already exists: ${next}`);
          node = prop?.name as ts.StringLiteral | undefined;
        } else node = prop?.initializer;
      } else node = node && ts.isArrayLiteralExpression(node) ? node.elements[Number(key)] : undefined;
    }
    if (!node || !ts.isStringLiteral(node) || assetPath(node.text) !== row.targetPath)
      throw Error(`Reference no longer matches ${row.fieldPath}`);
    return { start: node.getStart(ast), end: node.end, value: next };
  });
}

function patchText(p: string, text: string, rows: ReferenceLocation[], moves: Map<string, string>) {
  let edits: Edit[];
  if (p.toLowerCase().endsWith('.ts')) {
    const literals = new Map<string, { start: number; end: number; old: string }>();
    scriptFields(p, text, (key, old, start, end) => literals.set(key, { old, start, end }));
    edits = rows.map((row) => {
      const literal = literals.get(row.fieldPath);
      if (!literal || assetPath(literal.old) !== row.targetPath) throw Error('Script default changed');
      return { ...literal, value: moves.get(row.targetPath)! };
    });
  } else edits = jsonEdits(text, rows, moves);
  const parts: string[] = [];
  let pos = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (pos > edit.start) throw Error('Overlapping reference fields');
    parts.push(text.slice(pos, edit.start), JSON.stringify(edit.value));
    pos = edit.end;
  }
  return parts.join('') + text.slice(pos);
}

/** Use the same declared-field extractors for drafts, baselines and undo documents. Never write them. */
export async function rewriteRenameDocuments(root: string, documents: RenameDocument[], moves: Map<string, string>) {
  const ids = new Set<string>();
  const definitions = new Map<string, RenameDocument>();
  for (const document of documents) {
    if (!document || typeof document.id !== 'string' || ids.has(document.id) ||
        assetPath(document.path) !== document.path || typeof document.text !== 'string') {
      throw new QueryError(400, 'Invalid or duplicate editor draft');
    }
    ids.add(document.id);
    if (document.role !== 'history') definitions.set(`${document.scope ?? ''}:${document.role ?? 'current'}:${document.path}`, document);
  }
  const definitionCache = new Map<string, Promise<Record<string, any>>>();
  const load = (p: string, role: string, scope: string): Promise<Record<string, any>> => {
    const key = JSON.stringify([scope, role, p]);
    let pending = definitionCache.get(key);
    if (!pending) { pending = readDefinition(p, role, scope); definitionCache.set(key, pending); }
    return pending;
  };
  const readDefinition = async (p: string, role: string, scope: string): Promise<Record<string, any>> => {
    if (assetPath(p) !== p) throw Error(`Invalid definition path: ${p}`);
    if (role === 'history' && p.toLowerCase().endsWith('.ts')) {
      // Undo may refer to fields introduced or removed by an unsaved script schema.
      return { ...await load(p, 'baseline', scope), ...await load(p, 'current', scope) };
    }
    const draft = definitions.get(`${scope}:${role === 'history' ? 'current' : role}:${p}`);
    let text = draft?.text;
    if (text === undefined) {
      const file = fs.realpathSync(path.join(root, p));
      if (!file.startsWith(root + path.sep)) throw Error('Definition outside asset root');
      text = fs.readFileSync(file, 'utf8');
    }
    return p.toLowerCase().endsWith('.ts') ? scriptFields(p, text) : JSON.parse(text);
  };
  const patched: RenameDocument[] = [];
  for (const document of documents) {
    const { path: p, text } = document;
    let next = text;
    if (isSource(p)) {
      // A temporarily incomplete unrelated script need not block renaming another asset.
      let candidate = true;
      if (p.toLowerCase().endsWith('.ts')) {
        candidate = false;
        const ast = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
          if (ts.isStringLiteralLike(node) && moves.has(assetPath(node.text) ?? '')) candidate = true;
          ts.forEachChild(node, visit);
        };
        visit(ast);
      }
      if (candidate) try {
        const doc = p.toLowerCase().endsWith('.ts') ? scriptFields(p, text) : JSON.parse(text);
        const role = document.role ?? 'current';
        const result = await extractReferences(p, doc, dependency => load(dependency, role, document.scope ?? ''));
        if (result.warnings.length) throw Error(result.warnings.join('; '));
        const rows = result.edges.filter(row => moves.has(row.targetPath));
        if (rows.length) next = patchText(p, text, rows, moves);
      } catch (error) {
        conflict(`Cannot update editor draft ${p} (${document.id}): ${error instanceof Error ? error.message : error}`);
      }
    }
    patched.push({ ...document, path: moves.get(p) ?? p, text: next });
  }
  return patched;
}

async function stage(
  root: string,
  p: string,
  file: string,
  rows: ReferenceLocation[],
  moves: Map<string, string>,
) {
  const src = path.join(root, p);
  const decode = (b: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b);
  if (p.toLowerCase().endsWith('.danim')) {
    const fd = fs.openSync(src, 'r');
    let offset: number;
    try {
      const read = (at: number, n: number) => {
        const buf = Buffer.alloc(n);
        for (let i = 0; i < n; ) {
          const bytes = fs.readSync(fd, buf, i, n - i, at + i);
          if (!bytes) throw Error('Truncated DANIM');
          i += bytes;
        }
        return buf;
      };
      const header = read(0, 16),
        size = header.readUInt32LE(8);
      offset = 16 + size;
      if (
        header.readUInt32LE(0) !== 0x4d4e4144 ||
        header.readUInt16LE(4) !== 1 ||
        size % 4 ||
        offset + header.readUInt32LE(12) > fs.fstatSync(fd).size
      )
        throw Error('Invalid DANIM');
      const json = Buffer.from(patchText(p, decode(read(16, size)).trimEnd(), rows, moves));
      const pad = Buffer.alloc((4 - (json.length % 4)) % 4, 0x20);
      header.writeUInt32LE(json.length + pad.length, 8);
      fs.writeFileSync(file, Buffer.concat([header, json, pad]));
    } finally {
      fs.closeSync(fd);
    }
    await pipeline(
      fs.createReadStream(src, { start: offset }),
      fs.createWriteStream(file, { flags: 'a' }),
    );
  } else fs.writeFileSync(file, patchText(p, decode(fs.readFileSync(src)), rows, moves));
  fs.chmodSync(file, fs.statSync(src).mode & 0o777);
}

/** Process-level transaction. Stage outside assets; no await between final validation and commit. */
export async function renameAsset(
  rootDir: string,
  tmpDir: string,
  index: AssetReferenceIndex,
  from: string,
  to: string,
  protectedPaths: readonly string[] = [],
  scriptWorkspaceOpen = false,
  beforeCommit: () => void = () => {},
  preview = false,
  documents: RenameDocument[] = [],
) {
  if (
    ![from, to].every(
      (p) =>
        typeof p === 'string' &&
        !!p &&
        assetPath(p) === p &&
        !p.split('/').some((s) => s.startsWith('.')),
    ) ||
    from === to ||
    path.posix.dirname(from) !== path.posix.dirname(to) ||
    !extension(from) ||
    extension(from) !== extension(to)
  )
    throw new QueryError(400, 'Rename must keep the directory and asset extension');
  const root = fs.realpathSync(rootDir),
    abs = (p: string) => path.join(root, p);
  if (fs.realpathSync(path.dirname(abs(from))) !== path.dirname(abs(from)))
    conflict('Cannot rename through a symbolic link');
  if (!fs.lstatSync(abs(from), { throwIfNoEntry: false })?.isFile())
    throw new QueryError(404, 'Asset file not found');
  const moves = new Map([[from, to]]);
  if (meta(from) !== from) {
    if (exists(abs(meta(to)))) conflict(`Destination metadata exists: ${meta(to)}`);
    if (exists(abs(meta(from)))) moves.set(meta(from), meta(to));
  }
  const otherModel = (p: string) =>
    p.replace(/\.(glb|gltf)$/i, (_, ext: string) => (ext.toLowerCase() === 'glb' ? '.gltf' : '.glb'));
  const assertDestinations = () => {
    if (meta(from) !== from && exists(abs(meta(from))) !== moves.has(meta(from)))
      conflict('Model metadata changed; retry');
    if (
      moves.has(meta(from)) &&
      meta(from) !== from &&
      [from, to].some((p) => exists(abs(otherModel(p))))
    )
      conflict('Model metadata would be shared between two models');
    for (const dest of moves.values())
      if (exists(abs(dest))) conflict(`Destination already exists: ${dest}`);
    if (meta(from) !== from && exists(abs(meta(to))))
      conflict(`Destination metadata exists: ${meta(to)}`);
  };
  assertDestinations();
  const relevant = new Set([...moves.keys(), meta(from)]);
  const before = snapshot(root, relevant);
  for (const p of moves.keys()) if (!before.has(p)) conflict(`Not a regular project asset: ${p}`);
  const incoming = await index.verifiedIncoming([...moves.keys(), ...moves.values()]);
  const bySource = new Map<string, ReferenceLocation[]>();
  for (const [old, dest] of moves) {
    if (incoming.get(dest)?.length) conflict(`The new path already has references: ${dest}`);
    for (const row of incoming.get(old) ?? []) {
      if (!before.has(row.sourcePath)) conflict(`Source changed: ${row.sourcePath}`);
      if (!bySource.has(row.sourcePath)) bySource.set(row.sourcePath, []);
      bySource.get(row.sourcePath)!.push(row);
    }
  }
  const affected = new Set([...moves.keys(), ...bySource.keys()]);
  const draftMoves = new Map(moves);
  // An unsaved model sidecar may exist only in memory.
  if (meta(from) !== from) draftMoves.set(meta(from), meta(to));
  const patchedDocuments = await rewriteRenameDocuments(root, documents, draftMoves);
  const summary = {
    documents: patchedDocuments,
    moves: [...draftMoves],
    changed: [...new Set([...affected, ...moves.values()])],
    affected: [...affected],
    files: bySource.size,
    positions: [...bySource.values()].reduce((n, rows) => n + rows.length, 0),
  };
  // Planning never writes files or bypasses the commit-time editor/version guards.
  if (preview) return summary;
  const open = [...affected].find(
    (p) => protectedPaths.includes(p) || (scriptWorkspaceOpen && p.toLowerCase().endsWith('.ts')),
  );
  if (open) conflict(`Save and close the affected editor before renaming: ${open}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpDir, 'asset-rename-'));
  const staged = new Map<string, string>(),
    rollback: (() => void)[] = [];
  let retain = false;
  try {
    for (const [p, rows] of bySource) {
      const file = path.join(dir, `new-${staged.size}`);
      await stage(root, p, file, rows, moves);
      staged.set(p, file);
    }
    const stagingDevice = fs.statSync(dir).dev;
    if ([...affected].some((p) => fs.statSync(abs(p)).dev !== stagingDevice))
      conflict('Rename staging (.tmp) and affected assets must be on the same filesystem');
    assertDestinations();
    const now = snapshot(root, relevant);
    if (now.size !== before.size || [...before].some(([p, stamp]) => now.get(p) !== stamp))
      conflict('Assets changed during rename; retry');
    beforeCommit();
    // If the process is killed, the backup numbers still map unambiguously to their source paths.
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ moves: [...moves], originals: [...affected] }),
    );
    // Preserve originals on the same filesystem. link (unlike rename) never overwrites a destination.
    for (const [old, dest] of moves) {
      linkOrCopy(staged.get(old) ?? abs(old), abs(dest));
      rollback.push(() => fs.unlinkSync(abs(dest)));
    }
    let i = 0;
    for (const p of affected) {
      const orig = abs(p),
        backup = path.join(dir, `original-${i++}`);
      linkOrCopy(orig, backup);
      if (moves.has(p)) {
        fs.unlinkSync(orig);
        rollback.push(() => linkOrCopy(backup, orig));
      } else {
        fs.renameSync(staged.get(p)!, orig);
        rollback.push(() => fs.renameSync(backup, orig));
      }
    }
  } catch (error) {
    const failures = [];
    for (const undo of rollback.reverse())
      try {
        undo();
      } catch (e) {
        failures.push(String(e));
      }
    if (failures.length) {
      retain = true;
      throw Error(`Rename rollback incomplete; originals retained at ${dir}: ${failures.join('; ')}`);
    }
    throw error;
  } finally {
    if (!retain)
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        console.warn(`Could not clean rename staging area ${dir}`, e);
      }
  }
  return summary;
}
