//! Readonly Bevy Resource cache for `.ddata.json` (DataAsset) and `.dtable.json` (DataTable).
//!
//! Decoupled from TypeScript schema definitions: Rust systems can query raw JSON documents via
//! `get_raw_asset` / `get_raw_table` or lazily deserialize strongly-typed `Arc<T>` / `Arc<DataTable<T>>`
//! via `get_asset::<T>` / `get_table::<T>` (cached across PIE runs without re-parsing).

use bevy::prelude::*;
use dojo_schema::{DataAssetDoc, DataTable, DataTableDoc};
use serde::de::DeserializeOwned;
use std::{
    any::{Any, TypeId},
    collections::HashMap,
    sync::Arc,
};

#[derive(Resource, Default)]
pub struct DataAssetBank {
    raw_assets: HashMap<String, Arc<DataAssetDoc>>,
    raw_tables: HashMap<String, Arc<DataTableDoc>>,
    typed_cache: HashMap<(TypeId, String), Arc<dyn Any + Send + Sync>>,
}

fn normalize_rel(path: &str) -> String {
    let cleaned = path.replace('\\', "/");
    let trimmed = cleaned.trim_start_matches('/');
    trimmed
        .strip_prefix("assets/")
        .unwrap_or(trimmed)
        .to_string()
}

impl DataAssetBank {
    pub fn insert_asset_doc(&mut self, rel_path: impl Into<String>, doc: DataAssetDoc) {
        let key = normalize_rel(&rel_path.into());
        self.invalidate(&key);
        self.raw_assets.insert(key, Arc::new(doc));
    }

    pub fn insert_table_doc(&mut self, rel_path: impl Into<String>, doc: DataTableDoc) {
        let key = normalize_rel(&rel_path.into());
        self.invalidate(&key);
        self.raw_tables.insert(key, Arc::new(doc));
    }

    pub fn register_asset_json(&mut self, rel_path: &str, json: &str) -> Result<(), serde_json::Error> {
        let doc = DataAssetDoc::parse(json)?;
        self.insert_asset_doc(rel_path, doc);
        Ok(())
    }

    pub fn register_table_json(&mut self, rel_path: &str, json: &str) -> Result<(), serde_json::Error> {
        let doc = DataTableDoc::parse(json)?;
        self.insert_table_doc(rel_path, doc);
        Ok(())
    }

    pub fn invalidate(&mut self, rel_path: &str) {
        let key = normalize_rel(rel_path);
        self.raw_assets.remove(&key);
        self.raw_tables.remove(&key);
        self.typed_cache.retain(|(_, p), _| p != &key);
    }

    pub fn get_raw_asset(&self, rel_path: &str) -> Option<&Arc<DataAssetDoc>> {
        self.raw_assets.get(&normalize_rel(rel_path))
    }

    pub fn get_raw_table(&self, rel_path: &str) -> Option<&Arc<DataTableDoc>> {
        self.raw_tables.get(&normalize_rel(rel_path))
    }

    pub fn get_asset<T>(&mut self, rel_path: &str) -> Option<Arc<T>>
    where
        T: DeserializeOwned + Send + Sync + 'static,
    {
        let key = normalize_rel(rel_path);
        let cache_key = (TypeId::of::<T>(), key.clone());
        if let Some(existing) = self.typed_cache.get(&cache_key) {
            return existing.clone().downcast::<T>().ok();
        }
        let doc = self.raw_assets.get(&key)?;
        let typed = Arc::new(doc.as_typed::<T>().ok()?);
        self.typed_cache.insert(cache_key, typed.clone());
        Some(typed)
    }

    pub fn get_table<T>(&mut self, rel_path: &str) -> Option<Arc<DataTable<T>>>
    where
        T: DeserializeOwned + Send + Sync + 'static,
    {
        let key = normalize_rel(rel_path);
        let cache_key = (TypeId::of::<DataTable<T>>(), key.clone());
        if let Some(existing) = self.typed_cache.get(&cache_key) {
            return existing.clone().downcast::<DataTable<T>>().ok();
        }
        let doc = self.raw_tables.get(&key)?;
        let typed = Arc::new(doc.into_typed::<T>().ok()?);
        self.typed_cache.insert(cache_key, typed.clone());
        Some(typed)
    }

    /// Generates a lightweight JS initialization snippet evaluated inside QuickJS/V8
    /// before mounting gameplay scripts so `world.data` matches Browser PIE 1:1.
    pub fn to_script_init_js(&self) -> String {
        if self.raw_assets.is_empty() && self.raw_tables.is_empty() {
            return String::new();
        }
        let mut out = String::from(
            "globalThis.__DOJO_DATA_ASSETS__ = globalThis.__DOJO_DATA_ASSETS__ || Object.create(null);\n\
             globalThis.__DOJO_DATA_TABLES__ = globalThis.__DOJO_DATA_TABLES__ || Object.create(null);\n",
        );
        for (path, doc) in &self.raw_assets {
            if let (Ok(k), Ok(v)) = (serde_json::to_string(path), serde_json::to_string(&doc.data)) {
                out.push_str(&format!("globalThis.__DOJO_DATA_ASSETS__[{k}] = {v};\n"));
            }
        }
        for (path, doc) in &self.raw_tables {
            if let (Ok(k), Ok(v)) = (serde_json::to_string(path), serde_json::to_string(doc.as_ref())) {
                out.push_str(&format!("globalThis.__DOJO_DATA_TABLES__[{k}] = {v};\n"));
            }
        }
        out
    }
}
