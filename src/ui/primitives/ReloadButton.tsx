import { useCallback } from 'react';
import { IconRefresh } from '../icons/DojoIcons';
import { RichTooltip } from './RichTooltip';

/**
 * Hard page reload for the Dojo shell. Deliberately immediate (no confirm prompt):
 * it exists to recover from a wedged WebGL/worker state, so any unsaved editor
 * buffers are discarded by design.
 */
export function ReloadButton() {
  const reload = useCallback(() => {
    window.location.reload();
  }, []);

  return (
    <RichTooltip simpleText="Refresh Page">
      <button
        type="button"
        className="dojo-icon-btn sm"
        aria-label="Refresh Page"
        onClick={reload}
      >
        <IconRefresh size={13} />
      </button>
    </RichTooltip>
  );
}
