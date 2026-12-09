import React from 'react';
import ReactDOM from 'react-dom/client';
import 'dockview/dist/styles/dockview.css';
import './styles.css';
import './styles/dockview-dojo.css';
import './styles/mobile-controls.css';
import { App } from './App';
import { ContextMenuProvider } from './ui/primitives/ContextMenu';
import { DialogProvider } from './ui/primitives/Dialog';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <DialogProvider>
      <ContextMenuProvider>
        <App />
      </ContextMenuProvider>
    </DialogProvider>
  </React.StrictMode>,
);
