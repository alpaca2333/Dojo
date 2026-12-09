import type { AssetEditorDraft, AssetRenameResult, RenameDocument } from '../../engine/assets/AssetRename';

/** Captures drafts without saving, and transfers only changed editors across a controlled remount. */
export class AssetEditorDraftStore {
  private editors = new Map<string, () => AssetEditorDraft>();
  private captured = new Map<string, AssetEditorDraft>();
  private restores = new Map<string, AssetEditorDraft>();

  register = (path: string, capture: () => AssetEditorDraft) => {
    this.editors.set(path, capture);
    return () => { if (this.editors.get(path) === capture) this.editors.delete(path); };
  };

  has = (path: string) => this.restores.has(path);
  peek = (path: string) => this.restores.get(path);
  restored = (path: string, draft: AssetEditorDraft) => {
    if (this.restores.get(path) === draft) this.restores.delete(path);
  };

  take = (path: string) => {
    const draft = this.restores.get(path);
    this.restores.delete(path);
    return draft;
  };

  capture(openPaths: string[]): RenameDocument[] {
    this.captured.clear();
    const documents: RenameDocument[] = [];
    for (const path of openPaths) {
      const capture = this.editors.get(path);
      if (!capture) throw Error(`Editor is still loading: ${path}`);
      const draft = capture();
      this.captured.set(path, draft);
      for (const doc of draft.documents) documents.push({ ...doc, id: JSON.stringify([path, doc.id]) });
    }
    return documents;
  }

  finish(result: AssetRenameResult | null): Set<string> {
    const affected = new Set<string>();
    if (result) {
      const moves = new Map(result.moves);
      const patched = new Map(result.documents.map(doc => [doc.id, doc]));
      for (const [path, draft] of this.captured) {
        let changed = moves.has(path);
        const documents = draft.documents.map(doc => {
          const next = patched.get(JSON.stringify([path, doc.id]));
          if (!next) throw Error(`Missing draft in rename result: ${path} / ${doc.id}`);
          changed ||= next.path !== doc.path || next.text !== doc.text;
          return { ...next, id: doc.id };
        });
        if (changed) {
          affected.add(path);
          this.restores.set(moves.get(path) ?? path, { ...draft, documents });
        }
      }
    }
    this.captured.clear();
    return affected;
  }
}
