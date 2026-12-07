export type GizmoMode = 'select' | 'translate' | 'rotate' | 'scale';
export type GizmoSpace = 'world' | 'local';

export interface TouchGizmoDrag {
  move(clientX: number, clientY: number): void;
  finish(cancelled: boolean): void;
}
