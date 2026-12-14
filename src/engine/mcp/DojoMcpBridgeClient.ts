import { dojoConsole } from '../ConsoleStore';
import { dojoCommandHub, SceneCommand } from '../commands/CommandBus';
import type { DojoEngine } from '../DojoEngine';
import { getSharedWasmKernel } from '../runtime/WasmRuntimeKernel';

interface RpcRequestMessage {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Connects a live browser DojoEngine instance to the localhost Vite MCP bridge
 * (`tools/vite/dojoMcpBridgePlugin.ts`) in development mode.
 * All mutations flow through `dojoCommandHub` so AI tool calls remain undoable via Ctrl+Z.
 */
export function attachDojoMcpBridgeClient(engine: DojoEngine): () => void {
  const isDev = Boolean(
    (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV,
  );
  if (!isDev || typeof EventSource === 'undefined') {
    return () => {};
  }

  const bridgeBase = `${import.meta.env.BASE_URL}__dojo_mcp`;
  const es = new EventSource(`${bridgeBase}/client-stream`);

  const sendResult = async (
    id: string,
    payload: { ok: boolean; result?: unknown; error?: string },
  ) => {
    try {
      await fetch(`${bridgeBase}/client-result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...payload }),
      });
    } catch {
      // ignore transient network errors
    }
  };

  const handleRpc = async (msg: RpcRequestMessage) => {
    const params = msg.params ?? {};
    try {
      let result: unknown;

      switch (msg.method) {
        case 'get_runtime_diagnostics': {
          const canvas = engine.getCanvasElement();
          const runtime = getSharedWasmKernel();
          const rect = canvas?.getBoundingClientRect();
          result = {
            pageUrl: `${location.origin}${location.pathname}`,
            userAgent: navigator.userAgent,
            maxTouchPoints: navigator.maxTouchPoints,
            workspaceMode: engine.getSnapshot().workspaceMode,
            visibility: document.visibilityState,
            focused: document.hasFocus(),
            secureContext: window.isSecureContext,
            webgpuAvailable: 'gpu' in navigator && !!navigator.gpu,
            frameTimeMs: engine.getSnapshot().frameTimeMs,
            telemetry: runtime ? Array.from(runtime.readTelemetry()) : null,
            canvas: canvas && rect ? { connected: canvas.isConnected, width: canvas.width, height: canvas.height,
              clientWidth: rect.width, clientHeight: rect.height,
              display: getComputedStyle(canvas).display, visibility: getComputedStyle(canvas).visibility } : null,
          };
          break;
        }
        case 'get_scene_graph': {
          const target = dojoCommandHub.getActiveTarget();
          const session = engine.getActiveSceneSession();
          const doc = target?.getDoc() ?? session?.doc ?? null;
          result = {
            sessionId: target?.sessionId ?? engine.getSnapshot().activeSceneSessionId,
            playState: engine.getSnapshot().playState,
            worldSettings: doc?.worldSettings ?? null,
            entities: (session?.entities ?? []).map((e) => ({
              id: e.id,
              name: e.name,
              parentId: e.parentId,
              enabled: e.enabled,
              mobility: e.mobility,
              tags: e.tags,
              sourcePrefabPath: e.sourcePrefabPath ?? null,
              worldPose: {
                position: e.transform.position,
                rotationDeg: e.transform.rotation,
                scale: e.transform.scale,
              },
              components: e.components.map((c) => ({
                type: c.type,
                enabled: c.enabled !== false,
                script: c.script,
              })),
            })),
          };
          break;
        }

        case 'inspect_entity': {
          const entityId = String(params.entityId ?? '');
          const session = engine.getActiveSceneSession();
          const entity = session?.entities.find((e) => e.id === entityId);
          if (!entity) {
            throw new Error(`Entity "${entityId}" not found in active scene session`);
          }
          const doc = dojoCommandHub.getActiveTarget()?.getDoc() ?? session?.doc ?? null;
          const authoredEntity = doc?.entities.find((e) => e.id === entityId);
          result = {
            id: entity.id,
            name: entity.name,
            parentId: entity.parentId,
            enabled: entity.enabled,
            mobility: entity.mobility,
            authoredMobility: authoredEntity?.mobility ?? null,
            tags: entity.tags,
            localTransform: entity.transform,
            worldPose: {
              position: entity.transform.position,
              rotationDeg: entity.transform.rotation,
              scale: entity.transform.scale,
            },
            components: entity.components,
            runtimeScripts: [],
          };
          break;
        }

        case 'execute_command': {
          const target = dojoCommandHub.getActiveTarget();
          if (!target) {
            throw new Error('No active scene or prefab editor tab');
          }
          const cmd = params.command as SceneCommand | undefined;
          if (!cmd || typeof cmd.type !== 'string') {
            throw new Error('Missing command payload');
          }
          const execRes = target.executeCommand(cmd);
          if (params.save === true && execRes.ok) {
            await target.save();
          }
          result = {
            ok: execRes.ok,
            createdEntityId: execRes.createdEntityId,
            selectedEntityId: execRes.selectedEntityId,
            error: execRes.error,
          };
          break;
        }

        case 'control_pie': {
          const action = String(params.action ?? '');
          const session = engine.getActiveSceneSession();
          if (!session) {
            throw new Error('No active scene session');
          }
          if (action === 'play') {
            await engine.enterPlayMode(session.id);
          } else if (action === 'pause') {
            engine.pausePlayMode(session.id);
          } else if (action === 'step') {
            const count = Math.max(1, Math.min(600, Number(params.frames ?? 1)));
            for (let i = 0; i < count; i++) {
              engine.stepPlayFrame(session.id);
            }
          } else if (action === 'stop') {
            engine.exitPlayMode(session.id);
          } else {
            throw new Error(`Unknown PIE action "${action}"`);
          }
          result = {
            sessionId: session.id,
            playState: engine.getSnapshot().playState,
            pieElapsedTime: engine.getSnapshot().pieElapsedTime,
          };
          break;
        }

        case 'get_console_logs': {
          const limit = Math.max(1, Math.min(500, Number(params.limit ?? 80)));
          const level = typeof params.level === 'string' ? params.level : null;
          const category = typeof params.category === 'string' ? params.category : null;
          const logs = dojoConsole.getEntries().filter((entry) =>
            (!level || level === 'all' || entry.level === level) &&
            (!category || category === 'all' || entry.category === category),
          ).slice(-limit);
          result = { count: logs.length, entries: logs };
          break;
        }

        case 'capture_viewport_screenshot': {
          const dataUrl = engine.captureViewportScreenshot('image/png');
          const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
          result = { mimeType: 'image/png', base64 };
          break;
        }

        case 'capture_vfx_contact_sheet': {
          const assetPath = String(params.assetPath ?? '').trim();
          if (!assetPath) {
            throw new Error('Missing required parameter "assetPath"');
          }
          result = await engine.captureVfxContactSheet({
            assetPath,
            times: Array.isArray(params.times)
              ? (params.times as number[]).map(Number)
              : undefined,
            cameraDistance:
              typeof params.cameraDistance === 'number'
                ? params.cameraDistance
                : undefined,
            pitchDeg:
              typeof params.pitchDeg === 'number' ? params.pitchDeg : undefined,
            yawDeg:
              typeof params.yawDeg === 'number' ? params.yawDeg : undefined,
            showGround:
              typeof params.showGround === 'boolean'
                ? params.showGround
                : undefined,
            showSilhouette:
              typeof params.showSilhouette === 'boolean'
                ? params.showSilhouette
                : undefined,
            seed: typeof params.seed === 'number' ? params.seed : undefined,
            params:
              params.params && typeof params.params === 'object'
                ? (params.params as Record<string, unknown>)
                : undefined,
          });
          break;
        }

        default:
          throw new Error(`Unknown MCP RPC method "${msg.method}"`);
      }

      await sendResult(msg.id, { ok: true, result });
    } catch (err) {
      await sendResult(msg.id, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  es.addEventListener('rpc', (ev) => {
    try {
      const parsed = JSON.parse((ev as MessageEvent).data) as RpcRequestMessage;
      void handleRpc(parsed);
    } catch {
      // ignore malformed payload
    }
  });

  return () => {
    es.close();
  };
}
