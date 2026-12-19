//! Zero-temp-extraction Bevy [`AssetReader`] backed directly by a `.dpak` archive (`Arc<DpakReader>`).
//!
//! Serves `.glb`, textures, `.dmat.json`, `.dmesh.json`, `.wesl`, and other Bevy-loaded assets
//! straight from the Zstd-compressed `.dpak` (on disk for Desktop or from Android `AAssetManager`
//! in memory) without extracting files to temporary storage.

use bevy::asset::io::{AssetReader, AssetReaderError, PathStream, Reader, VecReader};
use dojo_vfs::{normalize_rel_path, AssetProvider, DpakReader};
use futures_lite::stream;
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::Arc,
};

pub struct DpakAssetReader {
    reader: Arc<DpakReader>,
    all_paths: Vec<String>,
}

impl DpakAssetReader {
    pub fn new(reader: Arc<DpakReader>) -> Self {
        let all_paths = reader.list_files();
        Self { reader, all_paths }
    }

    fn normalize_bevy_path(path: &Path) -> String {
        normalize_rel_path(&path.to_string_lossy())
    }
}

impl AssetReader for DpakAssetReader {
    async fn read<'a>(&'a self, path: &'a Path) -> Result<impl Reader + 'a, AssetReaderError> {
        let rel = Self::normalize_bevy_path(path);
        match self.reader.read_bytes(&rel) {
            Ok(bytes) => Ok(VecReader::new(bytes)),
            Err(dojo_vfs::VfsError::NotFound(_)) => {
                Err(AssetReaderError::NotFound(path.to_path_buf()))
            }
            Err(err) => Err(AssetReaderError::Io(Arc::new(std::io::Error::other(
                err.to_string(),
            )))),
        }
    }

    async fn read_meta<'a>(&'a self, path: &'a Path) -> Result<impl Reader + 'a, AssetReaderError> {
        let mut meta_os = path.as_os_str().to_os_string();
        meta_os.push(".meta");
        let meta_path = PathBuf::from(meta_os);
        let rel = Self::normalize_bevy_path(&meta_path);
        match self.reader.read_bytes(&rel) {
            Ok(bytes) => Ok(VecReader::new(bytes)),
            Err(_) => Err(AssetReaderError::NotFound(meta_path)),
        }
    }

    async fn read_directory<'a>(
        &'a self,
        path: &'a Path,
    ) -> Result<Box<PathStream>, AssetReaderError> {
        let prefix = Self::normalize_bevy_path(path);
        let prefix_slash = if prefix.is_empty() {
            String::new()
        } else {
            format!("{}/", prefix.trim_end_matches('/'))
        };

        let mut direct_children: BTreeSet<PathBuf> = BTreeSet::new();
        for p in &self.all_paths {
            let rest = if prefix_slash.is_empty() {
                p.as_str()
            } else if let Some(stripped) = p.strip_prefix(&prefix_slash) {
                stripped
            } else {
                continue;
            };
            if rest.is_empty() {
                continue;
            }
            let first = rest.split('/').next().unwrap_or(rest);
            if first.ends_with(".meta") {
                continue;
            }
            if prefix_slash.is_empty() {
                direct_children.insert(PathBuf::from(first));
            } else {
                direct_children.insert(PathBuf::from(format!("{prefix_slash}{first}")));
            }
        }

        if direct_children.is_empty() && !prefix_slash.is_empty() {
            return Err(AssetReaderError::NotFound(path.to_path_buf()));
        }

        let stream_box: Box<PathStream> = Box::new(stream::iter(direct_children.into_iter()));
        Ok(stream_box)
    }

    async fn is_directory<'a>(&'a self, path: &'a Path) -> Result<bool, AssetReaderError> {
        let norm = Self::normalize_bevy_path(path);
        if norm.is_empty() {
            return Ok(true);
        }
        if self.reader.exists(&norm) {
            return Ok(false);
        }
        let prefix = format!("{}/", norm.trim_end_matches('/'));
        let has_children = self.all_paths.iter().any(|p| p.starts_with(&prefix));
        if has_children {
            Ok(true)
        } else {
            Err(AssetReaderError::NotFound(path.to_path_buf()))
        }
    }
}
