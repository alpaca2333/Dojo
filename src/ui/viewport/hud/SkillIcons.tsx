import { memo } from 'react';
import blackHole from './icons/black-hole.svg?inline';
import dragonKick from './icons/dragon-kick.svg?inline';
import jumpSlam from './icons/jump-slam.svg?inline';
import qiBurst from './icons/qi-burst.svg?inline';

export interface SkillIconProps {
  iconId: string;
  className?: string;
}

const skillArt = new Map([
  ['dragon_kick', dragonKick],
  ['qi_burst', qiBurst],
  ['jump_slam', jumpSlam],
  ['black_hole', blackHole],
]);

export const SkillIcon = memo(function SkillIcon({ iconId, className }: SkillIconProps) {
  const src = skillArt.get(iconId);
  if (src) {
    return <img className={className} src={src} alt="" draggable={false} />;
  }

  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      <polygon
        points="32,10 50,32 32,54 14,32"
        fill="rgba(190, 210, 255, 0.2)"
        stroke="#dce7ff"
        strokeWidth="2.5"
      />
      <circle cx="32" cy="32" r="5" fill="#ffffff" />
    </svg>
  );
});
