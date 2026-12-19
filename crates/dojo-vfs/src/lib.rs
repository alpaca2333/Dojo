//! Virtual File System (`AssetProvider`), disk dev provider, and `.dpak` v1 archive format
//! with Zstd chunk compression for standalone native Dojo builds.

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use thiserror::Error;

pub const DPAK_MAGIC: &[u8; 4] = b"DPAK";
pub const DPAK_VERSION: u16 = 1;

#[derive(Debug, Error)]
pub enum VfsError {
    #[error("Asset not found: {0}")]
    NotFound(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Invalid .dpak archive: {0}")]
    InvalidArchive(String),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

pub trait AssetProvider: Send + Sync {
    fn read_bytes(&self, rel_path: &str) -> Result<Vec<u8>, VfsError>;
    fn exists(&self, rel_path: &str) -> bool;
    fn list_files(&self) -> Vec<String>;

    fn read_string(&self, rel_path: &str) -> Result<String, VfsError> {
        let bytes = self.read_bytes(rel_path)?;
        String::from_utf8(bytes)
            .map_err(|e| VfsError::InvalidArchive(format!("Invalid UTF-8 in {rel_path}: {e}")))
    }

    fn read_json<T: serde::de::DeserializeOwned>(&self, rel_path: &str) -> Result<T, VfsError> {
        let raw = self.read_string(rel_path)?;
        Ok(serde_json::from_str(&raw)?)
    }
}

pub fn normalize_rel_path(rel: &str) -> String {
    rel.replace('\\', "/").trim_start_matches('/').to_string()
}

// ---------------------------------------------------------------------------
// DiskAssetProvider (Native Dev mode)
// ---------------------------------------------------------------------------

pub struct DiskAssetProvider {
    root: PathBuf,
}

impl DiskAssetProvider {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn walk(base: &Path, dir: &Path, out: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                Self::walk(base, &p, out);
            } else if p.is_file() {
                if let Ok(rel) = p.strip_prefix(base) {
                    out.push(normalize_rel_path(&rel.to_string_lossy()));
                }
            }
        }
    }
}

impl AssetProvider for DiskAssetProvider {
    fn read_bytes(&self, rel_path: &str) -> Result<Vec<u8>, VfsError> {
        let clean = normalize_rel_path(rel_path);
        let full = self.root.join(&clean);
        if !full.is_file() {
            return Err(VfsError::NotFound(clean));
        }
        Ok(std::fs::read(full)?)
    }

    fn exists(&self, rel_path: &str) -> bool {
        let clean = normalize_rel_path(rel_path);
        self.root.join(clean).is_file()
    }

    fn list_files(&self) -> Vec<String> {
        let mut out = Vec::new();
        Self::walk(&self.root, &self.root, &mut out);
        out.sort();
        out
    }
}

// ---------------------------------------------------------------------------
// .dpak v1 Archive (Native Release mode)
// Layout:
//   Header (20B): "DPAK" (4B) | version (u16) | flags (u16) | count (u32) | index_offset (u64)
//   Data Blocks:  contiguous raw or zstd-compressed file payloads
//   Index Table:  zstd-compressed JSON `DpakIndex`
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DpakEntryMeta {
    pub path: String,
    pub offset: u64,
    pub compressed_len: u64,
    pub uncompressed_len: u64,
    pub compressed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DpakIndex {
    pub version: u16,
    pub entry_scene: String,
    pub entries: Vec<DpakEntryMeta>,
}

pub struct DpakWriter {
    entry_scene: String,
    files: Vec<(String, Vec<u8>)>,
}

impl DpakWriter {
    pub fn new(entry_scene: impl Into<String>) -> Self {
        Self {
            entry_scene: normalize_rel_path(&entry_scene.into()),
            files: Vec::new(),
        }
    }

    pub fn add_bytes(&mut self, rel_path: impl AsRef<str>, data: Vec<u8>) {
        self.files
            .push((normalize_rel_path(rel_path.as_ref()), data));
    }

    pub fn write_to_file(&self, out_path: &Path) -> Result<DpakIndex, VfsError> {
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = File::create(out_path)?;
        // Reserve 20-byte header
        file.write_all(&[0u8; 20])?;

        let mut cursor: u64 = 20;
        let mut entries = Vec::with_capacity(self.files.len());

        for (path, raw) in &self.files {
            let uncompressed_len = raw.len() as u64;
            let compressed_bytes = zstd::bulk::compress(raw, 3).unwrap_or_else(|_| raw.clone());
            let use_compressed = compressed_bytes.len() < raw.len();
            let payload: &[u8] = if use_compressed {
                &compressed_bytes
            } else {
                raw
            };

            file.write_all(payload)?;
            entries.push(DpakEntryMeta {
                path: path.clone(),
                offset: cursor,
                compressed_len: payload.len() as u64,
                uncompressed_len,
                compressed: use_compressed,
            });
            cursor += payload.len() as u64;
        }

        let index_offset = cursor;
        let index = DpakIndex {
            version: DPAK_VERSION,
            entry_scene: self.entry_scene.clone(),
            entries,
        };
        let index_json = serde_json::to_vec(&index)?;
        let index_comp = zstd::bulk::compress(&index_json, 3).unwrap_or(index_json);
        let index_len = index_comp.len() as u32;
        file.write_all(&index_len.to_le_bytes())?;
        file.write_all(&index_comp)?;

        // Backpatch 20-byte header
        file.seek(SeekFrom::Start(0))?;
        file.write_all(DPAK_MAGIC)?;
        file.write_all(&DPAK_VERSION.to_le_bytes())?;
        file.write_all(&0u16.to_le_bytes())?;
        file.write_all(&(index.entries.len() as u32).to_le_bytes())?;
        file.write_all(&index_offset.to_le_bytes())?;
        file.flush()?;

        Ok(index)
    }
}

enum DpakSource {
    File(PathBuf),
    Memory(Arc<[u8]>),
}

pub struct DpakReader {
    source: DpakSource,
    index: DpakIndex,
    lookup: HashMap<String, DpakEntryMeta>,
}

impl DpakReader {
    fn parse_header(header: &[u8; 20]) -> Result<u64, VfsError> {
        if &header[0..4] != DPAK_MAGIC {
            return Err(VfsError::InvalidArchive("Bad DPAK magic".to_string()));
        }
        let version = u16::from_le_bytes(header[4..6].try_into().unwrap());
        if version > DPAK_VERSION {
            return Err(VfsError::InvalidArchive(format!(
                "Unsupported DPAK version {version}"
            )));
        }
        Ok(u64::from_le_bytes(header[12..20].try_into().unwrap()))
    }

    fn build_lookup(index: &DpakIndex) -> HashMap<String, DpakEntryMeta> {
        let mut lookup = HashMap::with_capacity(index.entries.len());
        for e in &index.entries {
            lookup.insert(e.path.clone(), e.clone());
        }
        lookup
    }

    pub fn open(path: impl Into<PathBuf>) -> Result<Self, VfsError> {
        let path = path.into();
        let mut file = File::open(&path)?;
        let mut header = [0u8; 20];
        file.read_exact(&mut header)?;
        let index_offset = Self::parse_header(&header)?;
        file.seek(SeekFrom::Start(index_offset))?;
        let mut len_buf = [0u8; 4];
        file.read_exact(&mut len_buf)?;
        let index_len = u32::from_le_bytes(len_buf) as usize;
        let mut index_comp = vec![0u8; index_len];
        file.read_exact(&mut index_comp)?;
        let index_json = zstd::stream::decode_all(&index_comp[..]).unwrap_or(index_comp);
        let index: DpakIndex = serde_json::from_slice(&index_json)?;
        let lookup = Self::build_lookup(&index);

        Ok(Self {
            source: DpakSource::File(path),
            index,
            lookup,
        })
    }

    /// Opens a `.dpak` archive directly from an in-memory buffer (e.g., Android APK `AAssetManager`).
    pub fn from_bytes(bytes: impl Into<Arc<[u8]>>) -> Result<Self, VfsError> {
        let data: Arc<[u8]> = bytes.into();
        if data.len() < 20 {
            return Err(VfsError::InvalidArchive(
                "DPAK buffer smaller than 20-byte header".to_string(),
            ));
        }
        let header: [u8; 20] = data[0..20].try_into().unwrap();
        let index_offset = Self::parse_header(&header)? as usize;
        if index_offset + 4 > data.len() {
            return Err(VfsError::InvalidArchive(
                "DPAK index offset out of bounds".to_string(),
            ));
        }
        let index_len =
            u32::from_le_bytes(data[index_offset..index_offset + 4].try_into().unwrap()) as usize;
        let idx_start = index_offset + 4;
        let idx_end = idx_start
            .checked_add(index_len)
            .ok_or_else(|| VfsError::InvalidArchive("DPAK index length overflow".to_string()))?;
        if idx_end > data.len() {
            return Err(VfsError::InvalidArchive(
                "DPAK index truncated".to_string(),
            ));
        }
        let index_slice = &data[idx_start..idx_end];
        let index_json =
            zstd::stream::decode_all(index_slice).unwrap_or_else(|_| index_slice.to_vec());
        let index: DpakIndex = serde_json::from_slice(&index_json)?;
        let lookup = Self::build_lookup(&index);

        Ok(Self {
            source: DpakSource::Memory(data),
            index,
            lookup,
        })
    }

    pub fn entry_scene(&self) -> &str {
        &self.index.entry_scene
    }

    pub fn index(&self) -> &DpakIndex {
        &self.index
    }
}

impl AssetProvider for DpakReader {
    fn read_bytes(&self, rel_path: &str) -> Result<Vec<u8>, VfsError> {
        let clean = normalize_rel_path(rel_path);
        let meta = self
            .lookup
            .get(&clean)
            .ok_or_else(|| VfsError::NotFound(clean.clone()))?;
        match &self.source {
            DpakSource::File(path) => {
                let mut file = File::open(path)?;
                file.seek(SeekFrom::Start(meta.offset))?;
                let mut buf = vec![0u8; meta.compressed_len as usize];
                file.read_exact(&mut buf)?;
                if meta.compressed {
                    zstd::bulk::decompress(&buf, meta.uncompressed_len as usize).map_err(|e| {
                        VfsError::InvalidArchive(format!("zstd decompress {clean}: {e}"))
                    })
                } else {
                    Ok(buf)
                }
            }
            DpakSource::Memory(data) => {
                let start = meta.offset as usize;
                let end = start
                    .checked_add(meta.compressed_len as usize)
                    .ok_or_else(|| {
                        VfsError::InvalidArchive(format!("DPAK entry overflow for {clean}"))
                    })?;
                if end > data.len() {
                    return Err(VfsError::InvalidArchive(format!(
                        "DPAK entry truncated for {clean}"
                    )));
                }
                let slice = &data[start..end];
                if meta.compressed {
                    zstd::bulk::decompress(slice, meta.uncompressed_len as usize).map_err(|e| {
                        VfsError::InvalidArchive(format!("zstd decompress {clean}: {e}"))
                    })
                } else {
                    Ok(slice.to_vec())
                }
            }
        }
    }

    fn exists(&self, rel_path: &str) -> bool {
        self.lookup.contains_key(&normalize_rel_path(rel_path))
    }

    fn list_files(&self) -> Vec<String> {
        self.index.entries.iter().map(|e| e.path.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpak_round_trip_with_zstd_compression() {
        let tmp = std::env::temp_dir().join("dojo_vfs_test.dpak");
        let mut writer = DpakWriter::new("scenes/Playground.dscene.json");
        let payload = "{\"hello\":\"world\"}".repeat(200).into_bytes();
        writer.add_bytes("scenes/Playground.dscene.json", payload.clone());
        writer.add_bytes("scripts/__bundle.js", b"console.log('ok');".to_vec());

        let idx = writer.write_to_file(&tmp).expect("write dpak");
        assert_eq!(idx.entries.len(), 2);
        assert!(idx.entries[0].compressed);
        assert!(idx.entries[0].compressed_len < idx.entries[0].uncompressed_len);

        let reader = DpakReader::open(&tmp).expect("open dpak");
        assert_eq!(reader.entry_scene(), "scenes/Playground.dscene.json");
        assert_eq!(
            reader.read_bytes("scenes/Playground.dscene.json").unwrap(),
            payload
        );
        assert_eq!(
            reader.read_string("scripts/__bundle.js").unwrap(),
            "console.log('ok');"
        );

        let raw_bytes = std::fs::read(&tmp).expect("read raw dpak");
        let mem_reader = DpakReader::from_bytes(raw_bytes).expect("open dpak from memory");
        assert_eq!(mem_reader.entry_scene(), "scenes/Playground.dscene.json");
        assert_eq!(
            mem_reader
                .read_bytes("scenes/Playground.dscene.json")
                .unwrap(),
            payload
        );
        assert_eq!(
            mem_reader.read_string("scripts/__bundle.js").unwrap(),
            "console.log('ok');"
        );
        let _ = std::fs::remove_file(&tmp);
    }
}
