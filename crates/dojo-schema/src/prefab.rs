use crate::scene::{
    ComponentDoc, EntityDoc, EntityMobility, EntityOverridePatch, EntityTransformDoc,
    EntityTransformPatch, SceneDocument,
};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IssueSeverity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SceneValidationIssue {
    pub severity: IssueSeverity,
    pub code: String,
    pub message: String,
    pub entity_id: Option<String>,
    pub path: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ResolvedEntityDoc {
    pub entity: EntityDoc,
    pub source_prefab_path: Option<String>,
    pub prefab_instance_root_id: Option<String>,
    pub source_prefab_entity_id: Option<String>,
    pub is_prefab_child: bool,
    pub overridden_fields: HashSet<String>,
}

#[derive(Debug, Clone)]
pub struct PrefabResolveResult {
    pub entities: Vec<ResolvedEntityDoc>,
    pub issues: Vec<SceneValidationIssue>,
}

fn apply_transform_patch(
    base: &EntityTransformDoc,
    patch: Option<&EntityTransformPatch>,
    overridden: &mut HashSet<String>,
) -> EntityTransformDoc {
    let mut out = base.clone();
    if let Some(p) = patch {
        if let Some(pos) = p.position {
            out.position = pos;
            overridden.insert("transform.position".to_string());
        }
        if let Some(rot) = p.rotation {
            out.rotation = rot;
            overridden.insert("transform.rotation".to_string());
        }
        if let Some(scale) = p.scale {
            out.scale = scale;
            overridden.insert("transform.scale".to_string());
        }
    }
    out
}

fn merge_components_with_overrides(
    base_components: &[ComponentDoc],
    extra_components: &[ComponentDoc],
    component_overrides: Option<&BTreeMap<String, BTreeMap<String, serde_json::Value>>>,
    overridden: &mut HashSet<String>,
) -> Vec<ComponentDoc> {
    let mut result = base_components.to_vec();
    let mut targets = HashMap::new();
    for (index, component) in result.iter().enumerate() {
        targets.entry(component.prefab_key()).or_insert(index);
    }

    for extra in extra_components {
        let key = extra.prefab_key();
        if let Some(&index) = targets.get(&key) {
            let target = &mut result[index];
            target.enabled = extra.enabled;
            for (pk, pv) in &extra.props {
                target.props.insert(pk.clone(), pv.clone());
                overridden.insert(format!("comp.{key}.{pk}"));
            }
        } else {
            targets.insert(key.clone(), result.len());
            result.push(extra.clone());
            overridden.insert(format!("comp.{key}"));
        }
    }

    if let Some(ov_map) = component_overrides {
        for (index, component) in result.iter().enumerate() {
            targets.entry(component.override_key()).or_insert(index);
        }
        for (index, component) in result.iter().enumerate() {
            targets.entry(component.kind.clone()).or_insert(index);
        }
        for exact in [false, true] {
            for (comp_key, prop_patch) in ov_map {
                if let Some(&index) = targets.get(comp_key) {
                    let target = &mut result[index];
                    let address = target.prefab_key();
                    if (comp_key == &address) != exact {
                        continue;
                    }
                    for (pk, pv) in prop_patch {
                        if pk == "__enabled" {
                            target.enabled = pv.as_bool().unwrap_or(true);
                        } else {
                            target.props.insert(pk.clone(), pv.clone());
                        }
                        overridden.insert(format!("comp.{address}.{pk}"));
                    }
                }
            }
        }
    }

    result
}

fn apply_override_patch(resolved: &mut ResolvedEntityDoc, patch: &EntityOverridePatch) {
    if let Some(ref name) = patch.name {
        resolved.entity.name = name.clone();
        resolved.overridden_fields.insert("name".to_string());
    }
    if let Some(enabled) = patch.enabled {
        resolved.entity.enabled = enabled;
        resolved.overridden_fields.insert("enabled".to_string());
    }
    if let Some(mobility) = patch.mobility {
        resolved.entity.mobility = Some(mobility);
        resolved.overridden_fields.insert("mobility".to_string());
    }
    if let Some(ref tags) = patch.tags {
        resolved.entity.tags = tags.clone();
        resolved.overridden_fields.insert("tags".to_string());
    }
    if let Some(ref t_patch) = patch.transform {
        resolved.entity.transform = apply_transform_patch(
            &resolved.entity.transform,
            Some(t_patch),
            &mut resolved.overridden_fields,
        );
    }
    if let Some(ref comp_ov) = patch.components {
        resolved.entity.components = merge_components_with_overrides(
            &resolved.entity.components,
            &[],
            Some(comp_ov),
            &mut resolved.overridden_fields,
        );
    }
}

fn remap_entity_refs(
    components: Vec<ComponentDoc>,
    id_map: &HashMap<String, String>,
) -> Vec<ComponentDoc> {
    components
        .into_iter()
        .map(|mut c| {
            for val in c.props.values_mut() {
                if let Some(s) = val.as_str() {
                    if let Some(mapped) = id_map.get(s) {
                        *val = serde_json::Value::String(mapped.clone());
                    }
                }
            }
            c
        })
        .collect()
}

/// Recursively expands all `prefab` references in a `SceneDocument`, applying sparse overrides
/// and remapping internal child entity IDs identically to `src/engine/scene/PrefabResolver.ts`.
pub fn resolve_scene_prefabs<'a, F>(
    doc: &SceneDocument,
    lookup_prefab: &F,
) -> PrefabResolveResult
where
    F: Fn(&str) -> Option<SceneDocument>,
{
    resolve_scene_prefabs_inner(doc, lookup_prefab, &[])
}

fn resolve_scene_prefabs_inner<F>(
    doc: &SceneDocument,
    lookup_prefab: &F,
    stack: &[String],
) -> PrefabResolveResult
where
    F: Fn(&str) -> Option<SceneDocument>,
{
    let mut resolved = Vec::new();
    let mut issues = Vec::new();

    for entity in &doc.entities {
        let Some(ref prefab_path) = entity.prefab else {
            resolved.push(ResolvedEntityDoc {
                entity: entity.clone(),
                source_prefab_path: None,
                prefab_instance_root_id: None,
                source_prefab_entity_id: None,
                is_prefab_child: false,
                overridden_fields: HashSet::new(),
            });
            continue;
        };

        if stack.iter().any(|p| p == prefab_path) {
            issues.push(SceneValidationIssue {
                severity: IssueSeverity::Error,
                code: "PREFAB_CYCLE".to_string(),
                message: format!(
                    "Circular prefab reference detected: {} -> {}",
                    stack.join(" -> "),
                    prefab_path
                ),
                entity_id: Some(entity.id.clone()),
                path: Some(prefab_path.clone()),
            });
            resolved.push(ResolvedEntityDoc {
                entity: entity.clone(),
                source_prefab_path: None,
                prefab_instance_root_id: None,
                source_prefab_entity_id: None,
                is_prefab_child: false,
                overridden_fields: HashSet::new(),
            });
            continue;
        }

        let Some(prefab_doc) = lookup_prefab(prefab_path) else {
            issues.push(SceneValidationIssue {
                severity: IssueSeverity::Error,
                code: "MISSING_PREFAB".to_string(),
                message: format!(
                    "Prefab \"{}\" referenced by entity \"{}\" was not found",
                    prefab_path, entity.id
                ),
                entity_id: Some(entity.id.clone()),
                path: Some(prefab_path.clone()),
            });
            resolved.push(ResolvedEntityDoc {
                entity: entity.clone(),
                source_prefab_path: None,
                prefab_instance_root_id: None,
                source_prefab_entity_id: None,
                is_prefab_child: false,
                overridden_fields: HashSet::new(),
            });
            continue;
        };

        let mut next_stack = stack.to_vec();
        next_stack.push(prefab_path.clone());
        let nested = resolve_scene_prefabs_inner(&prefab_doc, lookup_prefab, &next_stack);
        issues.extend(nested.issues);

        if nested.entities.is_empty() {
            resolved.push(ResolvedEntityDoc {
                entity: entity.clone(),
                source_prefab_path: Some(prefab_path.clone()),
                prefab_instance_root_id: Some(entity.id.clone()),
                source_prefab_entity_id: None,
                is_prefab_child: false,
                overridden_fields: HashSet::new(),
            });
            continue;
        }

        let prefab_root_idx = nested
            .entities
            .iter()
            .position(|e| e.entity.parent_id.is_none())
            .unwrap_or(0);
        let prefab_root = &nested.entities[prefab_root_idx];

        let mut id_map = HashMap::new();
        id_map.insert(prefab_root.entity.id.clone(), entity.id.clone());
        for (idx, child) in nested.entities.iter().enumerate() {
            if idx == prefab_root_idx {
                continue;
            }
            id_map.insert(
                child.entity.id.clone(),
                format!("{}/{}", entity.id, child.entity.id),
            );
        }

        let mut root_overridden = HashSet::new();
        let self_comp_overrides = entity
            .overrides
            .as_ref()
            .and_then(|o| o.self_override())
            .and_then(|s| s.components.as_ref());

        // Only inherited props use IDs relative to the referenced prefab.
        let source_components = remap_entity_refs(prefab_root.entity.components.clone(), &id_map);
        let merged_components = merge_components_with_overrides(
            &source_components,
            &entity.components,
            self_comp_overrides,
            &mut root_overridden,
        );

        let root_tags = if !entity.tags.is_empty() {
            entity.tags.clone()
        } else {
            prefab_root.entity.tags.clone()
        };

        let mut root_resolved = ResolvedEntityDoc {
            entity: EntityDoc {
                id: entity.id.clone(),
                name: if entity.name.is_empty() {
                    prefab_root.entity.name.clone()
                } else {
                    entity.name.clone()
                },
                parent_id: entity.parent_id.clone(),
                enabled: entity.enabled && prefab_root.entity.enabled,
                mobility: entity.mobility.or(prefab_root.entity.mobility),
                tags: root_tags,
                transform: entity.transform.clone(),
                prefab: Some(prefab_path.clone()),
                overrides: entity.overrides.clone(),
                components: merged_components,
            },
            source_prefab_path: Some(prefab_path.clone()),
            prefab_instance_root_id: Some(entity.id.clone()),
            source_prefab_entity_id: Some(prefab_root.entity.id.clone()),
            is_prefab_child: false,
            overridden_fields: root_overridden,
        };

        if let Some(self_patch) = entity.overrides.as_ref().and_then(|o| o.self_override()) {
            let mut non_comp = self_patch.clone();
            non_comp.components = None;
            apply_override_patch(&mut root_resolved, &non_comp);
        }
        resolved.push(root_resolved);

        for (idx, child) in nested.entities.iter().enumerate() {
            if idx == prefab_root_idx {
                continue;
            }
            let scoped_id = id_map
                .get(&child.entity.id)
                .cloned()
                .unwrap_or_else(|| format!("{}/{}", entity.id, child.entity.id));
            let scoped_parent = match &child.entity.parent_id {
                Some(pid) => id_map
                    .get(pid)
                    .cloned()
                    .unwrap_or_else(|| entity.id.clone()),
                None => entity.id.clone(),
            };

            let mut child_ent = child.entity.clone();
            child_ent.id = scoped_id;
            child_ent.parent_id = Some(scoped_parent);
            child_ent.components = remap_entity_refs(child_ent.components, &id_map);

            let mut child_resolved = ResolvedEntityDoc {
                entity: child_ent,
                source_prefab_path: Some(prefab_path.clone()),
                prefab_instance_root_id: Some(entity.id.clone()),
                source_prefab_entity_id: Some(child.entity.id.clone()),
                is_prefab_child: true,
                overridden_fields: HashSet::new(),
            };

            if let Some(child_patch) = entity
                .overrides
                .as_ref()
                .and_then(|o| o.children.as_ref())
                .and_then(|m| m.get(&child.entity.id))
            {
                apply_override_patch(&mut child_resolved, child_patch);
            }
            resolved.push(child_resolved);
        }
    }

    PrefabResolveResult {
        entities: resolved,
        issues,
    }
}

/// Resolves effective mobility across parent-child hierarchies:
/// any descendant of a `Movable` ancestor is promoted to `EntityMobility::Movable`.
pub fn resolve_entity_mobilities(resolved: &[ResolvedEntityDoc]) -> HashMap<String, EntityMobility> {
    let mut by_id: HashMap<&str, &ResolvedEntityDoc> = HashMap::with_capacity(resolved.len());
    for r in resolved {
        by_id.insert(r.entity.id.as_str(), r);
    }

    let mut cache: HashMap<String, EntityMobility> = HashMap::with_capacity(resolved.len());
    fn eval_entity(
        id: &str,
        by_id: &HashMap<&str, &ResolvedEntityDoc>,
        cache: &mut HashMap<String, EntityMobility>,
        depth: usize,
    ) -> EntityMobility {
        if let Some(&cached) = cache.get(id) {
            return cached;
        }
        let Some(doc) = by_id.get(id) else {
            return EntityMobility::Static;
        };
        let mut mob = doc.entity.inferred_base_mobility();
        if mob != EntityMobility::Movable && depth < 32 {
            if let Some(ref pid) = doc.entity.parent_id {
                if eval_entity(pid, by_id, cache, depth + 1) == EntityMobility::Movable {
                    mob = EntityMobility::Movable;
                }
            }
        }
        cache.insert(id.to_string(), mob);
        mob
    }

    for r in resolved {
        eval_entity(&r.entity.id, &by_id, &mut cache, 0);
    }
    cache
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn resolves_sparse_instance_props_and_legacy_script_aliases() {
        use serde_json::json;

        let script = "scripts/Door.ts";
        let source: SceneDocument = serde_json::from_value(json!({
            "version": 1, "kind": "prefab", "name": "Gate",
            "entities": [
                { "id": "gate", "name": "Gate", "components": [
                    { "type": "script", "id": "gate_script", "script": script, "props": { "target": "door" } }
                ] },
                { "id": "door", "name": "Door", "parentId": "gate", "components": [
                    { "type": "script", "id": "first", "script": script, "props": { "height": 2 } },
                    { "type": "script", "id": "second", "script": script, "props": { "height": 3 } }
                ] }
            ]
        }))
        .unwrap();
        let scene: SceneDocument = serde_json::from_value(json!({
            "version": 1, "kind": "scene", "name": "Scene",
            "entities": [
                { "id": "gate_a", "name": "Gate A", "prefab": "gate.dprefab.json", "overrides": {
                    "self": { "components": { "script:gate_script": { "target": "door" } } },
                    "children": { "door": { "components": {
                        "scripts/Door.ts": { "height": 8 },
                        "script:first": { "height": 9 },
                        "script:second": { "height": 5 }
                    } } }
                } },
                { "id": "gate_b", "name": "Gate B", "prefab": "gate.dprefab.json" },
                { "id": "door", "name": "External Scene Door" }
            ]
        }))
        .unwrap();
        let result = resolve_scene_prefabs(&scene, &|path| {
            (path == "gate.dprefab.json").then(|| source.clone())
        });
        assert!(result.issues.is_empty());
        let components = |id: &str| {
            &result
                .entities
                .iter()
                .find(|e| e.entity.id == id)
                .unwrap()
                .entity
                .components
        };
        assert_eq!(components("gate_a")[0].prop_str("target"), Some("door"));
        assert_eq!(components("gate_b")[0].prop_str("target"), Some("gate_b/door"));
        assert_eq!(components("gate_a/door")[0].prop_f32("height", 0.0), 9.0);
        assert_eq!(components("gate_a/door")[1].prop_f32("height", 0.0), 5.0);
        assert_eq!(components("gate_b/door")[0].prop_f32("height", 0.0), 2.0);
        assert_eq!(components("gate_b/door")[1].prop_f32("height", 0.0), 3.0);
    }

    #[test]
    fn resolves_playground_scene_and_prefabs() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let assets_dir = manifest_dir.join("../../assets");
        let playground_path = assets_dir.join("scenes/Playground.dscene.json");
        let raw = std::fs::read_to_string(&playground_path)
            .expect("Playground.dscene.json should be readable");
        let doc: SceneDocument =
            serde_json::from_str(&raw).expect("Playground.dscene.json should parse cleanly");

        let result = resolve_scene_prefabs(&doc, &|rel| {
            let p = assets_dir.join(rel);
            let s = std::fs::read_to_string(p).ok()?;
            serde_json::from_str(&s).ok()
        });

        assert!(
            result.issues.is_empty(),
            "Expected zero prefab resolution issues, got {:?}",
            result.issues
        );
        let ids: HashSet<&str> = result
            .entities
            .iter()
            .map(|e| e.entity.id.as_str())
            .collect();
        assert!(ids.contains("demo_sliding_gate/door_panel"));
        assert!(ids.contains("demo_sliding_gate/trigger_zone"));
        assert!(ids.contains("player_spawn"));
        assert!(ids.contains("gym_floor"));

        // Verify internal prefab entity reference remapping (`triggerEntity: "trigger_zone"` -> `"demo_sliding_gate/trigger_zone"`)
        let door = result
            .entities
            .iter()
            .find(|e| e.entity.id == "demo_sliding_gate/door_panel")
            .expect("door_panel exists");
        let script_comp = door
            .entity
            .components
            .iter()
            .find(|c| c.kind == "script")
            .expect("door_panel has script");
        assert_eq!(
            script_comp.prop_str("triggerEntity"),
            Some("demo_sliding_gate/trigger_zone")
        );
    }

    #[test]
    fn resolves_entity_mobilities_with_inference_hierarchy_and_prefab_overrides() {
        use serde_json::json;

        let door_prefab: SceneDocument = serde_json::from_value(json!({
            "version": 1,
            "kind": "prefab",
            "name": "MobPrefab",
            "entities": [
                {
                    "id": "root",
                    "name": "Root",
                    "mobility": "static",
                    "components": []
                },
                {
                    "id": "moving_part",
                    "name": "MovingPart",
                    "parentId": "root",
                    "mobility": "movable",
                    "components": []
                },
                {
                    "id": "child_of_moving",
                    "name": "ChildOfMoving",
                    "parentId": "moving_part",
                    "mobility": "static",
                    "components": []
                }
            ]
        }))
        .unwrap();

        let scene: SceneDocument = serde_json::from_value(json!({
            "version": 1,
            "kind": "scene",
            "name": "MobilityTest",
            "entities": [
                { "id": "default_static", "name": "DefaultStatic" },
                {
                    "id": "inferred_dyn",
                    "name": "InferredDyn",
                    "components": [{ "type": "rigidBody", "enabled": true, "props": { "bodyType": "dynamic" } }]
                },
                {
                    "id": "inferred_kin",
                    "name": "InferredKin",
                    "components": [{ "type": "rigidBody", "enabled": true, "props": { "bodyType": "kinematic" } }]
                },
                {
                    "id": "cc_forced_static",
                    "name": "CcForcedStatic",
                    "mobility": "static",
                    "components": [{ "type": "characterController", "enabled": true, "props": {} }]
                },
                { "id": "movable_parent", "name": "MovableParent", "mobility": "movable" },
                { "id": "static_child", "name": "StaticChild", "parentId": "movable_parent", "mobility": "static" },
                { "id": "static_grandchild", "name": "StaticGrandchild", "parentId": "static_child" },
                { "id": "inst_inherited", "name": "InstInherited", "prefab": "prefabs/Mob.dprefab.json" },
                { "id": "inst_overridden", "name": "InstOverridden", "mobility": "movable", "prefab": "prefabs/Mob.dprefab.json" }
            ]
        }))
        .unwrap();

        let resolved = resolve_scene_prefabs(&scene, &|p| {
            (p == "prefabs/Mob.dprefab.json").then(|| door_prefab.clone())
        });
        assert!(resolved.issues.is_empty());
        let mobs = resolve_entity_mobilities(&resolved.entities);

        assert_eq!(mobs.get("default_static"), Some(&EntityMobility::Static));
        assert_eq!(mobs.get("inferred_dyn"), Some(&EntityMobility::Movable));
        assert_eq!(mobs.get("inferred_kin"), Some(&EntityMobility::Movable));
        assert_eq!(mobs.get("cc_forced_static"), Some(&EntityMobility::Movable));
        assert_eq!(mobs.get("movable_parent"), Some(&EntityMobility::Movable));
        assert_eq!(mobs.get("static_child"), Some(&EntityMobility::Movable));
        assert_eq!(mobs.get("static_grandchild"), Some(&EntityMobility::Movable));

        assert_eq!(mobs.get("inst_inherited"), Some(&EntityMobility::Static));
        assert_eq!(mobs.get("inst_inherited/moving_part"), Some(&EntityMobility::Movable));
        assert_eq!(mobs.get("inst_inherited/child_of_moving"), Some(&EntityMobility::Movable));

        assert_eq!(mobs.get("inst_overridden"), Some(&EntityMobility::Movable));
    }
}
