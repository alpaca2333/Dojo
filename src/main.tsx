import React from 'react';
import ReactDOM from 'react-dom/client';
import 'dockview/dist/styles/dockview.css';
import './styles.css';
import './styles/dockview-dojo.css';
import './styles/mobile-controls.css';
import './game/main';
import { installStartupSplash } from './ui/StartupSplash';
import { startupProgress } from './engine/runtime/StartupProgress';
import { ContextMenuProvider } from './ui/primitives/ContextMenu';
import { DialogProvider } from './ui/primitives/Dialog';

// A saved pipeline report must remain accessible without starting WebGPU again.
const startEditor = installStartupSplash();
// Give the static HTML splash a paint opportunity before importing/starting the editor.
if (startEditor) requestAnimationFrame(() => requestAnimationFrame(() => {
  if (import.meta.env.MODE === 'game' || new URLSearchParams(location.search).get('game') === 'eclipse') {
    void import('./game/EclipsePlayer').then(async ({ prepareEclipse, EclipsePlayer }) => {
      const engine = await prepareEclipse();
      ReactDOM.createRoot(document.getElementById('root')!).render(<EclipsePlayer engine={engine} />);
    }).catch(error => startupProgress.fail(error));
    return;
  }
  void import('./App').then(({ App }) => {
    ReactDOM.createRoot(document.getElementById('root')!).render(
      <React.StrictMode>
        <DialogProvider>
          <ContextMenuProvider>
            <App />
          </ContextMenuProvider>
        </DialogProvider>
      </React.StrictMode>,
    );
  }).catch(error => startupProgress.fail(error));
}));
