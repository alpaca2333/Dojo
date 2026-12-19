import { randomUUID } from 'node:crypto';
import type { AssetRenameResult, RenameDocument } from '../../src/engine/assets/AssetRename';
import { QueryError } from './assetReferenceIndex';

type Send = (event: string, payload: unknown) => void;
const validateDocuments = (documents: RenameDocument[]) => {
  if (!Array.isArray(documents) || documents.some(doc => !doc || typeof doc.id !== 'string' || typeof doc.path !== 'string' || typeof doc.text !== 'string')) {
    throw new QueryError(400, 'Expected valid editor documents');
  }
};

/** Only actual editor participants coordinate drafts; read-only SSE observers never veto a rename. */
export class RenameParticipants {
  private clients = new Map<string, Send>();
  private pending?: {
    id: string;
    replies: Map<string, RenameDocument[]>;
    waiting: Set<string>;
    resolve: () => void;
    reject: (error: Error) => void;
  };

  register(id: string, send: Send) {
    this.clients.set(id, send);
    return () => {
      if (this.clients.get(id) !== send) return;
      this.clients.delete(id);
      if (this.pending?.waiting.has(id)) this.pending.reject(new QueryError(409, 'An editor disconnected during rename; retry.'));
    };
  }

  reply(clientId: string, transactionId: string, documents: RenameDocument[], error?: string) {
    const pending = this.pending;
    if (!pending || pending.id !== transactionId || !pending.waiting.has(clientId)) throw new QueryError(409, 'Rename preparation expired');
    if (error) { pending.reject(new QueryError(409, error)); return; }
    validateDocuments(documents);
    pending.replies.set(clientId, documents);
    pending.waiting.delete(clientId);
    if (!pending.waiting.size) pending.resolve();
  }

  async prepare(
    details: { from?: string; to?: string; items?: readonly string[]; targetDir?: string },
    requester: string,
    own: RenameDocument[],
  ) {
    if (this.pending) throw new QueryError(409, 'Another rename is running');
    validateDocuments(own);
    const id = randomUUID();
    const enrolled = new Map(this.clients);
    const waiting = new Set([...enrolled.keys()].filter(key => key !== requester));
    const replies = new Map<string, RenameDocument[]>([[requester, own]]);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.pending = { id, waiting, replies, resolve, reject };
        timeout = setTimeout(() => reject(new QueryError(409, 'An editor did not respond to rename preparation; refresh that editor and retry.')), 8000);
        for (const client of waiting) enrolled.get(client)!('rename-prepare', { id, ...details });
        if (!waiting.size) resolve();
      });
    } catch (error) {
      this.pending = undefined;
      for (const [client, send] of enrolled) if (client !== requester) send('rename-finished', { id, result: null });
      throw error;
    } finally {
      clearTimeout(timeout);
    }
    const documents = [...replies].flatMap(([client, docs]) => docs.map(doc => ({ ...doc, scope: client, id: JSON.stringify([client, doc.id]) })));
    const forClient = (client: string, result: AssetRenameResult): AssetRenameResult => ({
      ...result,
      documents: result.documents.flatMap(doc => {
        const [owner, localId] = JSON.parse(doc.id);
        const { scope: _scope, ...local } = doc;
        return owner === client ? [{ ...local, id: localId }] : [];
      }),
    });
    return {
      documents,
      assertEnrolled: () => {
        if (this.clients.size !== enrolled.size || [...enrolled].some(([client, send]) => this.clients.get(client) !== send)) {
          throw new QueryError(409, 'Connected editors changed during rename; retry.');
        }
      },
      finish: (result: AssetRenameResult | null) => {
        this.pending = undefined;
        for (const [client, send] of enrolled) if (client !== requester) send('rename-finished', { id, result: result && forClient(client, result) });
        return result && forClient(requester, result);
      },
    };
  }
}
