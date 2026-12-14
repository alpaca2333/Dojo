import type { ScriptEntityApi } from '../scripting/sdk';
import type { WasmRuntimeKernel } from './WasmRuntimeKernel';

/** Project views are attached to a mounted script, never to the editor singleton. */
type PieView = (entity: ScriptEntityApi, kernel: WasmRuntimeKernel, runId: number) => () => void;
const views = new Map<string, PieView>();
export function registerPieView(scriptPath: string, mount: PieView) {
  views.set(scriptPath, mount);
}
export function attachPieView(
  path: string,
  entity: ScriptEntityApi,
  kernel: WasmRuntimeKernel,
  runId: number,
) {
  return views.get(path)?.(entity, kernel, runId);
}
