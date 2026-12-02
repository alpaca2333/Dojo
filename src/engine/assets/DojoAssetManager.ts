import { DojoAssetLoader, DojoCharacterAsset } from './DojoAssetLoader';
import { DojoModelMeta } from './ModelMeta';
import {
  DanimAsset,
  DanimDocument,
  bakeDanimFromThreeClip,
  decodeDanim,
  encodeDanim,
} from '../anim/DanimFormat';
import { DojoAnimClip } from '../anim/AnimClip';
import { DojoSkeleton } from '../anim/Skeleton';
import {
  PoseSearchDatabaseDoc,
  PoseSearchSchemaDoc,
} from '../motionmatching/MotionMatchingTypes';
import {
  compilePoseSearchSchema,
  createDefaultPoseSearchSchema,
} from '../motionmatching/PoseSearchSchema';
import {
  PoseSearchIndex,
  buildPoseSearchIndex,
  createDefaultPoseSearchDatabase,
} from '../motionmatching/PoseSearchIndex';

export type AssetKind = 'model' | 'animation' | 'pose_schema' | 'motion_db';

export interface AssetEntry {
  path: string;
  dir: string;
  name: string;
  fileName: string;
  ext: string;
  kind: AssetKind;
  size: number;
  mtimeMs: number;
  metaPath?: string;
}

export interface AssetCatalog {
  folders: string[];
  entries: AssetEntry[];
}

export interface ImportReport {
  importedPaths: string[];
  messages: string[];
}

function getModelMetaPath(modelPath: string): string {
  return modelPath.replace(/\.(glb|gltf)$/i, '') + '.dmesh.json';
}

function joinAssetPath(dir: string, fileName: string): string {
  const cleanDir = dir.replace(/^\/+|\/+$/g, '');
  return cleanDir ? `${cleanDir}/${fileName}` : fileName;
}

function sanitizeBaseName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5.]+/g, '_');
}

export class DojoAssetManager {
  private readonly loader = new DojoAssetLoader();

  public async listAssets(): Promise<AssetCatalog> {
    const res = await fetch('/__dojo_assets/list', { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Failed to list assets (${res.status})`);
    }
    return (await res.json()) as AssetCatalog;
  }

  public async readFileArrayBuffer(relPath: string): Promise<ArrayBuffer> {
    const res = await fetch(
      `/__dojo_assets/file?path=${encodeURIComponent(relPath)}`,
      { cache: 'no-store' },
    );
    if (!res.ok) {
      throw new Error(`Failed to read "${relPath}" (${res.status})`);
    }
    return res.arrayBuffer();
  }

  public async readFileText(relPath: string): Promise<string | null> {
    const res = await fetch(
      `/__dojo_assets/file?path=${encodeURIComponent(relPath)}`,
      { cache: 'no-store' },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Failed to read "${relPath}" (${res.status})`);
    }
    return res.text();
  }

  public async writeFileBytes(
    relPath: string,
    bytes: Uint8Array | ArrayBuffer,
  ): Promise<void> {
    const body =
      bytes instanceof Uint8Array
        ? new Uint8Array(bytes).buffer
        : bytes;
    const res = await fetch(
      `/__dojo_assets/file?path=${encodeURIComponent(relPath)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
      },
    );
    if (!res.ok) {
      const msg = await res.text();
      throw new Error(`Failed to write "${relPath}": ${msg}`);
    }
  }

  public async writeFileJson(relPath: string, data: unknown): Promise<void> {
    const text = JSON.stringify(data, null, 2) + '\n';
    const bytes = new TextEncoder().encode(text);
    await this.writeFileBytes(relPath, bytes);
  }

  public async createFolder(relPath: string): Promise<void> {
    const res = await fetch('/__dojo_assets/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: relPath }),
    });
    if (!res.ok) {
      throw new Error(`Failed to create folder "${relPath}"`);
    }
  }

  public async deletePath(relPath: string): Promise<void> {
    const res = await fetch(
      `/__dojo_assets/file?path=${encodeURIComponent(relPath)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) {
      throw new Error(`Failed to delete "${relPath}"`);
    }
  }

  public async renamePath(from: string, to: string): Promise<void> {
    const res = await fetch('/__dojo_assets/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to }),
    });
    if (!res.ok) {
      throw new Error(`Failed to rename "${from}" -> "${to}"`);
    }
  }

  public async loadModel(modelPath: string): Promise<DojoCharacterAsset> {
    const buffer = await this.readFileArrayBuffer(modelPath);
    const metaPath = getModelMetaPath(modelPath);
    const metaText = await this.readFileText(metaPath);
    let rawMeta: Partial<DojoModelMeta> | undefined;
    if (metaText) {
      try {
        rawMeta = JSON.parse(metaText) as Partial<DojoModelMeta>;
      } catch {
        rawMeta = undefined;
      }
    }

    const fileName = modelPath.split('/').pop() ?? modelPath;
    const baseName = fileName.replace(/\.(glb|gltf)$/i, '');
    return this.loader.loadCharacterFromGlbBuffer(
      buffer,
      baseName,
      rawMeta,
      modelPath,
    );
  }

  public async saveModelMeta(
    modelPath: string,
    meta: DojoModelMeta,
  ): Promise<string> {
    const metaPath = getModelMetaPath(modelPath);
    await this.writeFileJson(metaPath, meta);
    return metaPath;
  }

  public async loadAnimation(animPath: string): Promise<DojoAnimClip> {
    const buffer = await this.readFileArrayBuffer(animPath);
    const danimAsset = decodeDanim(buffer);
    return DojoAnimClip.fromDanimAsset(danimAsset, animPath);
  }

  public async saveAnimation(
    animPath: string,
    danim: DanimAsset,
  ): Promise<void> {
    const encoded = encodeDanim(danim.doc, danim.binary);
    await this.writeFileBytes(animPath, encoded);
  }

  public async loadPoseSchema(relPath: string): Promise<PoseSearchSchemaDoc> {
    const text = await this.readFileText(relPath);
    if (!text) {
      throw new Error(`Pose Search Schema not found: "${relPath}"`);
    }
    return JSON.parse(text) as PoseSearchSchemaDoc;
  }

  public async savePoseSchema(
    relPath: string,
    doc: PoseSearchSchemaDoc,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
  }

  public async createPoseSchema(
    dir: string,
    name: string,
  ): Promise<string> {
    const cleanName = sanitizeBaseName(name.replace(/\.dschema\.json$/i, '')) || 'PSS_NewSchema';
    const destDir = dir || 'motion';
    const relPath = joinAssetPath(destDir, `${cleanName}.dschema.json`);
    const doc = createDefaultPoseSearchSchema(cleanName);
    await this.savePoseSchema(relPath, doc);
    return relPath;
  }

  public async loadMotionDatabase(
    relPath: string,
  ): Promise<PoseSearchDatabaseDoc> {
    const text = await this.readFileText(relPath);
    if (!text) {
      throw new Error(`Motion Matching Database not found: "${relPath}"`);
    }
    return JSON.parse(text) as PoseSearchDatabaseDoc;
  }

  public async saveMotionDatabase(
    relPath: string,
    doc: PoseSearchDatabaseDoc,
  ): Promise<void> {
    await this.writeFileJson(relPath, doc);
  }

  public async createMotionDatabase(
    dir: string,
    name: string,
    schemaPath = 'motion/PSS_Locomotion.dschema.json',
  ): Promise<string> {
    const cleanName = sanitizeBaseName(name.replace(/\.dmm\.json$/i, '')) || 'PSD_NewDatabase';
    const destDir = dir || 'motion';
    const relPath = joinAssetPath(destDir, `${cleanName}.dmm.json`);
    const doc = createDefaultPoseSearchDatabase(cleanName, schemaPath);
    await this.saveMotionDatabase(relPath, doc);
    return relPath;
  }

  /**
   * Loads a Motion Matching Database (.dmm.json), its referenced Schema (.dschema.json),
   * and all enabled animation clips (.danim), then compiles & builds a ready PoseSearchIndex.
   */
  public async loadAndBuildMotionIndex(
    dbPath: string,
    skeleton: DojoSkeleton,
  ): Promise<{
    dbDoc: PoseSearchDatabaseDoc;
    schemaDoc: PoseSearchSchemaDoc;
    index: PoseSearchIndex;
  }> {
    const dbDoc = await this.loadMotionDatabase(dbPath);
    let schemaDoc: PoseSearchSchemaDoc;
    try {
      schemaDoc = dbDoc.schemaPath
        ? await this.loadPoseSchema(dbDoc.schemaPath)
        : createDefaultPoseSearchSchema();
    } catch {
      schemaDoc = createDefaultPoseSearchSchema();
    }

    const compiled = compilePoseSearchSchema(schemaDoc);
    const uniquePaths = Array.from(
      new Set(
        dbDoc.assets
          .filter((a) => a.enabled && a.animPath)
          .map((a) => a.animPath),
      ),
    );

    const clipsByAnimPath = new Map<string, DojoAnimClip>();
    await Promise.all(
      uniquePaths.map(async (animPath) => {
        try {
          const clip = await this.loadAnimation(animPath);
          clipsByAnimPath.set(animPath, clip);
        } catch {
          // Skip missing clips gracefully so editor can still inspect and repair
        }
      }),
    );

    const index = buildPoseSearchIndex(
      dbDoc,
      compiled,
      skeleton,
      clipsByAnimPath,
    );
    return { dbDoc, schemaDoc, index };
  }

  /**
   * Imports external `.glb` / `.gltf` / `.danim` files into `assets/`:
   * - GLB with SkinnedMesh -> saved as model `.glb` + auto-generated `.dmesh.json` (if missing)
   * - GLB with Animations -> baked into `.danim` (preserving existing notifies/curves if overwriting!)
   * - `.danim` -> saved directly
   */
  public async importExternalFiles(
    files: FileList | File[],
    targetDir = '',
  ): Promise<ImportReport> {
    const importedPaths: string[] = [];
    const messages: string[] = [];

    for (const file of Array.from(files)) {
      const lower = file.name.toLowerCase();

      if (lower.endsWith('.danim')) {
        const buf = await file.arrayBuffer();
        decodeDanim(buf); // validate container
        const destDir = targetDir || 'animations';
        const destPath = joinAssetPath(destDir, sanitizeBaseName(file.name));
        await this.writeFileBytes(destPath, buf);
        importedPaths.push(destPath);
        messages.push(`导入动画 ${destPath}`);
        continue;
      }

      if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
        const buf = await file.arrayBuffer();
        const gltf = await this.loader.parseGlbBuffer(buf);

        let hasSkinnedMesh = false;
        gltf.scene.traverse((obj) => {
          if ((obj as { isSkinnedMesh?: boolean }).isSkinnedMesh) {
            hasSkinnedMesh = true;
          }
        });

        const baseName = sanitizeBaseName(
          file.name.replace(/\.(glb|gltf)$/i, ''),
        );

        if (hasSkinnedMesh) {
          const destDir = targetDir || 'models';
          const ext = lower.endsWith('.glb') ? '.glb' : '.gltf';
          const modelPath = joinAssetPath(destDir, `${baseName}${ext}`);
          await this.writeFileBytes(modelPath, buf);

          const metaPath = getModelMetaPath(modelPath);
          const existingMeta = await this.readFileText(metaPath);
          if (!existingMeta) {
            const tempAsset = this.loader.buildCharacterFromGltf(
              gltf,
              baseName,
              undefined,
              modelPath,
            );
            if (tempAsset.meta) {
              await this.writeFileJson(metaPath, tempAsset.meta);
            }
          }

          importedPaths.push(modelPath);
          messages.push(`导入模型 ${modelPath}`);
        }

        if (gltf.animations.length > 0) {
          const animDir = targetDir || 'animations';
          for (let i = 0; i < gltf.animations.length; i++) {
            const threeClip = gltf.animations[i];
            const clipBaseName =
              gltf.animations.length === 1
                ? baseName
                : sanitizeBaseName(threeClip.name || `${baseName}_${i}`);
            const animPath = joinAssetPath(animDir, `${clipBaseName}.danim`);

            // Preserve existing authored notifies/curves/sections if re-importing over an existing .danim
            let existingDoc: DanimDocument | undefined;
            try {
              const oldBuf = await this.readFileArrayBuffer(animPath);
              existingDoc = decodeDanim(oldBuf).doc;
            } catch {
              existingDoc = undefined;
            }

            const baked = bakeDanimFromThreeClip(
              threeClip,
              {
                name: clipBaseName,
                sampleRate: 60,
                sourceFileName: file.name,
                sourceTool: 'Dojo GLB Importer',
              },
              existingDoc,
            );

            await this.saveAnimation(animPath, baked);
            importedPaths.push(animPath);
            messages.push(
              existingDoc
                ? `重导并保留标注: ${animPath}`
                : `烘焙动画: ${animPath} (${baked.doc.frameCount}f, ${(baked.binary.byteLength / 1024).toFixed(1)}KB)`,
            );
          }
        }

        if (!hasSkinnedMesh && gltf.animations.length === 0) {
          messages.push(`跳过 ${file.name}（未检测到 SkinnedMesh 或动画轨道）`);
        }
      }
    }

    return { importedPaths, messages };
  }
}

export const dojoAssetManager = new DojoAssetManager();
