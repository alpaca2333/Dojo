/** Only editor text/JSON metadata crosses the rename API; binary tracks and UI state stay local. */
export interface RenameDocument {
  id: string;
  path: string;
  text: string;
  role?: 'current' | 'baseline' | 'history';
  /** Assigned by the coordinator; schemas from different windows must not overwrite one another. */
  scope?: string;
}

export interface AssetRenameResult {
  files: number;
  positions: number;
  moves: [string, string][];
  folderMoves?: [string, string][];
  documents: RenameDocument[];
}

export interface AssetEditorDraft {
  documents: RenameDocument[];
  /** Editor-owned transient state, never sent to the server or saved to disk. */
  state?: any;
}

export interface AssetRenameParticipant {
  prepare: () => RenameDocument[];
  finish: (result: AssetRenameResult | null) => void;
}
