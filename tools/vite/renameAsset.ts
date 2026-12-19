import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import ts from 'typescript';
import { AssetReferenceIndex, QueryError } from './assetReferenceIndex';
import {
  assetPath,
  extractReferences,
  extractTsImports,
  formatTsImportSpecifier,
  isSource,
  scriptFields,
  serializeTsStringLiteral,
} from './referenceExtractors';
import type { RenameDocument } from '../../src/engine/assets/AssetRename';
import type { ReferenceLocation } from '../../src/engine/assets/AssetReferences';

type Edit = { start: number; end: number; raw: string };
const conflict = (message: string): never => {
  throw new QueryError(409, message);
};
const exists = (f: string) => !!fs.lstatSync(f, { throwIfNoEntry: false }); // includes dangling symlinks
// Some project mounts (including FUSE) don't implement hard links. Both paths must be no-clobber.
function linkOrCopy(src: string, dest: string) {
  try {
    fs.linkSync(src, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw e;
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  }
}
const meta = (p: string) => p.replace(/\.(?:glb|gltf)$/i, '.dmesh.json');
const otherModel = (p: string) =>
  p.replace(/\.(glb|gltf)$/i, (_, ext: string) => (ext.toLowerCase() === 'glb' ? '.gltf' : '.glb'));
const extension = (p: string) => p.match(/(?:\.d[^.\/]+\.json|\.d\.ts|\.[^.\/]+)$/i)?.[0] ?? '';
const isSafeRelative = (p: string) =>
  typeof p === 'string' &&
  !!p &&
  assetPath(p) === p &&
  !p.split('/').some((s) => s.startsWith('.'));

function isInsideWatchedDir(p: string, watchedDirs: readonly string[]): boolean {
  for (const d of watchedDirs) {
    if (p === d || p.startsWith(`${d}/`)) return true;
  }
  return false;
}

// Include membership as well as versions: a newly created referencer or entry inside a moved folder invalidates a plan.
function snapshot(root: string, extra: Set<string>, watchedDirs: readonly string[] = []) {
  const stamps = new Map<string, string>();
  function walk(dir: string) {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (isInsideWatchedDir(p, watchedDirs)) stamps.set(`dir:${p}`, 'dir');
        walk(p);
      } else if (e.isFile() && (extra.has(p) || isSource(p) || isInsideWatchedDir(p, watchedDirs))) {
        const s = fs.lstatSync(path.join(root, p), { bigint: true });
        stamps.set(p, `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`);
      }
    }
  }
  walk('');
  return stamps;
}

/** Locate exact JSON tokens (including override *keys*), never reserialize unrelated data. */
function jsonEdits(text: string, rows: ReferenceLocation[], moves: Map<string, string>): Edit[] {
  JSON.parse(text);
  const ast = ts.parseJsonText('asset.json', text);
  const stmt = ast.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt)) throw Error('Expected JSON document');
  const maps = new Map<ts.ObjectLiteralExpression, Map<string, ts.PropertyAssignment>>();
  function properties(obj: ts.ObjectLiteralExpression) {
    let map = maps.get(obj);
    if (!map) {
      map = new Map();
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name) || map.has(prop.name.text))
          throw Error('Ambiguous JSON property');
        map.set(prop.name.text, prop);
      }
      maps.set(obj, map);
    }
    return map;
  }
  return rows.map((row) => {
    const keys = row.fieldPath
      .slice(1)
      .split('/')
      .map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'));
    let node: ts.Expression | undefined = stmt.expression;
    const next = moves.get(row.targetPath)!;
    for (const [i, key] of keys.entries()) {
      if (node && ts.isObjectLiteralExpression(node)) {
        const map = properties(node),
          prop = map.get(key);
        if (row.usage === 'overrideKey' && i === keys.length - 1) {
          if (map.has(next)) conflict(`Override key already exists: ${next}`);
          node = prop?.name as ts.StringLiteral | undefined;
        } else node = prop?.initializer;
      } else node = node && ts.isArrayLiteralExpression(node) ? node.elements[Number(key)] : undefined;
    }
    if (!node || !ts.isStringLiteral(node) || assetPath(node.text) !== row.targetPath)
      throw Error(`Reference no longer matches ${row.fieldPath}`);
    return { start: node.getStart(ast), end: node.end, raw: JSON.stringify(next) };
  });
}

function patchText(
  p: string,
  text: string,
  rows: ReferenceLocation[],
  moves: Map<string, string>,
  fileExists: (candidate: string) => boolean = () => false,
): { text: string; count: number } {
  let edits: Edit[];
  if (p.toLowerCase().endsWith('.ts')) {
    edits = [];
    const propRows = rows.filter((r) => r.usage !== 'tsImport');
    if (propRows.length) {
      const literals = new Map<string, { start: number; end: number; old: string }>();
      scriptFields(p, text, (key, old, start, end) => literals.set(key, { old, start, end }), fileExists);
      for (const row of propRows) {
        const literal = literals.get(row.fieldPath);
        if (!literal || assetPath(literal.old) !== row.targetPath) throw Error('Script default changed');
        edits.push({
          start: literal.start,
          end: literal.end,
          raw: JSON.stringify(moves.get(row.targetPath)!),
        });
      }
    }
    const nextSourcePath = moves.get(p) ?? p;
    const movedDir = path.posix.dirname(p) !== path.posix.dirname(nextSourcePath);
    const tsImports = extractTsImports(p, text, fileExists);
    for (const imp of tsImports) {
      const targetMoved = imp.targetPath ? moves.has(imp.targetPath) : false;
      if (!targetMoved && !movedDir) continue;
      const nextSpec = formatTsImportSpecifier(nextSourcePath, imp, moves);
      if (nextSpec === imp.specifier) continue;
      edits.push({
        start: imp.start,
        end: imp.end,
        raw: serializeTsStringLiteral(nextSpec, imp.quote),
      });
    }
  } else {
    edits = jsonEdits(text, rows, moves);
  }
  if (!edits.length) return { text, count: 0 };
  const parts: string[] = [];
  let pos = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (pos > edit.start) throw Error('Overlapping reference fields');
    parts.push(text.slice(pos, edit.start), edit.raw);
    pos = edit.end;
  }
  return { text: parts.join('') + text.slice(pos), count: edits.length };
}

/** Use the same declared-field extractors for drafts, baselines and undo documents. Never write them. */
export async function rewriteRenameDocuments(root: string, documents: RenameDocument[], moves: Map<string, string>) {
  const ids = new Set<string>();
  const definitions = new Map<string, RenameDocument>();
  const draftPaths = new Set<string>();
  for (const document of documents) {
    if (!document || typeof document.id !== 'string' || ids.has(document.id) ||
        assetPath(document.path) !== document.path || typeof document.text !== 'string') {
      throw new QueryError(400, 'Invalid or duplicate editor draft');
    }
    ids.add(document.id);
    draftPaths.add(document.path);
    if (document.role !== 'history') definitions.set(`${document.scope ?? ''}:${document.role ?? 'current'}:${document.path}`, document);
  }
  const fileExists = (cand: string) => {
    if (moves.has(cand) || draftPaths.has(cand)) return true;
    try {
      return fs.lstatSync(path.join(root, cand)).isFile();
    } catch {
      return false;
    }
  };
  const definitionCache = new Map<string, Promise<Record<string, any>>>();
  const load = (p: string, role: string, scope: string): Promise<Record<string, any>> => {
    const key = JSON.stringify([scope, role, p]);
    let pending = definitionCache.get(key);
    if (!pending) { pending = readDefinition(p, role, scope); definitionCache.set(key, pending); }
    return pending;
  };
  const readDefinition = async (p: string, role: string, scope: string): Promise<Record<string, any>> => {
    if (assetPath(p) !== p) throw Error(`Invalid definition path: ${p}`);
    if (role === 'history' && p.toLowerCase().endsWith('.ts')) {
      // Undo may refer to fields introduced or removed by an unsaved script schema.
      return { ...await load(p, 'baseline', scope), ...await load(p, 'current', scope) };
    }
    const draft = definitions.get(`${scope}:${role === 'history' ? 'current' : role}:${p}`);
    let text = draft?.text;
    if (text === undefined) {
      const file = fs.realpathSync(path.join(root, p));
      if (!file.startsWith(root + path.sep)) throw Error('Definition outside asset root');
      text = fs.readFileSync(file, 'utf8');
    }
    return p.toLowerCase().endsWith('.ts') ? scriptFields(p, text, undefined, fileExists) : JSON.parse(text);
  };
  const patched: RenameDocument[] = [];
  for (const document of documents) {
    const { path: p, text } = document;
    let next = text;
    if (isSource(p)) {
      // A temporarily incomplete unrelated script need not block renaming/moving another asset.
      let candidate = true;
      if (p.toLowerCase().endsWith('.ts')) {
        const nextPath = moves.get(p) ?? p;
        candidate = path.posix.dirname(p) !== path.posix.dirname(nextPath);
        if (!candidate) {
          const ast = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true);
          const visit = (node: ts.Node) => {
            if (ts.isStringLiteralLike(node)) {
              if (moves.has(assetPath(node.text) ?? '')) candidate = true;
              else if (
                node.text === '.' ||
                node.text === '..' ||
                node.text.startsWith('./') ||
                node.text.startsWith('../')
              ) {
                const base = path.posix.normalize(path.posix.join(path.posix.dirname(p), node.text.split(/[?#]/)[0]));
                for (const oldPath of moves.keys()) {
                  if (
                    oldPath === base ||
                    oldPath.startsWith(`${base}.`) ||
                    oldPath.startsWith(`${base}/`) ||
                    (base === '.' && !oldPath.includes('/'))
                  ) {
                    candidate = true;
                    break;
                  }
                }
              }
            }
            if (!candidate) ts.forEachChild(node, visit);
          };
          visit(ast);
        }
      }
      if (candidate) try {
        const doc = p.toLowerCase().endsWith('.ts')
          ? scriptFields(p, text, undefined, fileExists)
          : JSON.parse(text);
        const role = document.role ?? 'current';
        const result = await extractReferences(p, doc, dependency => load(dependency, role, document.scope ?? ''));
        if (result.warnings.length) throw Error(result.warnings.join('; '));
        const rows = result.edges.filter(row => moves.has(row.targetPath));
        const needsSelfTsMove =
          p.toLowerCase().endsWith('.ts') &&
          path.posix.dirname(p) !== path.posix.dirname(moves.get(p) ?? p);
        if (rows.length || needsSelfTsMove) {
          next = patchText(p, text, rows, moves, fileExists).text;
        }
      } catch (error) {
        conflict(`Cannot update editor draft ${p} (${document.id}): ${error instanceof Error ? error.message : error}`);
      }
    }
    patched.push({ ...document, path: moves.get(p) ?? p, text: next });
  }
  return patched;
}

async function stage(
  root: string,
  p: string,
  file: string,
  rows: ReferenceLocation[],
  moves: Map<string, string>,
  fileExists: (candidate: string) => boolean,
): Promise<number> {
  const src = path.join(root, p);
  const decode = (b: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b);
  let editCount = 0;
  if (p.toLowerCase().endsWith('.danim')) {
    const fd = fs.openSync(src, 'r');
    let offset: number;
    try {
      const read = (at: number, n: number) => {
        const buf = Buffer.alloc(n);
        for (let i = 0; i < n; ) {
          const bytes = fs.readSync(fd, buf, i, n - i, at + i);
          if (!bytes) throw Error('Truncated DANIM');
          i += bytes;
        }
        return buf;
      };
      const header = read(0, 16),
        size = header.readUInt32LE(8);
      offset = 16 + size;
      if (
        header.readUInt32LE(0) !== 0x4d4e4144 ||
        header.readUInt16LE(4) !== 1 ||
        size % 4 ||
        offset + header.readUInt32LE(12) > fs.fstatSync(fd).size
      )
        throw Error('Invalid DANIM');
      const patched = patchText(p, decode(read(16, size)).trimEnd(), rows, moves, fileExists);
      editCount = patched.count;
      const json = Buffer.from(patched.text);
      const pad = Buffer.alloc((4 - (json.length % 4)) % 4, 0x20);
      header.writeUInt32LE(json.length + pad.length, 8);
      fs.writeFileSync(file, Buffer.concat([header, json, pad]));
    } finally {
      fs.closeSync(fd);
    }
    await pipeline(
      fs.createReadStream(src, { start: offset }),
      fs.createWriteStream(file, { flags: 'a' }),
    );
  } else {
    const patched = patchText(p, decode(fs.readFileSync(src)), rows, moves, fileExists);
    editCount = patched.count;
    fs.writeFileSync(file, patched.text);
  }
  fs.chmodSync(file, fs.statSync(src).mode & 0o777);
  return editCount;
}

interface MovePlan {
  moves: Map<string, string>;
  draftMoves: Map<string, string>;
  folderMoves: [string, string][];
  extraRelevant: Set<string>;
  validateDestinations: () => void;
}

function ensureDirWithRollback(root: string, relDir: string, rollback: (() => void)[]) {
  if (!relDir) return;
  const parts = relDir.split('/');
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!exists(cur)) {
      fs.mkdirSync(cur);
      const created = cur;
      rollback.push(() => fs.rmdirSync(created));
    }
  }
}

/** Shared transactional executor for single rename, cross-directory move, and batch/folder move. */
async function executeAssetMoves(
  rootDir: string,
  tmpDir: string,
  index: AssetReferenceIndex,
  plan: MovePlan,
  protectedPaths: readonly string[] = [],
  scriptWorkspaceOpen = false,
  beforeCommit: () => void = () => {},
  preview = false,
  documents: RenameDocument[] = [],
) {
  const root = fs.realpathSync(rootDir);
  const abs = (p: string) => path.join(root, p);
  const { moves, draftMoves, folderMoves, extraRelevant, validateDestinations } = plan;

  validateDestinations();

  const watchedDirs = folderMoves.map(([srcDir]) => srcDir);
  const relevant = new Set([...moves.keys(), ...extraRelevant]);
  const before = snapshot(root, relevant, watchedDirs);
  for (const p of moves.keys()) {
    if (!before.has(p)) conflict(`Not a regular project asset: ${p}`);
  }
  const fileExists = (cand: string) => {
    if (before.has(cand)) return true;
    try {
      return fs.lstatSync(abs(cand)).isFile();
    } catch {
      return false;
    }
  };

  const incoming = moves.size
    ? await index.verifiedIncoming([...moves.keys(), ...moves.values()])
    : new Map<string, ReferenceLocation[]>();

  const bySource = new Map<string, ReferenceLocation[]>();
  for (const [old, dest] of moves) {
    if (incoming.get(dest)?.length) conflict(`The new path already has references: ${dest}`);
    for (const row of incoming.get(old) ?? []) {
      if (!before.has(row.sourcePath)) conflict(`Source changed: ${row.sourcePath}`);
      if (!bySource.has(row.sourcePath)) bySource.set(row.sourcePath, []);
      bySource.get(row.sourcePath)!.push(row);
    }
  }
  // A TS file moved across directories may need its own relative imports rewritten even if its targets did not move.
  for (const [old, dest] of moves) {
    if (old.toLowerCase().endsWith('.ts') && path.posix.dirname(old) !== path.posix.dirname(dest)) {
      if (!bySource.has(old)) bySource.set(old, []);
    }
  }

  // Filter TS sources whose computed edits are zero (e.g. sibling files moved together in the same folder).
  const editCounts = new Map<string, number>();
  for (const [p, rows] of [...bySource]) {
    if (p.toLowerCase().endsWith('.ts')) {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(abs(p)));
      const { count } = patchText(p, text, rows, moves, fileExists);
      if (count === 0) {
        bySource.delete(p);
      } else {
        editCounts.set(p, count);
      }
    } else {
      editCounts.set(p, rows.length);
    }
  }

  const affected = new Set([...moves.keys(), ...bySource.keys()]);
  const patchedDocuments = await rewriteRenameDocuments(root, documents, draftMoves);
  const changed = new Set<string>([...affected, ...moves.values()]);
  for (const [oldDir, newDir] of folderMoves) {
    changed.add(oldDir);
    changed.add(newDir);
  }
  const summary = {
    documents: patchedDocuments,
    moves: [...draftMoves] as [string, string][],
    folderMoves,
    changed: [...changed],
    affected: [...affected],
    files: bySource.size,
    positions: [...editCounts.values()].reduce((n, count) => n + count, 0),
  };
  // Planning never writes files or bypasses the commit-time editor/version guards.
  if (preview) return summary;

  const open = [...affected].find(
    (p) => protectedPaths.includes(p) || (scriptWorkspaceOpen && p.toLowerCase().endsWith('.ts')),
  );
  if (open) conflict(`Save and close the affected editor before renaming: ${open}`);

  fs.mkdirSync(tmpDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpDir, 'asset-rename-'));
  const staged = new Map<string, string>();
  const rollback: (() => void)[] = [];
  let retain = false;
  try {
    for (const [p, rows] of bySource) {
      const file = path.join(dir, `new-${staged.size}`);
      await stage(root, p, file, rows, moves, fileExists);
      staged.set(p, file);
    }
    const stagingDevice = fs.statSync(dir).dev;
    if ([...affected].some((p) => fs.statSync(abs(p)).dev !== stagingDevice))
      conflict('Rename staging (.tmp) and affected assets must be on the same filesystem');
    if (folderMoves.some(([srcDir]) => fs.statSync(abs(srcDir)).dev !== stagingDevice))
      conflict('Rename staging (.tmp) and affected folders must be on the same filesystem');

    validateDestinations();
    const now = snapshot(root, relevant, watchedDirs);
    if (now.size !== before.size || [...before].some(([p, stamp]) => now.get(p) !== stamp))
      conflict('Assets changed during rename; retry');
    beforeCommit();

    // If the process is killed, the backup numbers still map unambiguously to their source paths.
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ moves: [...moves], folderMoves, originals: [...affected] }),
    );

    // Create destination directories (shallowest first) before placing files.
    const destDirs = new Set<string>();
    for (const [, newDir] of folderMoves) destDirs.add(newDir);
    for (const dest of moves.values()) {
      const parent = path.posix.dirname(dest);
      if (parent && parent !== '.') destDirs.add(parent);
    }
    for (const relDir of [...destDirs].sort((a, b) => a.split('/').length - b.split('/').length)) {
      ensureDirWithRollback(root, relDir, rollback);
    }

    // Preserve originals on the same filesystem. link (unlike rename) never overwrites a destination.
    for (const [old, dest] of moves) {
      linkOrCopy(staged.get(old) ?? abs(old), abs(dest));
      rollback.push(() => fs.unlinkSync(abs(dest)));
    }
    let i = 0;
    for (const p of affected) {
      const orig = abs(p),
        backup = path.join(dir, `original-${i++}`);
      linkOrCopy(orig, backup);
      if (moves.has(p)) {
        fs.unlinkSync(orig);
        rollback.push(() => linkOrCopy(backup, orig));
      } else {
        fs.renameSync(staged.get(p)!, orig);
        rollback.push(() => fs.renameSync(backup, orig));
      }
    }

    // Remove emptied source folders deepest-first.
    const dirsToRemove = folderMoves
      .map(([oldDir]) => oldDir)
      .sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
    for (const oldDir of dirsToRemove) {
      const oldAbs = abs(oldDir);
      fs.rmdirSync(oldAbs);
      rollback.push(() => fs.mkdirSync(oldAbs));
    }
  } catch (error) {
    const failures = [];
    for (const undo of rollback.reverse())
      try {
        undo();
      } catch (e) {
        failures.push(String(e));
      }
    if (failures.length) {
      retain = true;
      throw Error(`Rename rollback incomplete; originals retained at ${dir}: ${failures.join('; ')}`);
    }
    throw error;
  } finally {
    if (!retain)
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        console.warn(`Could not clean rename staging area ${dir}`, e);
      }
  }
  return summary;
}

/** Process-level transaction for same-directory asset rename. */
export async function renameAsset(
  rootDir: string,
  tmpDir: string,
  index: AssetReferenceIndex,
  from: string,
  to: string,
  protectedPaths: readonly string[] = [],
  scriptWorkspaceOpen = false,
  beforeCommit: () => void = () => {},
  preview = false,
  documents: RenameDocument[] = [],
) {
  if (
    ![from, to].every(isSafeRelative) ||
    from === to ||
    path.posix.dirname(from) !== path.posix.dirname(to) ||
    !extension(from) ||
    extension(from) !== extension(to)
  )
    throw new QueryError(400, 'Rename must keep the directory and asset extension');
  const root = fs.realpathSync(rootDir),
    abs = (p: string) => path.join(root, p);
  if (fs.realpathSync(path.dirname(abs(from))) !== path.dirname(abs(from)))
    conflict('Cannot rename through a symbolic link');
  if (!fs.lstatSync(abs(from), { throwIfNoEntry: false })?.isFile())
    throw new QueryError(404, 'Asset file not found');

  const moves = new Map([[from, to]]);
  if (meta(from) !== from) {
    if (exists(abs(meta(to)))) conflict(`Destination metadata exists: ${meta(to)}`);
    if (exists(abs(meta(from)))) moves.set(meta(from), meta(to));
  }
  const draftMoves = new Map(moves);
  // An unsaved model sidecar may exist only in memory.
  if (meta(from) !== from) draftMoves.set(meta(from), meta(to));

  const validateDestinations = () => {
    if (meta(from) !== from && exists(abs(meta(from))) !== moves.has(meta(from)))
      conflict('Model metadata changed; retry');
    if (
      moves.has(meta(from)) &&
      meta(from) !== from &&
      [from, to].some((p) => exists(abs(otherModel(p))))
    )
      conflict('Model metadata would be shared between two models');
    for (const dest of moves.values())
      if (exists(abs(dest))) conflict(`Destination already exists: ${dest}`);
    if (meta(from) !== from && exists(abs(meta(to))))
      conflict(`Destination metadata exists: ${meta(to)}`);
  };

  return executeAssetMoves(
    rootDir,
    tmpDir,
    index,
    {
      moves,
      draftMoves,
      folderMoves: [],
      extraRelevant: new Set([meta(from)]),
      validateDestinations,
    },
    protectedPaths,
    scriptWorkspaceOpen,
    beforeCommit,
    preview,
    documents,
  );
}

/** Process-level transaction for moving one or more files and/or folders into targetDir. */
export async function moveAssets(
  rootDir: string,
  tmpDir: string,
  index: AssetReferenceIndex,
  rawItems: readonly string[],
  rawTargetDir: string,
  protectedPaths: readonly string[] = [],
  scriptWorkspaceOpen = false,
  beforeCommit: () => void = () => {},
  preview = false,
  documents: RenameDocument[] = [],
) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new QueryError(400, 'Move requires at least one item');
  }
  const targetDir = typeof rawTargetDir === 'string' ? rawTargetDir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '') : '';
  if (targetDir !== '' && !isSafeRelative(targetDir)) {
    throw new QueryError(400, 'Invalid target directory');
  }
  const root = fs.realpathSync(rootDir);
  const abs = (p: string) => (p ? path.join(root, p) : root);
  const targetAbs = abs(targetDir);
  const targetStat = fs.lstatSync(targetAbs, { throwIfNoEntry: false });
  if (!targetStat?.isDirectory()) {
    throw new QueryError(404, `Target directory not found: ${targetDir || 'assets/'}`);
  }
  if (fs.realpathSync(targetAbs) !== targetAbs) {
    conflict('Cannot move into a symbolic link directory');
  }

  const normalizedItems: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawItems) {
    const clean = typeof raw === 'string' ? raw.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '') : '';
    if (!isSafeRelative(clean)) {
      throw new QueryError(400, `Invalid asset or folder path: ${String(raw)}`);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      normalizedItems.push(clean);
    }
  }
  // Drop items already covered by a selected ancestor directory.
  normalizedItems.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const topItems: string[] = [];
  for (const item of normalizedItems) {
    if (topItems.some((parent) => item.startsWith(`${parent}/`))) continue;
    topItems.push(item);
  }

  const moves = new Map<string, string>();
  const draftMoves = new Map<string, string>();
  const folderMoves: [string, string][] = [];
  const extraRelevant = new Set<string>();
  const modelSidecarChecks: Array<{ from: string; to: string }> = [];
  const destSet = new Set<string>();
  const destFolderSet = new Set<string>();

  const registerMove = (oldPath: string, newPath: string) => {
    const existing = moves.get(oldPath);
    if (existing) {
      if (existing !== newPath) conflict(`Conflicting destinations for ${oldPath}`);
      return;
    }
    if (destSet.has(newPath) || destFolderSet.has(newPath)) {
      conflict(`Multiple items map to the same destination: ${newPath}`);
    }
    destSet.add(newPath);
    moves.set(oldPath, newPath);
    draftMoves.set(oldPath, newPath);
  };

  for (const item of topItems) {
    const itemAbs = abs(item);
    const parentAbs = path.dirname(itemAbs);
    if (!exists(parentAbs) || fs.realpathSync(parentAbs) !== parentAbs) {
      conflict(`Cannot move through a symbolic link: ${item}`);
    }
    const stat = fs.lstatSync(itemAbs, { throwIfNoEntry: false });
    if (!stat) throw new QueryError(404, `Asset or folder not found: ${item}`);
    if (stat.isSymbolicLink()) conflict(`Cannot move symbolic link: ${item}`);

    const currentParent = path.posix.dirname(item);
    const normParent = currentParent === '.' ? '' : currentParent;
    if (normParent === targetDir) continue; // Already in targetDir

    const baseName = path.posix.basename(item);
    const destItem = targetDir ? `${targetDir}/${baseName}` : baseName;

    if (stat.isDirectory()) {
      if (targetDir === item || targetDir.startsWith(`${item}/`)) {
        conflict(`Cannot move folder into itself or its subfolder: ${item}`);
      }
      if (destFolderSet.has(destItem) || destSet.has(destItem)) {
        conflict(`Multiple items map to the same destination: ${destItem}`);
      }
      destFolderSet.add(destItem);
      const walkFolder = (srcDir: string, dstDir: string) => {
        folderMoves.push([srcDir, dstDir]);
        const entries = fs.readdirSync(abs(srcDir), { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.')) {
            conflict(`Cannot move folder containing hidden entry: ${srcDir}/${entry.name}`);
          }
          const childSrc = `${srcDir}/${entry.name}`;
          const childDst = `${dstDir}/${entry.name}`;
          const childStat = fs.lstatSync(abs(childSrc));
          if (childStat.isSymbolicLink()) {
            conflict(`Cannot move folder containing symbolic link: ${childSrc}`);
          } else if (childStat.isDirectory()) {
            walkFolder(childSrc, childDst);
          } else if (childStat.isFile()) {
            registerMove(childSrc, childDst);
            if (meta(childSrc) !== childSrc) {
              draftMoves.set(meta(childSrc), meta(childDst));
            }
          } else {
            conflict(`Unsupported entry inside folder: ${childSrc}`);
          }
        }
      };
      walkFolder(item, destItem);
    } else if (stat.isFile()) {
      registerMove(item, destItem);
      if (meta(item) !== item) {
        const srcMeta = meta(item);
        const dstMeta = meta(destItem);
        extraRelevant.add(srcMeta);
        draftMoves.set(srcMeta, dstMeta);
        modelSidecarChecks.push({ from: item, to: destItem });
        if (exists(abs(srcMeta))) {
          registerMove(srcMeta, dstMeta);
        }
      }
    } else {
      conflict(`Not a regular project asset or folder: ${item}`);
    }
  }

  if (moves.size === 0 && folderMoves.length === 0) {
    throw new QueryError(400, 'Selected items are already in the target folder');
  }

  const validateDestinations = () => {
    const tStat = fs.lstatSync(targetAbs, { throwIfNoEntry: false });
    if (!tStat?.isDirectory() || fs.realpathSync(targetAbs) !== targetAbs) {
      conflict('Target directory changed; retry');
    }
    for (const [, dstDir] of folderMoves) {
      if (exists(abs(dstDir))) conflict(`Destination folder already exists: ${dstDir}`);
    }
    for (const { from, to } of modelSidecarChecks) {
      const srcMeta = meta(from);
      const dstMeta = meta(to);
      if (exists(abs(srcMeta)) !== moves.has(srcMeta)) {
        conflict('Model metadata changed; retry');
      }
      if (
        moves.has(srcMeta) &&
        [from, to].some((p) => {
          const sibling = otherModel(p);
          return !moves.has(sibling) && exists(abs(sibling));
        })
      ) {
        conflict('Model metadata would be shared between two models');
      }
      if (exists(abs(dstMeta))) {
        conflict(`Destination metadata exists: ${dstMeta}`);
      }
    }
    for (const dest of moves.values()) {
      if (exists(abs(dest))) conflict(`Destination already exists: ${dest}`);
    }
  };

  return executeAssetMoves(
    rootDir,
    tmpDir,
    index,
    {
      moves,
      draftMoves,
      folderMoves,
      extraRelevant,
      validateDestinations,
    },
    protectedPaths,
    scriptWorkspaceOpen,
    beforeCommit,
    preview,
    documents,
  );
}
