#!/usr/bin/env node
/**
 * Dojo Runtime MCP Server (Zero-dependency JSON-RPC 2.0 over stdio).
 *
 * Exposes AI-Native Dojo capabilities to Coding Agents (Cursor, Claude, Codex, etc.):
 *  - `get_engine_manifest`: reads/regenerates `.dojo/manifest.json` (offline-capable)
 *  - `get_scene_graph`: queries active Dojo scene/prefab hierarchy & transforms
 *  - `inspect_entity`: inspects entity components, world pose & live PIE script state
 *  - `execute_command`: runs undoable CommandBus mutations (create/delete/transform/attachScript/etc.)
 *  - `control_pie`: plays, pauses, single-steps, or stops PIE in the live editor
 *  - `get_console_logs`: reads recent engine & script console logs/errors
 *  - `capture_viewport_screenshot`: captures the live 3D WebGL viewport as PNG image content
 *
 * Usage:
 *   npm run mcp
 *   (Optional env: DOJO_DEV_URL=http://127.0.0.1:5173)
 */
import fs from 'node:fs';
import path from 'node:path';
import { generateEngineManifest } from './generate_engine_manifest.mjs';

const DEV_URL = (process.env.DOJO_DEV_URL || 'http://localhost:5173').replace(
  /\/+$/,
  '',
);
const MANIFEST_PATH = path.resolve(process.cwd(), '.dojo/manifest.json');

const TOOLS = [
  {
    name: 'get_engine_manifest',
    description:
      'Returns the Dojo Engine Capability Manifest (all built-in component schemas, user script props/signals, asset inventory, and CommandBus commands). Set refresh=true to regenerate from disk.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Regenerate manifest from source before returning.' },
      },
    },
  },
  {
    name: 'get_scene_graph',
    description:
      'Queries the currently active Dojo Scene or Prefab world, including playState, worldSettings, and all entities with world poses and attached components.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'inspect_entity',
    description:
      'Inspects a single entity in the active Dojo world, returning local/world transforms, component props, and live PIE script state/faults.',
    inputSchema: {
      type: 'object',
      required: ['entityId'],
      properties: {
        entityId: { type: 'string', description: 'Stable entity id (e.g. demo_beacon or demo_sliding_gate/door_panel).' },
      },
    },
  },
  {
    name: 'execute_command',
    description:
      'Executes an undoable Dojo CommandBus scene mutation (e.g. scene.createEntity, scene.setTransform, entity.addComponent, entity.attachScript, entity.setComponentProp).',
    inputSchema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: {
          type: 'object',
          description: 'CommandBus payload with `type` and fields (see manifest.commands).',
        },
        save: {
          type: 'boolean',
          description: 'If true, saves the scene asset to disk immediately after executing.',
        },
      },
    },
  },
  {
    name: 'control_pie',
    description: 'Controls Play In Editor (PIE) in the live Dojo viewport.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { enum: ['play', 'pause', 'step', 'stop'] },
        frames: { type: 'number', description: 'Number of frames when action is "step" (default 1).' },
      },
    },
  },
  {
    name: 'list_editor_clients',
    description: 'Lists connected editor client IDs and browser user agents. Select the intended device before diagnosing or controlling a multi-client session.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_runtime_diagnostics',
    description: 'Reads browser visibility, canvas attachment/size and native frame telemetry without changing runtime state.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_console_logs',
    description: 'Reads recent Dojo engine and TypeScript script console logs and runtime errors.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max entries to return (default 80).' },
        level: { enum: ['all', 'verbose', 'info', 'warn', 'error'], description: 'Verbose entries are only recorded while Capture verbose is enabled in the editor Console.' },
        category: { enum: ['all', 'engine', 'wasm', 'assets', 'scene', 'pie', 'script-load', 'script-runtime'] },
      },
    },
  },
  {
    name: 'capture_viewport_screenshot',
    description: 'Captures a PNG screenshot of the live Dojo 3D WebGL viewport for visual verification.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'capture_vfx_contact_sheet',
    description:
      'Loads a Dojo VFX asset (*.dvfx.json) in the isolated preview stage, deterministically seeks to 4 timestamps, renders through LFPStylePipeline (HDR + Bloom + Depth Resolve), and returns a labeled 2x2 PNG contact sheet for AI visual self-inspection.',
    inputSchema: {
      type: 'object',
      required: ['assetPath'],
      properties: {
        assetPath: {
          type: 'string',
          description: 'Relative asset path under assets/ (e.g. "vfx/VFX_FireSlash.dvfx.json").',
        },
        times: {
          type: 'array',
          items: { type: 'number' },
          minItems: 4,
          maxItems: 4,
          description: 'Optional 4 timestamps in seconds (defaults to 8%, 28%, 55%, 85% of duration).',
        },
        cameraDistance: { type: 'number', description: 'Preview orbit camera distance in meters (default 3.6).' },
        pitchDeg: { type: 'number', description: 'Camera pitch angle in degrees (default 20).' },
        yawDeg: { type: 'number', description: 'Camera yaw angle in degrees (default 32).' },
        showGround: { type: 'boolean', description: 'Show ground reference disc for depth-intersection inspection (default true).' },
        showSilhouette: { type: 'boolean', description: 'Show reference character silhouette (default false).' },
        seed: { type: 'number', description: 'Deterministic PRNG seed (default 1337).' },
        params: { type: 'object', description: 'Optional exposed user parameter overrides.' },
      },
    },
  },
];

// All browser-bound tools accept the same explicit device selector.
for (const tool of TOOLS) {
  if (tool.name === 'get_engine_manifest' || tool.name === 'list_editor_clients') continue;
  tool.inputSchema.properties.clientId = { type: 'string', description: 'Connected editor ID from list_editor_clients; prevents routing to a different device.' };
}

async function callDevBridge(method, params = {}) {
  const { clientId, ...runtimeParams } = params;
  const res = await fetch(`${DEV_URL}/__dojo_mcp/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params: runtimeParams, clientId }),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Dojo dev bridge error (${res.status})`);
  }
  return data.result;
}

async function handleToolCall(name, args = {}) {
  if (name === 'list_editor_clients') {
    const res = await fetch(`${DEV_URL}/__dojo_mcp/status`);
    if (!res.ok) throw new Error(`Dojo dev bridge error (${res.status})`);
    return { content: [{ type: 'text', text: JSON.stringify(await res.json(), null, 2) }] };
  }
  if (name === 'get_engine_manifest') {
    let manifest;
    if (args.refresh || !fs.existsSync(MANIFEST_PATH)) {
      manifest = await generateEngineManifest({ quiet: true });
    } else {
      manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(manifest, null, 2) }],
    };
  }

  if (name === 'capture_viewport_screenshot') {
    const res = await callDevBridge('capture_viewport_screenshot', { clientId: args.clientId });
    return {
      content: [
        {
          type: 'image',
          data: res.base64,
          mimeType: res.mimeType || 'image/png',
        },
      ],
    };
  }

  if (name === 'capture_vfx_contact_sheet') {
    const res = await callDevBridge('capture_vfx_contact_sheet', args);
    return {
      content: [
        {
          type: 'image',
          data: res.base64,
          mimeType: res.mimeType || 'image/png',
        },
        {
          type: 'text',
          text: JSON.stringify({
            assetPath: args.assetPath,
            duration: res.duration,
            timestamps: res.timestamps,
          }),
        },
      ],
    };
  }

  const result = await callDevBridge(name, args);
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
  };
}

function writeMessage(obj) {
  const payload = JSON.stringify(obj);
  process.stdout.write(payload + '\n');
}

async function handleJsonRpc(req) {
  const { id, method, params } = req;
  if (method === 'notifications/initialized') return;

  try {
    if (method === 'initialize') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'dojo-runtime-mcp', version: '0.1.0' },
        },
      });
      return;
    }

    if (method === 'tools/list') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolResult = await handleToolCall(
        params?.name,
        params?.arguments ?? {},
      );
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: toolResult,
      });
      return;
    }

    if (method === 'ping') {
      writeMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (id !== undefined) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (id !== undefined) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: err instanceof Error ? err.message : String(err),
            },
          ],
        },
      });
    }
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newlineIdx;
  while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newlineIdx).trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      void handleJsonRpc(msg);
    } catch {
      // ignore malformed frames
    }
  }
});
