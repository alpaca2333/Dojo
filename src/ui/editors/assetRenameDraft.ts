import type { AssetEditorDraft } from '../../engine/assets/AssetRename';

export function jsonRenameDraft(path: string, doc: unknown, state?: any): AssetEditorDraft {
  return { documents: doc == null ? [] : [{ id: 'current', path, text: JSON.stringify(doc), role: 'current' }], state };
}

export function renamedJson(draft: AssetEditorDraft, id = 'current') {
  const doc = draft.documents.find(item => item.id === id);
  return doc ? JSON.parse(doc.text) : null;
}
