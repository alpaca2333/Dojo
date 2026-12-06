import { useCallback, useEffect, useState } from 'react';
import { IconFullscreen, IconFullscreenExit } from '../icons/DojoIcons';
import { RichTooltip } from './RichTooltip';

interface WebkitFullscreenDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

interface WebkitFullscreenElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

function getFullscreenElement(): Element | null {
  const doc = document as WebkitFullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

/**
 * Document-level fullscreen state + toggle. Kept outside `DojoEngine` because it is
 * pure browser chrome, not simulation state; `fullscreenchange` keeps the button in
 * sync when the user exits via Esc / F11.
 */
export function useDocumentFullscreen(): {
  isFullscreen: boolean;
  toggleFullscreen: () => Promise<void>;
} {
  const [isFullscreen, setIsFullscreen] = useState(
    () => getFullscreenElement() !== null,
  );

  useEffect(() => {
    const sync = () => setIsFullscreen(getFullscreenElement() !== null);
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
    sync();
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('webkitfullscreenchange', sync);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const doc = document as WebkitFullscreenDocument;
    const root = document.documentElement as WebkitFullscreenElement;
    try {
      if (getFullscreenElement()) {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else await doc.webkitExitFullscreen?.();
      } else if (root.requestFullscreen) {
        await root.requestFullscreen();
      } else {
        await root.webkitRequestFullscreen?.();
      }
    } catch {
      // Browsers reject the request when it is not tied to a user gesture.
    }
  }, []);

  return { isFullscreen, toggleFullscreen };
}

/**
 * Top-right fullscreen toggle for the Dojo shell (studio bar).
 */
export function FullscreenToggle() {
  const { isFullscreen, toggleFullscreen } = useDocumentFullscreen();

  return (
    <RichTooltip
      simpleText={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
    >
      <button
        type="button"
        className={`dojo-icon-btn sm ${isFullscreen ? 'active' : ''}`}
        aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
        aria-pressed={isFullscreen}
        onClick={() => void toggleFullscreen()}
      >
        {isFullscreen ? (
          <IconFullscreenExit size={13} />
        ) : (
          <IconFullscreen size={13} />
        )}
      </button>
    </RichTooltip>
  );
}
