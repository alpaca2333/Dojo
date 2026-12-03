import { memo } from 'react';
import { IconJump } from '../icons/DojoIcons';

export interface MobileJumpButtonProps {
  onJump: () => void;
}

/**
 * Edge-triggered jump button. Uses pointerdown so a second thumb can jump while
 * the other thumb holds the movement stick; pointerdown also avoids the extra
 * latency of waiting for a synthetic click.
 */
export const MobileJumpButton = memo(function MobileJumpButton({
  onJump,
}: MobileJumpButtonProps) {
  return (
    <button
      type="button"
      className="dojo-mobile-jump-btn"
      aria-label="Jump"
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.pointerType !== 'mouse') e.preventDefault();
        onJump();
      }}
      onClick={(e) => {
        // Keyboard / assistive activation only; pointer activation is pointerdown.
        if (e.detail === 0) onJump();
      }}
    >
      <IconJump size={20} />
      <span>JUMP</span>
    </button>
  );
});
