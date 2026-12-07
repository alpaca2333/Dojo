import { memo, useEffect, useRef } from 'react';
import type {
  CharacterRotationMode,
  CharacterScreenAnchor,
  DojoEngine,
} from '../../engine/DojoEngine';
import type { MotionMatchingDebugSnapshot } from '../../engine/motionmatching/schema';

export interface CharacterChooserDebugOverlayProps {
  engine: DojoEngine;
  mm: MotionMatchingDebugSnapshot;
  active: boolean;
  rotationMode?: CharacterRotationMode;
}

/**
 * In-world screen-projected debug HUD floating beside the Playground character.
 * Shows live Chooser inputs (MovementMode, Stance, State, Gait, Speed2D, TimeToLand,
 * Starting/Pivoting/Turn/Spin/Land flags, Active Tags) and resolved final candidate
 * buckets with winning database highlight.
 *
 * Uses a direct rAF DOM transform update so 60Hz camera/character tracking causes
 * zero React re-renders.
 */
export const CharacterChooserDebugOverlay = memo(
  function CharacterChooserDebugOverlay({
    engine,
    mm,
    active,
    rotationMode = 'orient_to_movement',
  }: CharacterChooserDebugOverlayProps) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const cardRef = useRef<HTMLDivElement | null>(null);
    const lineRef = useRef<SVGLineElement | null>(null);
    const dotRef = useRef<SVGCircleElement | null>(null);

    useEffect(() => {
      if (!active) return;
      let rafId = 0;
      const anchor: CharacterScreenAnchor = {
        visible: false,
        originX: 0,
        originY: 0,
        cardX: 0,
        cardY: 0,
        viewportWidth: 0,
        viewportHeight: 0,
      };

      const updatePosition = () => {
        const root = rootRef.current;
        const card = cardRef.current;
        if (root && card) {
          const ok = engine.projectCharacterChooserAnchor(anchor);
          if (!ok || !anchor.visible) {
            root.style.opacity = '0';
          } else {
            root.style.opacity = '1';
            const cardW = card.offsetWidth || 236;
            const cardH = card.offsetHeight || 190;
            const pad = 10;

            // Keep card smoothly clamped inside the viewport while staying beside the character
            const x = Math.max(
              pad,
              Math.min(anchor.viewportWidth - cardW - pad, anchor.cardX),
            );
            const y = Math.max(
              pad + 34, // below viewport toolbar
              Math.min(anchor.viewportHeight - cardH - pad, anchor.cardY - 26),
            );

            card.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;

            if (lineRef.current && dotRef.current) {
              const targetX = x > anchor.originX ? x : x + cardW;
              const targetY = y + 18;
              lineRef.current.setAttribute('x1', anchor.originX.toFixed(1));
              lineRef.current.setAttribute('y1', anchor.originY.toFixed(1));
              lineRef.current.setAttribute('x2', targetX.toFixed(1));
              lineRef.current.setAttribute('y2', targetY.toFixed(1));
              dotRef.current.setAttribute('cx', anchor.originX.toFixed(1));
              dotRef.current.setAttribute('cy', anchor.originY.toFixed(1));
            }
          }
        }
        rafId = requestAnimationFrame(updatePosition);
      };

      rafId = requestAnimationFrame(updatePosition);
      return () => cancelAnimationFrame(rafId);
    }, [engine, active]);

    if (!active || !mm.active) return null;

    const ctx = mm.motionContext;
    const isInterrupt = mm.interruptMode === 'interrupt_on_database_change';
    const buckets =
      mm.activeCandidateDatabases.length > 0
        ? mm.activeCandidateDatabases
        : mm.winningDatabaseName
          ? [mm.winningDatabaseName]
          : [];

    const boolFlags: Array<{ label: string; on: boolean }> = ctx
      ? [
          { label: 'Target', on: rotationMode === 'strafe' },
          { label: 'Start', on: ctx.isStarting },
          { label: 'Pivot', on: ctx.isPivoting },
          { label: 'TurnIP', on: ctx.shouldTurnInPlace },
          { label: 'Spin', on: ctx.shouldSpinTransition },
          { label: 'LandL', on: ctx.justLandedLight },
          { label: 'LandH', on: ctx.justLandedHeavy },
          { label: 'Trav', on: ctx.justTraversed },
        ]
      : [];

    return (
      <div ref={rootRef} className="dojo-char-chooser-hud-layer">
        <svg className="dojo-char-chooser-hud-svg" aria-hidden="true">
          <line ref={lineRef} className="dojo-char-chooser-hud-line" />
          <circle ref={dotRef} r="3" className="dojo-char-chooser-hud-dot" />
        </svg>

        <div ref={cardRef} className="dojo-char-chooser-hud-card">
          {/* Header */}
          <div className="dojo-char-chooser-hud-head">
            <span
              className={`dojo-pill-badge ${mm.sourceKind === 'chooser' ? 'ue-chooser' : 'ue-mmdb'}`}
            >
              {mm.sourceKind === 'chooser' ? 'CHOOSER' : 'DB'}
            </span>
            <span className="dojo-char-chooser-hud-title dojo-ellipsis">
              {mm.chooserName || mm.winningDatabaseName}
            </span>
            <span
              className={`dojo-char-chooser-hud-int ${isInterrupt ? 'is-int' : ''}`}
            >
              {isInterrupt ? 'INT' : 'KEEP'}
            </span>
          </div>

          {/* Chooser Inputs */}
          {ctx && (
            <div className="dojo-char-chooser-hud-section">
              <div className="dojo-char-chooser-hud-sec-label">
                Chooser Inputs
              </div>
              <div className="dojo-char-chooser-hud-kv-grid">
                <div className="dojo-char-chooser-hud-kv">
                  <span className="k">Mode</span>
                  <span
                    className={`v ${ctx.movementMode === 'in_air' ? 'orange' : 'blue'}`}
                  >
                    {ctx.movementMode === 'in_air' ? 'InAir' : 'OnGround'}
                  </span>
                </div>
                <div className="dojo-char-chooser-hud-kv">
                  <span className="k">Stance</span>
                  <span
                    className={`v ${ctx.stance === 'crouch' ? 'orange' : ''}`}
                  >
                    {ctx.stance === 'crouch' ? 'Crouch' : 'Stand'}
                  </span>
                </div>
                <div className="dojo-char-chooser-hud-kv">
                  <span className="k">State</span>
                  <span
                    className={`v ${ctx.movementState === 'moving' ? 'green' : ''}`}
                  >
                    {ctx.movementState === 'moving' ? 'Moving' : 'Idle'}
                  </span>
                </div>
                <div className="dojo-char-chooser-hud-kv">
                  <span className="k">Gait</span>
                  <span className="v blue">{ctx.gait.toUpperCase()}</span>
                </div>
                <div className="dojo-char-chooser-hud-kv">
                  <span className="k">Speed2D</span>
                  <span className="v dojo-mono">
                    {ctx.speed2D.toFixed(2)} m/s
                  </span>
                </div>
                <div className="dojo-char-chooser-hud-kv">
                  <span className="k">TimeToLand</span>
                  <span
                    className={`v dojo-mono ${ctx.movementMode === 'in_air' ? 'orange' : 'muted'}`}
                  >
                    {ctx.timeToLand.toFixed(2)} s
                  </span>
                </div>
              </div>

              <div className="dojo-char-chooser-hud-flags">
                {boolFlags.map((f) => (
                  <span
                    key={f.label}
                    className={`dojo-char-chooser-hud-flag ${f.on ? 'on' : ''}`}
                  >
                    {f.label}
                  </span>
                ))}
              </div>

              {mm.winningDatabaseTags.length > 0 && (
                <div className="dojo-char-chooser-hud-tags">
                  <span className="k">Tags:</span>
                  {mm.winningDatabaseTags.map((t) => (
                    <span key={t} className="dojo-char-chooser-hud-tag">
                      {t}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Final Resolved Buckets */}
          <div className="dojo-char-chooser-hud-section">
            <div className="dojo-char-chooser-hud-sec-label">
              <span>Final Buckets ({buckets.length})</span>
              <span className="dojo-mono">{mm.searchTimeMs.toFixed(2)}ms</span>
            </div>
            <div className="dojo-char-chooser-hud-buckets">
              {buckets.map((b) => {
                const isWin = b === mm.winningDatabaseName;
                return (
                  <div
                    key={b}
                    className={`dojo-char-chooser-hud-bucket ${isWin ? 'winner' : ''}`}
                  >
                    <span className="mark">{isWin ? '▶' : '·'}</span>
                    <span className="name dojo-ellipsis">{b}</span>
                    {isWin && <span className="win-tag">WIN</span>}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Active Clip Footer */}
          <div className="dojo-char-chooser-hud-foot">
            <span className="dojo-ellipsis" title={mm.currentClipName}>
              {mm.currentClipName}
            </span>
            <span className="dojo-mono muted">
              @{mm.currentTime.toFixed(2)}s · {mm.totalCost.toFixed(3)}
            </span>
          </div>
        </div>
      </div>
    );
  },
);
