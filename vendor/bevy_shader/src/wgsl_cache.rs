//! Persistent WESL -> WGSL compiled output cache (Dojo patch).
//!
//! Caches the pure WGSL output of `wesl::compile` keyed by canonical entry path,
//! source content hash, and sorted `shader_defs` / `constants`, along with every
//! transitive WESL dependency's content hash so stale entries invalidate safely
//! without running the WESL compiler.

use alloc::{
    collections::BTreeMap,
    format,
    string::{String, ToString},
    vec::Vec,
};
use bevy_platform::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
};
use serde::{Deserialize, Serialize};

/// Bump whenever WESL compiler options or cache serialization format changes.
pub const WGSL_CACHE_SCHEMA_VERSION: &str = "dojo-wgsl-v1";

/// A single transitive WESL dependency recorded alongside a cached WGSL output.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedWgslDep {
    /// Canonical encoded WESL module path (see [`encode_module_path`]).
    pub path: String,
    /// Deterministic 64-bit FNV-1a hex hash of the dependency shader source.
    pub hash: String,
}

/// A compiled WGSL cache entry ready for persistence (IndexedDB / disk).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedWgslEntry {
    /// Deterministic 128-bit hex key for this entry and shader-def combination.
    pub key: String,
    /// Composed WGSL source output from `wesl::compile`.
    pub wgsl: String,
    /// Transitive WESL module dependencies and their source hashes.
    pub deps: Vec<CachedWgslDep>,
}

/// Runtime counters for WGSL persistent cache effectiveness.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WgslCacheStats {
    /// Number of `ShaderCache` compilations served directly from persisted WGSL.
    pub hits: u32,
    /// Number of fresh `wesl::compile` invocations recorded into the cache.
    pub misses: u32,
    /// Number of cached entries invalidated due to dependency source hash mismatch.
    pub stale: u32,
    /// Number of entries seeded into memory during startup.
    pub seeded: u32,
    /// Total entries currently held in memory.
    pub stored: u32,
}

#[derive(Default)]
struct StoreState {
    entries: HashMap<String, CachedWgslEntry>,
    dirty_keys: Vec<String>,
    stats: WgslCacheStats,
}

fn global_store() -> &'static Mutex<StoreState> {
    static STORE: OnceLock<Mutex<StoreState>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(StoreState::default()))
}

const FNV_OFFSET_64_A: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME_64: u64 = 0x0000_0100_0000_01b3;
const FNV_OFFSET_64_B: u64 = 0x8422_2325_cbf2_9ce4;

struct DualHasher {
    a: u64,
    b: u64,
}

impl DualHasher {
    const fn new() -> Self {
        Self {
            a: FNV_OFFSET_64_A,
            b: FNV_OFFSET_64_B,
        }
    }

    fn write_bytes(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.a ^= u64::from(byte);
            self.a = self.a.wrapping_mul(FNV_PRIME_64);
            self.b = self.b.wrapping_mul(FNV_PRIME_64);
            self.b ^= u64::from(byte).wrapping_add(0x9e);
        }
    }

    fn write_str(&mut self, s: &str) {
        self.write_bytes(&(s.len() as u64).to_le_bytes());
        self.write_bytes(s.as_bytes());
    }

    fn finish_hex(self) -> String {
        format!("{:016x}{:016x}", self.a, self.b)
    }
}

/// Deterministic 64-bit FNV-1a hash for shader source content.
pub fn hash_source_hex(source: &str) -> String {
    let mut h = FNV_OFFSET_64_A;
    for &byte in source.as_bytes() {
        h ^= u64::from(byte);
        h = h.wrapping_mul(FNV_PRIME_64);
    }
    format!("{h:016x}")
}

/// Encodes a canonical WESL [`wesl::syntax::ModulePath`] into a stable string.
pub fn encode_module_path(path: &wesl::syntax::ModulePath) -> Option<String> {
    let prefix = match &path.origin {
        wesl::syntax::PathOrigin::Absolute => "abs:".to_string(),
        wesl::syntax::PathOrigin::Package(pkg) => format!("pkg:{pkg}:"),
        wesl::syntax::PathOrigin::Relative(_) => return None,
    };
    let mut out = prefix;
    for (i, component) in path.components.iter().enumerate() {
        if i > 0 {
            out.push('\x1f');
        }
        out.push_str(component);
    }
    Some(out)
}

/// Decodes a canonical WESL module path string previously produced by [`encode_module_path`].
pub fn decode_module_path(encoded: &str) -> Option<wesl::syntax::ModulePath> {
    if let Some(rest) = encoded.strip_prefix("abs:") {
        let components = if rest.is_empty() {
            Vec::new()
        } else {
            rest.split('\x1f').map(ToString::to_string).collect()
        };
        return Some(wesl::syntax::ModulePath {
            origin: wesl::syntax::PathOrigin::Absolute,
            components,
        });
    }
    if let Some(rest) = encoded.strip_prefix("pkg:") {
        let (pkg, tail) = rest.split_once(':')?;
        if pkg.is_empty() {
            return None;
        }
        let components = if tail.is_empty() {
            Vec::new()
        } else {
            tail.split('\x1f').map(ToString::to_string).collect()
        };
        return Some(wesl::syntax::ModulePath {
            origin: wesl::syntax::PathOrigin::Package(pkg.to_string()),
            components,
        });
    }
    None
}

/// Computes a deterministic cache key from the canonical entry module, its source hash,
/// and sorted feature flags + constants.
pub fn compute_cache_key(
    entry_module_encoded: &str,
    entry_source_hash: &str,
    flags: &BTreeMap<String, bool>,
    constants: &BTreeMap<&str, String>,
) -> String {
    let mut hasher = DualHasher::new();
    hasher.write_str(WGSL_CACHE_SCHEMA_VERSION);
    hasher.write_str(entry_module_encoded);
    hasher.write_str(entry_source_hash);
    hasher.write_bytes(&(flags.len() as u64).to_le_bytes());
    for (k, &v) in flags {
        hasher.write_str(k);
        hasher.write_bytes(&[u8::from(v)]);
    }
    hasher.write_bytes(&(constants.len() as u64).to_le_bytes());
    for (k, v) in constants {
        hasher.write_str(k);
        hasher.write_str(v);
    }
    hasher.finish_hex()
}

/// Preloads persisted WGSL cache entries into the in-memory store before pipeline compilation.
pub fn seed_entries(entries: Vec<CachedWgslEntry>) -> usize {
    let mut state = global_store().lock().unwrap_or_else(|e| e.into_inner());
    let mut inserted = 0usize;
    for entry in entries {
        if entry.key.is_empty() || entry.wgsl.is_empty() {
            continue;
        }
        state.entries.insert(entry.key.clone(), entry);
        inserted += 1;
    }
    state.stats.seeded = state.stats.seeded.saturating_add(inserted as u32);
    state.stats.stored = state.entries.len() as u32;
    inserted
}

/// Looks up a cached WGSL entry by key.
pub(crate) fn get_entry(key: &str) -> Option<CachedWgslEntry> {
    let state = global_store().lock().unwrap_or_else(|e| e.into_inner());
    state.entries.get(key).cloned()
}

/// Records a persistent cache hit.
pub(crate) fn record_hit() {
    let mut state = global_store().lock().unwrap_or_else(|e| e.into_inner());
    state.stats.hits = state.stats.hits.saturating_add(1);
}

/// Records a stale dependency invalidation.
pub(crate) fn record_stale() {
    let mut state = global_store().lock().unwrap_or_else(|e| e.into_inner());
    state.stats.stale = state.stats.stale.saturating_add(1);
}

/// Stores a newly compiled WGSL entry and marks it dirty for asynchronous persistence.
pub(crate) fn put_compiled(entry: CachedWgslEntry) {
    let mut state = global_store().lock().unwrap_or_else(|e| e.into_inner());
    state.stats.misses = state.stats.misses.saturating_add(1);
    let key = entry.key.clone();
    state.entries.insert(key.clone(), entry);
    state.dirty_keys.push(key);
    state.stats.stored = state.entries.len() as u32;
}

/// Drains newly compiled entries since the last drain so the host can persist them.
pub fn drain_new_entries() -> Vec<CachedWgslEntry> {
    let mut state = global_store().lock().unwrap_or_else(|e| e.into_inner());
    if state.dirty_keys.is_empty() {
        return Vec::new();
    }
    let dirty = core::mem::take(&mut state.dirty_keys);
    let mut seen = bevy_platform::collections::HashSet::with_capacity(dirty.len());
    let mut out = Vec::with_capacity(dirty.len());
    for key in dirty {
        if seen.insert(key.clone())
            && let Some(entry) = state.entries.get(&key)
        {
            out.push(entry.clone());
        }
    }
    out
}

/// Returns current WGSL persistent cache statistics.
pub fn stats() -> WgslCacheStats {
    let state = global_store().lock().unwrap_or_else(|e| e.into_inner());
    state.stats
}

/// Clears in-memory cache state (for tests).
pub fn clear() {
    let mut state = global_store().lock().unwrap_or_else(|e| e.into_inner());
    state.entries.clear();
    state.dirty_keys.clear();
    state.stats = WgslCacheStats::default();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_path_round_trips() {
        let pkg = wesl::syntax::ModulePath {
            origin: wesl::syntax::PathOrigin::Package("bevy_pbr".into()),
            components: vec!["pbr_fragment".into(), "sub".into()],
        };
        let encoded = encode_module_path(&pkg).unwrap();
        assert_eq!(decode_module_path(&encoded), Some(pkg));

        let abs = wesl::syntax::ModulePath {
            origin: wesl::syntax::PathOrigin::Absolute,
            components: vec!["shaders".into(), "lfp_style.wesl".into()],
        };
        let encoded = encode_module_path(&abs).unwrap();
        assert_eq!(decode_module_path(&encoded), Some(abs));
    }

    #[test]
    fn cache_key_is_order_independent_and_deterministic() {
        let mut flags_a = BTreeMap::new();
        flags_a.insert("B".into(), true);
        flags_a.insert("A".into(), false);
        let mut flags_b = BTreeMap::new();
        flags_b.insert("A".into(), false);
        flags_b.insert("B".into(), true);
        let mut consts = BTreeMap::new();
        consts.insert("MAX_LIGHTS", "8".into());
        let h = hash_source_hex("fn main() {}");
        let k1 = compute_cache_key("pkg:test:main", &h, &flags_a, &consts);
        let k2 = compute_cache_key("pkg:test:main", &h, &flags_b, &consts);
        assert_eq!(k1, k2);
        assert_eq!(k1.len(), 32);
    }
}
