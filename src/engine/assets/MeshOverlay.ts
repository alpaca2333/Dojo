/** The second draw uses the same .dmat as a base slot. No state lives on the model. */
export interface MeshOverlayBinding {
  material: string;
  excludedSlots?: string[];
}

export type MeshOverlayOverride =
  | { mode: 'default' }
  | { mode: 'none' }
  | { mode: 'material'; binding: MeshOverlayBinding };
