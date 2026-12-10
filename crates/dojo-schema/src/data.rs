//! Decoupled DataAsset (`.ddata.json`) and DataTable (`.dtable.json`) loaders.
//!
//! Because Schemas are defined in TypeScript (`defineDataSchema`) and saved to disk
//! as standard JSON documents, Rust callers never need a WASM recompile when adding
//! new tables or fields. Rust code can read fields either dynamically (`DataValueRef`)
//! or strongly typed (`as_typed::<T>()` / `DataTable<T>` via `serde::Deserialize`).

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

/// Lightweight non-owning view over any JSON data object / row.
#[derive(Debug, Clone, Copy)]
pub struct DataValueRef<'a>(pub &'a Value);

impl<'a> DataValueRef<'a> {
    pub fn raw(self) -> &'a Value {
        self.0
    }

    pub fn get(self, key: &str) -> Option<DataValueRef<'a>> {
        self.0.get(key).map(DataValueRef)
    }

    pub fn get_str(self, key: &str) -> Option<&'a str> {
        self.0.get(key)?.as_str()
    }

    pub fn get_f32(self, key: &str) -> Option<f32> {
        self.0.get(key)?.as_f64().map(|v| v as f32)
    }

    pub fn get_f64(self, key: &str) -> Option<f64> {
        self.0.get(key)?.as_f64()
    }

    pub fn get_i64(self, key: &str) -> Option<i64> {
        self.0.get(key)?.as_i64()
    }

    pub fn get_bool(self, key: &str) -> Option<bool> {
        self.0.get(key)?.as_bool()
    }

    pub fn get_vec3(self, key: &str) -> Option<[f32; 3]> {
        let arr = self.0.get(key)?.as_array()?;
        if arr.len() < 3 {
            return None;
        }
        Some([
            arr[0].as_f64()? as f32,
            arr[1].as_f64()? as f32,
            arr[2].as_f64()? as f32,
        ])
    }

    pub fn get_array(self, key: &str) -> Option<&'a Vec<Value>> {
        self.0.get(key)?.as_array()
    }

    pub fn as_typed<T: DeserializeOwned>(self) -> Result<T, serde_json::Error> {
        serde_json::from_value(self.0.clone())
    }
}

/// Generic DataAsset document (`*.ddata.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataAssetDoc {
    #[serde(default = "default_data_asset_format")]
    pub format: String,
    #[serde(default = "default_data_version")]
    pub version: u32,
    #[serde(default)]
    pub schema_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_path: Option<String>,
    #[serde(default)]
    pub data: Value,
}

fn default_data_asset_format() -> String {
    "dojo-data-asset".to_string()
}

fn default_data_table_format() -> String {
    "dojo-data-table".to_string()
}

fn default_data_version() -> u32 {
    1
}

impl DataAssetDoc {
    pub fn parse(json: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(json)
    }

    pub fn view(&self) -> DataValueRef<'_> {
        DataValueRef(&self.data)
    }

    pub fn get(&self, key: &str) -> Option<DataValueRef<'_>> {
        self.view().get(key)
    }

    pub fn get_str(&self, key: &str) -> Option<&str> {
        self.view().get_str(key)
    }

    pub fn get_f32(&self, key: &str) -> Option<f32> {
        self.view().get_f32(key)
    }

    pub fn get_i64(&self, key: &str) -> Option<i64> {
        self.view().get_i64(key)
    }

    pub fn get_bool(&self, key: &str) -> Option<bool> {
        self.view().get_bool(key)
    }

    pub fn get_vec3(&self, key: &str) -> Option<[f32; 3]> {
        self.view().get_vec3(key)
    }

    pub fn as_typed<T: DeserializeOwned>(&self) -> Result<T, serde_json::Error> {
        serde_json::from_value(self.data.clone())
    }
}

/// Generic DataTable document (`*.dtable.json`) with `O(1)` RowKey lookup.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataTableDoc {
    #[serde(default = "default_data_table_format")]
    pub format: String,
    #[serde(default = "default_data_version")]
    pub version: u32,
    #[serde(default)]
    pub row_schema_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_schema_path: Option<String>,
    #[serde(default)]
    pub row_order: Vec<String>,
    #[serde(default)]
    pub rows: HashMap<String, Value>,
}

impl DataTableDoc {
    pub fn parse(json: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(json)
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    pub fn contains_key(&self, row_key: &str) -> bool {
        self.rows.contains_key(row_key)
    }

    pub fn row(&self, row_key: &str) -> Option<DataValueRef<'_>> {
        self.rows.get(row_key).map(DataValueRef)
    }

    pub fn get_raw(&self, row_key: &str) -> Option<&Value> {
        self.rows.get(row_key)
    }

    pub fn get_as<T: DeserializeOwned>(&self, row_key: &str) -> Option<Result<T, serde_json::Error>> {
        self.rows
            .get(row_key)
            .map(|v| serde_json::from_value::<T>(v.clone()))
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, DataValueRef<'_>)> {
        self.row_order
            .iter()
            .filter_map(|k| self.rows.get(k).map(|v| (k.as_str(), DataValueRef(v))))
    }

    pub fn into_typed<T: DeserializeOwned>(&self) -> Result<DataTable<T>, serde_json::Error> {
        DataTable::from_doc(self)
    }
}

/// Typed `DataTable<T>` for Rust subsystems wanting zero-overhead `O(1)` strongly-typed row access.
#[derive(Debug, Clone)]
pub struct DataTable<T> {
    pub row_schema_id: String,
    pub row_order: Vec<String>,
    pub rows: HashMap<String, T>,
}

impl<T: DeserializeOwned> DataTable<T> {
    pub fn parse(json: &str) -> Result<Self, serde_json::Error> {
        let doc = DataTableDoc::parse(json)?;
        Self::from_doc(&doc)
    }

    pub fn from_doc(doc: &DataTableDoc) -> Result<Self, serde_json::Error> {
        let mut rows = HashMap::with_capacity(doc.rows.len());
        let mut row_order = Vec::with_capacity(doc.row_order.len());
        for key in &doc.row_order {
            if let Some(val) = doc.rows.get(key) {
                rows.insert(key.clone(), serde_json::from_value::<T>(val.clone())?);
                row_order.push(key.clone());
            }
        }
        for (key, val) in &doc.rows {
            if !rows.contains_key(key) {
                rows.insert(key.clone(), serde_json::from_value::<T>(val.clone())?);
                row_order.push(key.clone());
            }
        }
        Ok(Self {
            row_schema_id: doc.row_schema_id.clone(),
            row_order,
            rows,
        })
    }
}

impl<T> DataTable<T> {
    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    pub fn contains_key(&self, row_key: &str) -> bool {
        self.rows.contains_key(row_key)
    }

    pub fn get(&self, row_key: &str) -> Option<&T> {
        self.rows.get(row_key)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &T)> {
        self.row_order
            .iter()
            .filter_map(|k| self.rows.get(k).map(|v| (k.as_str(), v)))
    }
}

/// Scans any JSON value inside a DataAsset or DataTable for potential Dojo asset path strings
/// so `dojo-cli pack` includes referenced models, VFX, animations, or nested data assets in `.dpak`.
pub fn collect_asset_paths_in_json(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::String(s) => {
            let trimmed = s.trim();
            if !trimmed.is_empty()
                && !trimmed.contains('\\')
                && !trimmed.contains(':')
                && is_known_asset_suffix(trimmed)
            {
                out.push(trimmed.trim_start_matches('/').to_string());
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_asset_paths_in_json(item, out);
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_asset_paths_in_json(v, out);
            }
        }
        _ => {}
    }
}

fn is_known_asset_suffix(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".glb",
        ".gltf",
        ".danim",
        ".dscene.json",
        ".dprefab.json",
        ".dschema.json",
        ".dmm.json",
        ".dnorm.json",
        ".dchooser.json",
        ".dabp.json",
        ".dvfx.json",
        ".dcloth.json",
        ".dphysics.json",
        ".ddata.json",
        ".dtable.json",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct TestWeapon {
        display_name: String,
        damage: f32,
        critical_chance: f32,
    }

    #[test]
    fn parses_data_asset_dynamic_and_typed() {
        let json = r#"{
            "format": "dojo-data-asset",
            "version": 1,
            "schemaId": "WeaponConfig",
            "data": {
                "displayName": "Katana",
                "damage": 45.5,
                "criticalChance": 0.25,
                "offset": [0.1, 0.2, 0.3]
            }
        }"#;
        let doc = DataAssetDoc::parse(json).unwrap();
        assert_eq!(doc.schema_id, "WeaponConfig");
        assert_eq!(doc.get_str("displayName"), Some("Katana"));
        assert_eq!(doc.get_f32("damage"), Some(45.5));
        assert_eq!(doc.get_vec3("offset"), Some([0.1, 0.2, 0.3]));

        let typed: TestWeapon = doc.as_typed().unwrap();
        assert_eq!(
            typed,
            TestWeapon {
                display_name: "Katana".to_string(),
                damage: 45.5,
                critical_chance: 0.25,
            }
        );
    }

    #[test]
    fn parses_data_table_ordered_and_typed() {
        let json = r#"{
            "format": "dojo-data-table",
            "version": 1,
            "rowSchemaId": "WeaponConfig",
            "rowOrder": ["katana", "wooden_stick"],
            "rows": {
                "wooden_stick": { "displayName": "Stick", "damage": 5.0, "criticalChance": 0.05 },
                "katana": { "displayName": "Katana", "damage": 45.5, "criticalChance": 0.25 }
            }
        }"#;
        let doc = DataTableDoc::parse(json).unwrap();
        assert_eq!(doc.len(), 2);
        assert_eq!(
            doc.row("katana").and_then(|r| r.get_f32("damage")),
            Some(45.5)
        );
        let ordered_keys: Vec<&str> = doc.iter().map(|(k, _)| k).collect();
        assert_eq!(ordered_keys, vec!["katana", "wooden_stick"]);

        let table: DataTable<TestWeapon> = doc.into_typed().unwrap();
        assert_eq!(table.get("wooden_stick").unwrap().damage, 5.0);
    }
}
