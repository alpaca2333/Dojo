import type { SurfaceMaterial } from './SurfaceMaterial';

interface Table {
  textures?: { source?: number; sampler?: number }[];
  samplers?: Record<string, unknown>[];
  images?: { name?: string; bufferView?: number; mimeType?: string }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number }[];
}

/** Rebase only referenced images (including extension textures). No GLB path or global
 * texture indices survive in the resulting material. Filenames are content-addressed. */
export async function detachMaterial(table: Table, bin: Uint8Array | null, record: SurfaceMaterial['material'], shader = 'builtin:lfp') {
  const doc: SurfaceMaterial = { version: 2, shader, textures: [], material: structuredClone(record) };
  const images = new Map<string, Uint8Array>();
  const local = new Map<number, number>();
  async function texture(index: number) {
    if (local.has(index)) return local.get(index)!;
    const tex = table.textures?.[index];
    const image = tex?.source === undefined ? undefined : table.images?.[tex.source];
    const view = image?.bufferView === undefined ? undefined : table.bufferViews?.[image.bufferView];
    const ext = image?.mimeType === 'image/png' ? 'png' : image?.mimeType === 'image/jpeg' ? 'jpg' : '';
    if (!bin || !view || view.buffer !== 0 || !ext) throw Error(`Texture ${index} requires an embedded PNG or JPEG`);
    const start = view.byteOffset ?? 0;
    if (start < 0 || view.byteLength < 1 || start + view.byteLength > bin.length) throw Error(`Bad image ${index}`);
    const bytes = bin.slice(start, start + view.byteLength);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
    const label = image!.name?.replace(/[^\w.-]/g, '_').slice(0, 72) || 'Texture';
    const path = `textures/${label}_${hash.slice(0, 16)}.${ext}`;
    images.set(path, bytes);
    const result = doc.textures.length;
    doc.textures.push({ path, sampler: tex?.sampler === undefined ? undefined : table.samplers?.[tex.sampler] });
    local.set(index, result);
    return result;
  }
  async function visit(value: unknown): Promise<void> {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'extras') continue;
      if (key.endsWith('Texture') && child && Number.isInteger(child.index)) child.index = await texture(child.index);
      else await visit(child);
    }
  }
  await visit(doc.material);
  return { doc, images };
}
