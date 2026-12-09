import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnimationImportMeshRequest, SelectAnimationImportMesh } from '../../engine/assets/SkeletalMeshBinding';
import { Modal } from '../primitives/Modal';
import { VirtualList } from '../primitives/VirtualList';

/** Shared by Content Browser imports and global file drops. No selection is implicit. */
export function useAnimationImportMesh() {
  const [request, setRequest] = useState<AnimationImportMeshRequest | null>(null);
  const pending = useRef<((path: string | null) => void) | null>(null);
  const finish = useCallback((path: string | null) => {
    const resolve = pending.current;
    pending.current = null;
    setRequest(null);
    resolve?.(path);
  }, []);
  useEffect(() => () => { pending.current?.(null); pending.current = null; }, []);
  const selectSkeletalMesh = useCallback<SelectAnimationImportMesh>((next) => {
    if (pending.current) return Promise.reject(new Error('An animation import is already awaiting mesh selection.'));
    return new Promise((resolve) => {
      pending.current = resolve;
      setRequest(next);
    });
  }, []);
  return {
    selectSkeletalMesh,
    meshDialog: request ? <AnimationImportMeshDialog request={request} onFinish={finish} /> : null,
  };
}

function AnimationImportMeshDialog({ request, onFinish }: {
  request: AnimationImportMeshRequest;
  onFinish: (path: string | null) => void;
}) {
  const [selected, setSelected] = useState('');
  const [query, setQuery] = useState('');
  // Multiple source files in one batch each require their own explicit choice.
  useEffect(() => { setSelected(''); setQuery(''); }, [request]);
  const meshes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return request.meshes.filter((mesh) => !q || mesh.path.toLowerCase().includes(q) || mesh.name.toLowerCase().includes(q));
  }, [query, request.meshes]);
  const submit = () => { if (selected) onFinish(selected); };
  return (
    <Modal open title="Import Animation — Skeletal Mesh" onDismiss={() => onFinish(null)} onSubmit={submit}
      footer={<>
        <button type="button" className="dojo-btn" onClick={() => onFinish(null)}>Cancel</button>
        <button type="button" className="dojo-btn primary" disabled={!selected} onClick={submit}>Import</button>
      </>}
    >
      <p className="dojo-modal-message">{request.sourceFileName} · {request.animationNames.length} animation(s). Select the Skeletal Mesh to save with the animation for preview.</p>
      <input className="dojo-modal-input" data-modal-autofocus aria-label="Filter Skeletal Meshes"
        placeholder="Search Skeletal Meshes…" value={query} onChange={(event) => setQuery(event.target.value)} />
      <VirtualList items={meshes} rowHeight={32} style={{ height: 240 }} getKey={(mesh) => mesh.path}
        empty={<div className="dojo-inspector-empty">No matching Skeletal Meshes</div>}
        renderRow={(mesh) => <button type="button" style={{ width: '100%' }}
          className={`dojo-picker-option ${selected === mesh.path ? 'selected' : ''}`}
          aria-pressed={selected === mesh.path} title={mesh.path} onClick={() => setSelected(mesh.path)}>
          <span className="dojo-picker-option-label">{mesh.name}</span>
          <span className="dojo-picker-option-sublabel">{mesh.path}</span>
        </button>} />
    </Modal>
  );
}
