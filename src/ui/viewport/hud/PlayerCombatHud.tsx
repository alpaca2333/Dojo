import { memo, Profiler, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { DojoEngine } from '../../../engine/DojoEngine';
import { onReactProfilerRender } from '../../../engine/render/JsPerfTrace';
import {
  EMPTY_PLAYER_HUD_SNAPSHOT,
  type PlayerHudDamageIndicator,
  type PlayerHudHealthState,
  type PlayerHudResourceState,
  type PlayerHudSkillSlotState,
} from '../../../engine/runtime/PiePlayerHudStore';
import { SkillIcon } from './SkillIcons';
import './player-hud.css';

export interface PlayerCombatHudProps {
  engine: DojoEngine;
}

const SHORT_SKILL_LABELS: Readonly<Record<string, string>> = {
  EmptyHand_DragonKick: '龙腾踢',
  EmptyHand_QiBurstAttack: '聚气击',
  EmptyHand_JumpSlam: '裂地跃击',
  EmptyHand_QiSuck: '黑洞',
};

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function formatCooldownText(sec: number): string {
  if (sec >= 10) return String(Math.ceil(sec));
  return (Math.ceil(sec * 10) / 10).toFixed(1);
}

// ---------------------------------------------------------------------------
// 1. Bottom-Left Player Health & Qi Panel
// ---------------------------------------------------------------------------

interface PlayerHealthPanelProps {
  health: PlayerHudHealthState;
  resource: PlayerHudResourceState | null;
}

const PlayerHealthPanel = memo(function PlayerHealthPanel({
  health,
  resource,
}: PlayerHealthPanelProps) {
  const ratio = clamp01(health.ratio);
  const pct = ratio * 100;
  const prevPctRef = useRef(pct);
  const [trailInstant, setTrailInstant] = useState(true);
  const [hurtPulseKey, setHurtPulseKey] = useState(0);
  const lastDmgTimeRef = useRef(health.lastDamageTime);

  useEffect(() => {
    if (pct > prevPctRef.current + 0.01) {
      setTrailInstant(true);
    } else if (pct < prevPctRef.current - 0.01) {
      setTrailInstant(false);
    }
    prevPctRef.current = pct;
  }, [pct]);

  useEffect(() => {
    if (health.lastDamageTime > lastDmgTimeRef.current && health.lastDamageAmount > 0) {
      setHurtPulseKey((k) => k + 1);
    }
    lastDmgTimeRef.current = health.lastDamageTime;
  }, [health.lastDamageTime, health.lastDamageAmount]);

  const tier = health.isDead
    ? 'tier-dead'
    : health.ratio <= 0.28
      ? 'tier-critical'
      : health.ratio <= 0.55
        ? 'tier-warn'
        : 'tier-healthy';

  const currentRounded = health.isDead ? 0 : Math.ceil(health.current);
  const maxRounded = Math.round(health.max);
  const manaRatio = resource && resource.maxMana > 0
    ? clamp01(resource.mana / resource.maxMana)
    : null;

  return (
    <div
      className={`dojo-hud-health-anchor ${tier}`}
      data-hurt-pulse={hurtPulseKey}
    >
      <div
        className={`dojo-hud-health-card${
          hurtPulseKey > 0 ? (hurtPulseKey % 2 === 1 ? ' is-hurt-a' : ' is-hurt-b') : ''
        }`}
      >
        <div className="dojo-hud-health-header">
          <div className="dojo-hud-health-tag">
            <span className="dojo-hud-health-diamond" />
            <span className="dojo-hud-health-label">HP</span>
            {health.isDead && (
              <span className="dojo-hud-health-status">
                {health.respawnRemaining > 0
                  ? `REVIVE ${health.respawnRemaining.toFixed(1)}s`
                  : 'DEFEATED'}
              </span>
            )}
          </div>
          <div className="dojo-hud-health-numbers">
            <span className="dojo-hud-health-cur">{currentRounded}</span>
            <span className="dojo-hud-health-sep">/</span>
            <span className="dojo-hud-health-max">{maxRounded}</span>
          </div>
        </div>

        <div className="dojo-hud-hp-track">
          <div
            className={`dojo-hud-hp-trail${trailInstant ? ' is-instant' : ''}`}
            style={{ transformOrigin: 'left center', transform: `scaleX(${ratio.toFixed(4)})` }}
          />
          <div
            className="dojo-hud-hp-fill"
            style={{ transformOrigin: 'left center', transform: `scaleX(${ratio.toFixed(4)})` }}
          >
            <span className="dojo-hud-hp-sheen" />
          </div>
          {pct > 1.5 && pct < 99.5 && (
            <div
              className="dojo-hud-hp-tip-track"
              style={{ transform: `translateX(${(pct - 100).toFixed(2)}%)` }}
              aria-hidden="true"
            >
              <span className="dojo-hud-hp-tip" />
            </div>
          )}
          <div className="dojo-hud-hp-ticks" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
        </div>

        {manaRatio !== null && resource && (
          <div className="dojo-hud-mp-row">
            <div className="dojo-hud-mp-track">
              <div
                className="dojo-hud-mp-fill"
                style={{ transformOrigin: 'left center', transform: `scaleX(${manaRatio.toFixed(4)})` }}
              />
            </div>
            <span className="dojo-hud-mp-val">{Math.floor(resource.mana)}</span>
          </div>
        )}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// 2. Bottom-Center 4-Skill Bar
// ---------------------------------------------------------------------------

interface SkillSlotCardProps {
  skill: PlayerHudSkillSlotState;
}

// Chamfered octagon perimeter path inside 100x100 viewBox for outer progress stroke
const CHAMFER_PERIMETER_PATH =
  'M 50 2 H 85 L 98 15 V 85 L 85 98 H 15 L 2 85 V 15 L 15 2 Z';

const SkillSlotCard = memo(function SkillSlotCard({ skill }: SkillSlotCardProps) {
  const inCooldown = skill.cooldownRemaining > 0 && skill.cooldownTotal > 0;
  const cdFraction = inCooldown
    ? clamp01(skill.cooldownRemaining / skill.cooldownTotal)
    : 0;
  const prevCdRef = useRef(inCooldown);
  const [readyPulseKey, setReadyPulseKey] = useState(0);

  useEffect(() => {
    if (prevCdRef.current && !inCooldown) {
      setReadyPulseKey((k) => k + 1);
    }
    prevCdRef.current = inCooldown;
  }, [inCooldown]);

  const accent = skill.accentColor || '#70b8ff';
  const shortLabel = SHORT_SKILL_LABELS[skill.rowName] || skill.displayName;
  const lowResource = !inCooldown && !skill.canAfford;
  const cdStartDeg = ((1 - cdFraction) * 360).toFixed(1);
  const cdSweepDeg = (cdFraction * 360).toFixed(1);
  const cdOffset = (cdFraction * 100).toFixed(2);

  return (
    <div
      className={[
        'dojo-hud-skill-slot',
        skill.isUltimate ? 'is-ultimate' : '',
        inCooldown ? 'is-cooldown' : 'is-ready',
        skill.active ? 'is-active' : '',
        skill.pressed ? 'is-pressed' : '',
        lowResource ? 'is-low-resource' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ '--skill-accent': accent } as React.CSSProperties}
    >
      {skill.isUltimate && <span className="dojo-hud-ult-crown" aria-hidden="true" />}

      <div className="dojo-hud-skill-frame">
        <div className="dojo-hud-skill-bevel">
          <div className="dojo-hud-skill-inner">
            <div className="dojo-hud-skill-icon-wrap">
              <SkillIcon iconId={skill.iconId} className="dojo-hud-skill-svg" />
            </div>

            {/* Cooldown radial sweep (CSS conic-gradient + transform beam) & outer recharge ring */}
            {inCooldown && (
              <>
                <div
                  className="dojo-hud-cd-wedge-css"
                  style={{
                    '--cd-start': `${cdStartDeg}deg`,
                    '--cd-sweep': `${cdSweepDeg}deg`,
                  } as React.CSSProperties}
                  aria-hidden="true"
                />
                {cdFraction > 0.005 && cdFraction < 0.995 && (
                  <div
                    className="dojo-hud-cd-beam-wrap"
                    style={{ '--cd-start': `${cdStartDeg}deg` } as React.CSSProperties}
                    aria-hidden="true"
                  />
                )}
                <svg
                  className="dojo-hud-cd-svg"
                  viewBox="0 0 100 100"
                  aria-hidden="true"
                >
                  <path
                    d={CHAMFER_PERIMETER_PATH}
                    pathLength={100}
                    className="dojo-hud-cd-ring-track"
                  />
                  <path
                    d={CHAMFER_PERIMETER_PATH}
                    pathLength={100}
                    className="dojo-hud-cd-ring-glow"
                    style={{
                      strokeDasharray: '100',
                      strokeDashoffset: cdOffset,
                    }}
                  />
                  <path
                    d={CHAMFER_PERIMETER_PATH}
                    pathLength={100}
                    className="dojo-hud-cd-ring-fill"
                    style={{
                      strokeDasharray: '100',
                      strokeDashoffset: cdOffset,
                    }}
                  />
                </svg>
              </>
            )}

            {inCooldown && (
              <div className="dojo-hud-cd-text">
                {formatCooldownText(skill.cooldownRemaining)}
              </div>
            )}

            {lowResource && skill.manaCost > 0 && (
              <span className="dojo-hud-skill-cost">{skill.manaCost}</span>
            )}

            {readyPulseKey > 0 && (
              <span
                key={readyPulseKey}
                className="dojo-hud-cd-ready-flash"
                aria-hidden="true"
              />
            )}
          </div>
        </div>

        {/* Buff / stack counter badge (e.g. QiBurstAttack remaining strikes) */}
        {skill.stacks > 0 && (
          <span className="dojo-hud-skill-stacks">{skill.stacks}</span>
        )}

        {/* Sculpted keycap badge anchored at bottom edge */}
        <span className="dojo-hud-skill-keycap">{skill.keyLabel}</span>
      </div>

      <span className="dojo-hud-skill-name">{shortLabel}</span>
    </div>
  );
});

const PlayerSkillBar = memo(function PlayerSkillBar({
  skills,
}: {
  skills: readonly PlayerHudSkillSlotState[];
}) {
  if (skills.length === 0) return null;
  return (
    <div className="dojo-hud-skill-bar-anchor">
      <div className="dojo-hud-skill-bar">
        {skills.map((skill) => (
          <SkillSlotCard key={skill.slot} skill={skill} />
        ))}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// 3. Directional Damage Source Indicator
// ---------------------------------------------------------------------------

interface DamageDirectionOverlayProps {
  indicators: readonly PlayerHudDamageIndicator[];
}

function computeIndicatorEnvelope(ind: PlayerHudDamageIndicator): {
  alpha: number;
  radialShift: number;
  edgeAlpha: number;
  hotFlash: number;
} {
  const dur = Math.max(0.15, ind.durationSec);
  const t = clamp01(ind.ageSec / dur);
  const fadeIn = Math.min(1, t / 0.065);
  const fadeOut = t <= 0.36 ? 1 : Math.pow(Math.max(0, 1 - (t - 0.36) / 0.64), 2.15);
  const alpha = fadeIn * fadeOut * (0.68 + ind.intensity * 0.28);
  // Snappy inward snap on hit, then subtle outward drift while fading
  const radialShift =
    t < 0.08 ? (1 - t / 0.08) * 10 : Math.max(0, t - 0.42) * 11;
  // Brief, restrained peripheral edge tint (< 0.28s)
  const edgeT = clamp01(ind.ageSec / 0.28);
  const edgeAlpha = (1 - edgeT) * (1 - edgeT) * (0.09 + ind.intensity * 0.08);
  const hotFlash = Math.max(0, 1 - ind.ageSec / 0.14);
  return { alpha, radialShift, edgeAlpha, hotFlash };
}

const DamageDirectionOverlay = memo(function DamageDirectionOverlay({
  indicators,
}: DamageDirectionOverlayProps) {
  if (indicators.length === 0) return null;

  return (
    <div className="dojo-hud-dmg-layer" aria-hidden="true">
      {/* Ultra-subtle directional peripheral vignette flash */}
      {indicators.map((ind) => {
        const { edgeAlpha } = computeIndicatorEnvelope(ind);
        if (edgeAlpha <= 0.005) return null;
        if (ind.isOmnidirectional) {
          return (
            <div
              key={`edge-${ind.id}-${ind.hitCount}`}
              className="dojo-hud-dmg-edge-omni"
              style={{ opacity: edgeAlpha.toFixed(3) }}
            />
          );
        }
        const rad = ((ind.angleDeg - 90) * Math.PI) / 180;
        const gx = 50 + Math.cos(rad) * 50;
        const gy = 50 + Math.sin(rad) * 50;
        return (
          <div
            key={`edge-${ind.id}-${ind.hitCount}`}
            className="dojo-hud-dmg-edge-dir"
            style={{
              opacity: edgeAlpha.toFixed(3),
              background: `radial-gradient(ellipse 48% 42% at ${gx.toFixed(1)}% ${gy.toFixed(1)}%, rgba(255, 42, 74, 0.85) 0%, rgba(210, 20, 52, 0.28) 42%, rgba(180, 14, 42, 0) 76%)`,
            }}
          />
        );
      })}

      {/* Center-ring sleek tactical crescent indicators pointing toward damage actor */}
      <svg
        className="dojo-hud-dmg-ring-svg"
        viewBox="-160 -160 320 320"
      >
        <defs>
          <linearGradient id="dojo-hud-dmg-arc-grad" x1="0%" y1="50%" x2="100%" y2="50%">
            <stop offset="0%" stopColor="#ff2446" stopOpacity="0" />
            <stop offset="22%" stopColor="#ff2b4e" stopOpacity="0.65" />
            <stop offset="50%" stopColor="#ff4a65" stopOpacity="1" />
            <stop offset="78%" stopColor="#ff2b4e" stopOpacity="0.65" />
            <stop offset="100%" stopColor="#ff2446" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="dojo-hud-dmg-core-grad" x1="0%" y1="50%" x2="100%" y2="50%">
            <stop offset="0%" stopColor="#ffd8de" stopOpacity="0" />
            <stop offset="28%" stopColor="#ff9ead" stopOpacity="0.82" />
            <stop offset="50%" stopColor="#fff2f4" stopOpacity="1" />
            <stop offset="72%" stopColor="#ff9ead" stopOpacity="0.82" />
            <stop offset="100%" stopColor="#ffd8de" stopOpacity="0" />
          </linearGradient>
        </defs>

        {indicators.map((ind) => {
          const { alpha, radialShift, hotFlash } = computeIndicatorEnvelope(ind);
          if (alpha <= 0.008) return null;

          if (ind.isOmnidirectional) {
            return (
              <g
                key={ind.id}
                opacity={(alpha * 0.72).toFixed(3)}
              >
                {[0, 90, 180, 270].map((deg) => (
                  <g key={deg} transform={`rotate(${deg})`}>
                    <path
                      d="M -26 -124 A 126 126 0 0 1 26 -124"
                      fill="none"
                      stroke="url(#dojo-hud-dmg-arc-grad)"
                      strokeWidth="7.5"
                      strokeLinecap="round"
                      opacity="0.28"
                    />
                    <path
                      d="M -26 -124 A 126 126 0 0 1 26 -124"
                      fill="none"
                      stroke="url(#dojo-hud-dmg-arc-grad)"
                      strokeWidth="3"
                      strokeLinecap="round"
                    />
                  </g>
                ))}
              </g>
            );
          }

          return (
            <g
              key={ind.id}
              transform={`rotate(${ind.angleDeg.toFixed(2)}) translate(0, ${(-radialShift).toFixed(2)})`}
              opacity={alpha.toFixed(3)}
            >
              {/* Soft outer crimson halo crescent (layered vector halo, zero SVG Gaussian blur) */}
              <path
                d="M -60 -112 A 95 95 0 0 1 60 -112 A 192 192 0 0 0 -60 -112 Z"
                fill="url(#dojo-hud-dmg-arc-grad)"
                opacity="0.26"
              />
              <path
                d="M -56 -114 A 97 97 0 0 1 56 -114 A 178 178 0 0 0 -56 -114 Z"
                fill="url(#dojo-hud-dmg-arc-grad)"
                opacity="0.52"
              />

              {/* Sleek tapered orbital crescent blade (~48deg span, smoothly hugging center ring) */}
              <path
                d="M -53.67 -115.1 A 98.5 98.5 0 0 1 53.67 -115.1 A 162.8 162.8 0 0 0 -53.67 -115.1 Z"
                fill="url(#dojo-hud-dmg-arc-grad)"
              />

              {/* Crisp luminous inner ridge following the exact orbital curve */}
              <path
                d="M -40 -121.1 A 127.5 127.5 0 0 1 40 -121.1"
                fill="none"
                stroke="url(#dojo-hud-dmg-core-grad)"
                strokeWidth={(1.5 + hotFlash * 0.9).toFixed(2)}
                strokeLinecap="round"
              />

              {/* Precision outward directional chevron pointing straight at the attacker */}
              <polygon
                points="0,-147 8.4,-133.2 0,-136.4 -8.4,-133.2"
                fill="#ff2b4e"
                opacity="0.32"
              />
              <polygon
                points="0,-144.5 6,-134.2 0,-136.8 -6,-134.2"
                fill={hotFlash > 0.35 ? '#fff0f3' : '#ff4764'}
              />
              <polygon
                points="0,-142.4 2.5,-136.3 0,-137.8 -2.5,-136.3"
                fill="#ffffff"
                opacity={(0.78 + hotFlash * 0.22).toFixed(2)}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Root PIE Combat HUD Overlay
// ---------------------------------------------------------------------------

export const PlayerCombatHud = memo(function PlayerCombatHud({
  engine,
}: PlayerCombatHudProps) {
  const store = engine.getPlayerHudStore();
  const snap = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => EMPTY_PLAYER_HUD_SNAPSHOT,
  );

  if (!snap.active) return null;

  return (
    <Profiler id="PlayerCombatHud" onRender={onReactProfilerRender}>
      <div className="dojo-player-hud-root" aria-label="Player Combat HUD">
        <DamageDirectionOverlay indicators={snap.damageIndicators} />
        {snap.health && (
          <PlayerHealthPanel health={snap.health} resource={snap.resource} />
        )}
        <PlayerSkillBar skills={snap.skills} />
      </div>
    </Profiler>
  );
});
