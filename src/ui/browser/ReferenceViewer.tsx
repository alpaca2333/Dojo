import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { dojoAssetManager, type AssetCatalog } from '../../engine/assets/DojoAssetManager';
import type { ReferencePage, ReferencePeer, ReferenceQuery } from '../../engine/assets/AssetReferences';
import { VirtualList } from '../primitives/VirtualList';
import { referenceTypeVisual } from './assetTypeVisuals';
import './reference-viewer.css';

type Direction = ReferenceQuery['direction'];
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const emptyStack: (string | undefined)[] = [undefined];
function usePage(query: ReferenceQuery | null, visible: boolean, tick: number, reset: () => void) {
  const [result, set] = useState<{ page?: ReferencePage; error?: string; key: string }>();
  const key = JSON.stringify(query);
  useEffect(() => {
    if (!query || !visible) return;
    const controller = new AbortController();
    void dojoAssetManager
      .queryReferences(query, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) set({ page, key });
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          if (e.message === 'Index changed') reset();
          else set({ error: String(e), key });
        }
      });
    return () => controller.abort();
  }, [key, visible, tick, reset]);
  return result?.key === key ? result : undefined;
}
function Pages({
  stack,
  set,
  page,
}: {
  stack: (string | undefined)[];
  set: (s: (string | undefined)[]) => void;
  page?: ReferencePage;
}) {
  return (
    <>
      <button title="Previous page" disabled={stack.length < 2} onClick={() => set(stack.slice(0, -1))}>
        ‹
      </button>
      <button
        title="Next page"
        disabled={!page?.nextCursor}
        onClick={() => set([...stack, page!.nextCursor!])}
      >
        ›
      </button>
    </>
  );
}
interface Props {
  request: { path: string; seq: number } | null;
  catalog: AssetCatalog;
  visible: boolean;
  dockButton: React.ReactNode;
  openLocation: (path: string, entityId?: string) => void;
}
export function ReferenceViewer({ request, catalog, visible, dockButton, openLocation }: Props) {
  const [nav, setNav] = useState({ paths: request ? [request.path] : [], i: 0 });
  const center = nav.paths[nav.i] ?? '';
  const [sel, select] = useState<{ dir: Direction; path: string } | null>(null);
  const [left, L] = useState(emptyStack),
    [right, R] = useState(emptyStack),
    [detail, D] = useState(emptyStack);
  const [tick, T] = useState(0),
    [message, M] = useState('');
  const fit = useCallback(() => setCamera({ x: 0, y: 0, z: 1 }), []);
  const reset = useCallback(() => {
    L(emptyStack);
    R(emptyStack);
    D(emptyStack);
    T((t) => t + 1);
  }, []);
  const navigate = useCallback(
    (p: string) =>
      setNav((n) =>
        n.paths[n.i] === p ? n : { paths: [...n.paths.slice(0, n.i + 1), p], i: n.i + 1 },
      ),
    [],
  );
  useEffect(() => {
    if (request) navigate(request.path);
  }, [request, navigate]);
  useEffect(() => {
    select(null);
    reset();
    fit();
  }, [center, reset, fit]);
  useEffect(() => {
    if (visible) return dojoAssetManager.subscribeReferences(reset);
  }, [visible, reset]);
  const query = (dir: Direction, stack: typeof left): ReferenceQuery => ({
    path: center,
    direction: dir,
    limit: 5,
    cursor: stack.at(-1),
  });
  const inc = usePage(center ? query('in', left) : null, visible, tick, reset);
  const out = usePage(center ? query('out', right) : null, visible, tick, reset);
  const info = usePage(
    sel
      ? { path: center, direction: sel.dir, peerPath: sel.path, limit: 64, cursor: detail.at(-1) }
      : null,
    visible,
    tick,
    reset,
  );
  const page = inc?.page;
  // SSE is the normal path; if a disconnect races the cold-start publication, catch up.
  useEffect(() => {
    if (visible && (page?.state === 'building' || page?.state === 'updating')) {
      const id = setTimeout(reset, 650);
      return () => clearTimeout(id);
    }
  }, [page, visible, reset]);
  const assets = useMemo(() => new Map(catalog.entries.map((e) => [e.path, e])), [catalog]);
  const [camera, setCamera] = useState({ x: 0, y: 0, z: 1 });
  const svg = useRef<SVGSVGElement>(null),
    drag = useRef<{ x: number; y: number } | null>(null);
  const marker = useId().replaceAll(':', '');
  const zoom = (scale: number) =>
    setCamera((c) => ({ ...c, z: Math.max(0.35, Math.min(3, c.z * scale)) }));
  const choose = (dir: Direction, p: string) => {
    select({ dir, path: p });
    D(emptyStack);
  };
  const node = (p: string, x: number, y: number, peer?: ReferencePeer, dir?: Direction) => {
    const selected = sel?.path === p && sel?.dir === dir;
    const asset = assets.get(p);
    const { Icon, accentClass, fullTypeLabel } = referenceTypeVisual(asset?.kind, p);
    const typeLabel = peer?.missing ? `Missing · ${fullTypeLabel}` : fullTypeLabel;
    return (
      <g
        className={`ref-node asset-type-ink ${accentClass} ${peer ? '' : 'center'} ${selected ? 'selected' : ''}`}
        transform={`translate(${x} ${y})`}
        role="button"
        tabIndex={0}
        aria-label={`${dir === 'in' ? 'Referencer' : dir === 'out' ? 'Dependency' : 'Center'}: ${typeLabel} · ${p}`}
        onClick={() => dir && choose(dir, p)}
        onDoubleClick={() => navigate(p)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && dir) {
            if (e.shiftKey) navigate(p);
            else choose(dir, p);
          }
        }}
      >
        <title>{p}</title>
        <rect className="ref-node-surface" x={-104} y={-22} width={208} height={44} rx={4} />
        <rect x={-104} y={-18} width={3} height={36} rx={1.5} fill="currentColor" />
        <g transform="translate(-93 -10)"><Icon size={20} /></g>
        <foreignObject x={-65} y={-22} width={161} height={44}>
          <div className="ref-node-label">
            <strong>{asset?.name || basename(p)}</strong>
            <div className="ref-node-meta">
              <span>{typeLabel}</span>
              {peer && <small aria-label={`${peer.count} locations`}>×{peer.count}</small>}
            </div>
          </div>
        </foreignObject>
      </g>
    );
  };
  const column = (dir: Direction, rows: ReferencePeer[]) =>
    rows.map((peer, i) => {
      const incoming = dir === 'in',
        y = 150 + (i - (rows.length - 1) / 2) * 54,
        x = incoming ? 114 : 686;
      const d = incoming
        ? `M 218 ${y} C 258 ${y} 258 150 294 150`
        : `M 504 150 C 545 150 545 ${y} 580 ${y}`;
      return (
        <g key={`${dir}:${peer.path}`}>
          <path d={d} className="ref-line" markerEnd={`url(#${marker})`} />
          <path d={d} className="ref-hit" onClick={() => choose(dir, peer.path)} />
          {node(peer.path, x, y, peer, dir)}
        </g>
      );
    });
  const sideBar = (title: string, s: typeof left, set: typeof L, p?: ReferencePage) => (
    <div>
      <b>{title}</b> {p?.files ?? '…'}
      {p && p.files > p.peers.length ? ` (${p.files - p.peers.length} more)` : ''}{' '}
      <Pages stack={s} set={set} page={p} />
    </div>
  );
  return (
    <section className="ref-viewer" aria-label="Reference Viewer">
      <header>
        <button title="Back" disabled={!nav.i} onClick={() => setNav((n) => ({ ...n, i: n.i - 1 }))}>
          ←
        </button>
        <button
          title="Forward"
          disabled={nav.i >= nav.paths.length - 1}
          onClick={() => setNav((n) => ({ ...n, i: n.i + 1 }))}
        >
          →
        </button>
        <strong title={center}>{center}</strong>
        <button onClick={fit}>Fit</button>
        {dockButton}
        <button
          title="Rebuild reference index"
          onClick={() => {
            M('');
            void dojoAssetManager
              .rebuildReferences()
              .then(reset)
              .catch((e) => M(String(e)));
          }}
        >
          Rebuild
        </button>
      </header>
      <div className="ref-columns">
        {sideBar('Referencers', left, L, page)}
        {sideBar('Dependencies', right, R, out?.page)}
      </div>
      <svg
        ref={svg}
        viewBox="0 0 800 300"
        aria-label="Direct asset relationships"
        className="ref-graph"
        onWheel={(e) => zoom(e.deltaY < 0 ? 1.12 : 1 / 1.12)}
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget) return;
          drag.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!drag.current) return;
          const scale = svg.current?.getScreenCTM()?.a || 1,
            dx = (e.clientX - drag.current.x) / scale,
            dy = (e.clientY - drag.current.y) / scale;
          drag.current = { x: e.clientX, y: e.clientY };
          setCamera((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      >
        <defs>
          <marker
            id={marker}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M0 0 L10 5 L0 10z" fill="#8495af" />
          </marker>
        </defs>
        <g
          transform={`translate(${camera.x + 400} ${camera.y + 150}) scale(${camera.z}) translate(-400 -150)`}
        >
          {column('in', page?.peers ?? [])}
          {column('out', out?.page?.peers ?? [])}
          {node(center, 400, 150)}
        </g>
      </svg>
      <div className="ref-status" role="status">
        {inc?.error ||
          out?.error ||
          info?.error ||
          message ||
          (!page
            ? 'Loading index…'
            : page.state === 'building' || page.state === 'updating'
              ? `${page.state} · ${page.processed} indexed, ${page.pending} pending`
              : page.state === 'partial'
                ? `Incomplete index · ${page.issueCount} issue(s)`
                : page.files === 0
                  ? 'No supported direct referencers'
                  : `${page.positions} incoming reference locations`)}{' '}
        · Saved assets only, no dynamic paths
      </div>
      {!!page?.issues.length && (
        <details>
          <summary>Index issues</summary>
          {page.issues.map((s) => (
            <div key={s}>{s}</div>
          ))}
        </details>
      )}
      <div className="ref-detail-title">
        {sel
          ? `Locations · ${sel.dir === 'in' ? sel.path : center}`
          : 'Select a connected asset or line to inspect fields'}{' '}
        {sel && <Pages stack={detail} set={D} page={info?.page} />}
      </div>
      <VirtualList
        items={info?.page?.locations ?? []}
        rowHeight={24}
        className="ref-fields"
        getKey={(e) => e.fieldPath}
        renderRow={(e) => (
          <button
            title={`Open ${e.sourcePath} · ${e.fieldPath}`}
            onClick={() => openLocation(e.sourcePath, e.entityId)}
          >
            {e.entityName ?? e.nodeId ?? e.usage} → {e.fieldPath}
          </button>
        )}
      />
    </section>
  );
}
