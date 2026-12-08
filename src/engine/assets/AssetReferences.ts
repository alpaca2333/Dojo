/** Wire contract shared by the dev asset service and the read-only viewer. */
export interface ReferenceLocation {
  sourcePath: string;
  targetPath: string;
  fieldPath: string;
  usage: string;
  entityId?: string;
  entityName?: string;
  nodeId?: string;
}
export interface ReferencePeer {
  path: string;
  count: number;
  missing: boolean;
}
export interface ReferencePage {
  state: 'building' | 'updating' | 'partial' | 'ready';
  revision: number;
  files: number;
  positions: number;
  peers: ReferencePeer[];
  locations: ReferenceLocation[];
  nextCursor: string | null;
  issues: string[];
  issueCount: number;
  processed: number;
  pending: number;
}
export interface ReferenceQuery {
  path: string;
  direction: 'in' | 'out';
  peerPath?: string;
  usage?: 'scriptMount';
  cursor?: string;
  limit?: number;
}
