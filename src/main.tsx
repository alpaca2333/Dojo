import React from 'react';
import ReactDOM from 'react-dom/client';
import 'dockview/dist/styles/dockview.css';
import './styles.css';
import './styles/dockview-dojo.css';
import './styles/mobile-controls.css';
import { installStartupSplash } from './ui/StartupSplash';
import { startupProgress } from './engine/runtime/StartupProgress';
import { ContextMenuProvider } from './ui/primitives/ContextMenu';
import { DialogProvider } from './ui/primitives/Dialog';

installStartupSplash();
// Give the static HTML splash a paint opportunity before importing/starting the editor.
requestAnimationFrame(() => requestAnimationFrame(() => {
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
