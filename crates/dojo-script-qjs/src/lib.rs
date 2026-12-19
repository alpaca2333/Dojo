//! Embedded QuickJS-NG (`rquickjs`) ScriptVm backend for standalone native builds (desktop / mobile / iOS).

use dojo_schema::PhysicsQueryRequest;
use dojo_script_abi::{
    host_js::DOJO_SCRIPT_HOST_JS, BonePoseQueryHandler, MountedScriptSpec, PhysicsQueryHandler,
    ScriptEntitySnapshot, ScriptInputSnapshot, ScriptTriggerEvent, ScriptVm, ScriptVmError,
    ScriptWorldMutation,
};
use rquickjs::{Context, Function, Object, Runtime};
use std::sync::{Arc, RwLock};

pub struct QuickJsScriptVm {
    _runtime: Runtime,
    context: Context,
    physics_handler: Arc<RwLock<Option<PhysicsQueryHandler>>>,
    bone_pose_handler: Arc<RwLock<Option<BonePoseQueryHandler>>>,
}

// SAFETY: `QuickJsScriptVm` is strictly owned by `PieRuntimeState` and only accessed from one
// simulation thread at a time (`&mut self`).
unsafe impl Send for QuickJsScriptVm {}

impl QuickJsScriptVm {
    pub fn new() -> Result<Self, ScriptVmError> {
        let runtime = Runtime::new()
            .map_err(|e| ScriptVmError::BackendUnavailable(format!("QuickJS Runtime init: {e}")))?;
        let context = Context::full(&runtime)
            .map_err(|e| ScriptVmError::BackendUnavailable(format!("QuickJS Context init: {e}")))?;
        let physics_handler: Arc<RwLock<Option<PhysicsQueryHandler>>> = Arc::new(RwLock::new(None));
        let bone_pose_handler: Arc<RwLock<Option<BonePoseQueryHandler>>> = Arc::new(RwLock::new(None));
        let handler_for_has = Arc::clone(&physics_handler);
        let handler_for_query = Arc::clone(&physics_handler);
        let handler_for_bone = Arc::clone(&bone_pose_handler);

        context.with(|ctx| -> Result<(), ScriptVmError> {
            let has_fn = Function::new(ctx.clone(), move || -> bool {
                handler_for_has
                    .read()
                    .ok()
                    .and_then(|g| g.as_ref().map(|_| true))
                    .unwrap_or(false)
            })
            .map_err(|e| ScriptVmError::LoadError {
                path: "<dojo-host>".to_string(),
                message: format!("{e}"),
            })?;
            ctx.globals()
                .set("__dojoHasPhysics", has_fn)
                .map_err(|e| ScriptVmError::LoadError {
                    path: "<dojo-host>".to_string(),
                    message: format!("{e}"),
                })?;

            let query_fn = Function::new(ctx.clone(), move |req_json: String| -> String {
                let guard = match handler_for_query.read() {
                    Ok(g) => g,
                    Err(_) => return r#"{"hits":[]}"#.to_string(),
                };
                let Some(ref handler) = *guard else {
                    return r#"{"hits":[]}"#.to_string();
                };
                match serde_json::from_str::<PhysicsQueryRequest>(&req_json) {
                    Ok(req) => {
                        let resp = handler(&req);
                        serde_json::to_string(&resp).unwrap_or_else(|_| r#"{"hits":[]}"#.to_string())
                    }
                    Err(_) => r#"{"hits":[]}"#.to_string(),
                }
            })
            .map_err(|e| ScriptVmError::LoadError {
                path: "<dojo-host>".to_string(),
                message: format!("{e}"),
            })?;
            ctx.globals()
                .set("__dojoPhysicsQuery", query_fn)
                .map_err(|e| ScriptVmError::LoadError {
                    path: "<dojo-host>".to_string(),
                    message: format!("{e}"),
                })?;

            let bone_fn = Function::new(
                ctx.clone(),
                move |entity_id: String, bone_name: String, ox: f32, oy: f32, oz: f32, has_off: bool| -> String {
                    let guard = match handler_for_bone.read() {
                        Ok(g) => g,
                        Err(_) => return String::new(),
                    };
                    let Some(ref handler) = *guard else {
                        return String::new();
                    };
                    let offset = has_off.then_some([ox, oy, oz]);
                    match handler(&entity_id, &bone_name, offset) {
                        Some((pos, rot)) => serde_json::json!({
                            "position": { "x": pos[0], "y": pos[1], "z": pos[2] },
                            "rotation": { "x": rot[0], "y": rot[1], "z": rot[2], "w": rot[3] }
                        })
                        .to_string(),
                        None => String::new(),
                    }
                },
            )
            .map_err(|e| ScriptVmError::LoadError {
                path: "<dojo-host>".to_string(),
                message: format!("{e}"),
            })?;
            ctx.globals()
                .set("__dojoBonePoseQuery", bone_fn)
                .map_err(|e| ScriptVmError::LoadError {
                    path: "<dojo-host>".to_string(),
                    message: format!("{e}"),
                })?;

            ctx.eval::<(), _>(DOJO_SCRIPT_HOST_JS).map_err(|e| {
                ScriptVmError::LoadError {
                    path: "<dojo-host>".to_string(),
                    message: format!("{e}"),
                }
            })
        })?;

        Ok(Self {
            _runtime: runtime,
            context,
            physics_handler,
            bone_pose_handler,
        })
    }

    fn call_host_json<A>(
        &mut self,
        method: &str,
        args: A,
    ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError>
    where
        A: for<'js> rquickjs::function::IntoArgs<'js>,
    {
        let raw_json: String = self.context.with(|ctx| -> Result<String, ScriptVmError> {
            let globals = ctx.globals();
            let host: Object = globals
                .get("__dojoHost")
                .map_err(|e| ScriptVmError::RuntimeFault {
                    path: "<dojo-host>".to_string(),
                    hook: method.to_string(),
                    message: format!("{e}"),
                })?;
            let func: Function = host.get(method).map_err(|e| ScriptVmError::RuntimeFault {
                path: "<dojo-host>".to_string(),
                hook: method.to_string(),
                message: format!("{e}"),
            })?;
            func.call::<_, String>(args)
                .map_err(|e| ScriptVmError::RuntimeFault {
                    path: "<dojo-host>".to_string(),
                    hook: method.to_string(),
                    message: format!("{e}"),
                })
        })?;

        serde_json::from_str(&raw_json).map_err(|e| ScriptVmError::RuntimeFault {
            path: "<dojo-host>".to_string(),
            hook: method.to_string(),
            message: format!("Failed to parse mutations JSON: {e}"),
        })
    }
}

impl ScriptVm for QuickJsScriptVm {
    fn name(&self) -> &'static str {
        "quickjs-ng"
    }

    fn set_physics_query_handler(&mut self, handler: Option<PhysicsQueryHandler>) {
        if let Ok(mut guard) = self.physics_handler.write() {
            *guard = handler;
        }
    }

    fn set_bone_pose_query_handler(&mut self, handler: Option<BonePoseQueryHandler>) {
        if let Ok(mut guard) = self.bone_pose_handler.write() {
            *guard = handler;
        }
    }

    fn load_bundle(&mut self, bundle_js: &str) -> Result<(), ScriptVmError> {
        self.context.with(|ctx| -> Result<(), ScriptVmError> {
            ctx.eval::<(), _>(bundle_js)
                .map_err(|e| ScriptVmError::LoadError {
                    path: "<script-bundle>".to_string(),
                    message: format!("{e}"),
                })
        })
    }

    fn mount_scripts(
        &mut self,
        entities: &[ScriptEntitySnapshot],
        mounts: &[MountedScriptSpec],
    ) -> Result<(), ScriptVmError> {
        let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
        let mount_json = serde_json::to_string(mounts).unwrap_or_else(|_| "[]".to_string());
        self.context.with(|ctx| -> Result<(), ScriptVmError> {
            let host: Object =
                ctx.globals()
                    .get("__dojoHost")
                    .map_err(|e| ScriptVmError::RuntimeFault {
                        path: "<dojo-host>".to_string(),
                        hook: "mount".to_string(),
                        message: format!("{e}"),
                    })?;
            let func: Function = host.get("mount").map_err(|e| ScriptVmError::RuntimeFault {
                path: "<dojo-host>".to_string(),
                hook: "mount".to_string(),
                message: format!("{e}"),
            })?;
            let _: String =
                func.call((ent_json, mount_json))
                    .map_err(|e| ScriptVmError::RuntimeFault {
                        path: "<dojo-host>".to_string(),
                        hook: "mount".to_string(),
                        message: format!("{e}"),
                    })?;
            Ok(())
        })
    }

    fn start_all(&mut self) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
        self.call_host_json("startAll", ())
    }

    fn fixed_update(
        &mut self,
        dt: f32,
        elapsed: f32,
        entities: &[ScriptEntitySnapshot],
        input: &ScriptInputSnapshot,
        triggers: &[ScriptTriggerEvent],
    ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
        let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
        let in_json = serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string());
        let trig_json = serde_json::to_string(triggers).unwrap_or_else(|_| "[]".to_string());
        self.call_host_json("fixedUpdate", (dt, elapsed, ent_json, in_json, trig_json))
    }

    fn update(
        &mut self,
        dt: f32,
        elapsed: f32,
        entities: &[ScriptEntitySnapshot],
        input: &ScriptInputSnapshot,
    ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
        let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
        let in_json = serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string());
        self.call_host_json("update", (dt, elapsed, ent_json, in_json))
    }

    fn dispose(&mut self) {
        let _ = self.context.with(|ctx| -> rquickjs::Result<()> {
            let host: Object = ctx.globals().get("__dojoHost")?;
            let func: Function = host.get("dispose")?;
            let _: String = func.call(())?;
            Ok(())
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn executes_rotator_and_sliding_door_scripts_natively_in_quickjs() {
        let mut vm = QuickJsScriptVm::new().expect("init quickjs");
        let bundle = r#"
          const { defineScript, prop } = globalThis.__DOJO_SDK__;
          globalThis.__DOJO_SCRIPTS__['scripts/Rotator.ts'] = defineScript({
            props: { speedDegPerSec: prop.number(75), bobAmplitude: prop.number(0), bobFrequency: prop.number(1) },
            state: () => ({ baseY: 0, elapsed: 0 }),
            onStart({ entity, state }) { state.baseY = entity.transform.position.y; },
            onFixedUpdate({ entity, props, state }, dt) {
              state.elapsed += dt;
              entity.transform.rotateY((props.speedDegPerSec * Math.PI * dt) / 180);
            }
          });
          globalThis.__DOJO_SCRIPTS__['scripts/SlidingDoor.ts'] = defineScript({
            props: { openHeight: prop.number(2.9), speed: prop.number(4.5), triggerEntity: prop.entity(), autoClose: prop.boolean(true), startOpen: prop.boolean(false) },
            state: () => ({ baseY: 0, targetOpen: false }),
            onStart({ entity, props, state, world }) {
              state.baseY = entity.transform.position.y;
              const trig = world.getEntity(props.triggerEntity);
              if (trig) {
                trig.on('onTriggerEnter', () => { state.targetOpen = true; });
                trig.on('onTriggerExit', () => { if (props.autoClose) state.targetOpen = false; });
              }
            },
            onFixedUpdate({ entity, props, state }, dt) {
              const targetY = state.baseY + (state.targetOpen ? props.openHeight : 0);
              const curY = entity.transform.position.y;
              const alpha = 1 - Math.exp(-props.speed * dt);
              entity.transform.setPositionY(curY + (targetY - curY) * alpha);
            }
          });
        "#;
        vm.load_bundle(bundle).expect("load bundle");

        let mut entities = vec![
            ScriptEntitySnapshot {
                id: "demo_beacon".into(),
                name: "Beacon".into(),
                parent_id: None,
                enabled: true,
                mobility: dojo_schema::EntityMobility::Movable,
                tags: vec![],
                position: [-4.5, 1.4, -3.5],
                rotation_deg: [0.0, 0.0, 0.0],
                quaternion: [0.0, 0.0, 0.0, 1.0],
                scale: [1.0, 1.0, 1.0],
                components: vec![],
            },
            ScriptEntitySnapshot {
                id: "demo_sliding_gate/door_panel".into(),
                name: "Door".into(),
                parent_id: None,
                enabled: true,
                mobility: dojo_schema::EntityMobility::Movable,
                tags: vec![],
                position: [7.5, 1.4, -4.0],
                rotation_deg: [0.0, 0.0, 0.0],
                quaternion: [0.0, 0.0, 0.0, 1.0],
                scale: [1.0, 1.0, 1.0],
                components: vec![],
            },
            ScriptEntitySnapshot {
                id: "demo_sliding_gate/trigger_zone".into(),
                name: "Trigger".into(),
                parent_id: None,
                enabled: true,
                mobility: dojo_schema::EntityMobility::Static,
                tags: vec![],
                position: [7.5, 1.0, -4.0],
                rotation_deg: [0.0, 0.0, 0.0],
                quaternion: [0.0, 0.0, 0.0, 1.0],
                scale: [1.0, 1.0, 1.0],
                components: vec![],
            },
        ];

        let mounts = vec![
            MountedScriptSpec {
                entity_id: "demo_beacon".into(),
                script_path: "scripts/Rotator.ts".into(),
                props: serde_json::json!({ "speedDegPerSec": 75.0 }),
            },
            MountedScriptSpec {
                entity_id: "demo_sliding_gate/door_panel".into(),
                script_path: "scripts/SlidingDoor.ts".into(),
                props: serde_json::json!({ "triggerEntity": "demo_sliding_gate/trigger_zone", "openHeight": 2.9 }),
            },
        ];

        vm.mount_scripts(&entities, &mounts).expect("mount");
        vm.start_all().expect("startAll");

        let input = ScriptInputSnapshot::default();
        let mut total_yaw_rad = 0.0_f32;
        let dt = 1.0 / 60.0;

        for f in 0..60 {
            let triggers = if f == 10 {
                vec![ScriptTriggerEvent {
                    kind: "enter".into(),
                    trigger_entity_id: "demo_sliding_gate/trigger_zone".into(),
                    other_entity_id: "player_spawn".into(),
                }]
            } else {
                vec![]
            };
            let muts = vm
                .fixed_update(dt, f as f32 * dt, &entities, &input, &triggers)
                .expect("fixedUpdate");
            for m in muts {
                match m {
                    ScriptWorldMutation::RotateY { entity_id, rad } if entity_id == "demo_beacon" => {
                        total_yaw_rad += rad;
                    }
                    ScriptWorldMutation::SetPositionY { entity_id, y }
                        if entity_id == "demo_sliding_gate/door_panel" =>
                    {
                        entities[1].position[1] = y;
                    }
                    _ => {}
                }
            }
        }

        let yaw_deg = total_yaw_rad.to_degrees();
        assert!(
            (yaw_deg - 75.0).abs() < 0.5,
            "Expected ~75 deg rotation after 1s, got {yaw_deg}"
        );
        assert!(
            entities[1].position[1] > 3.8,
            "Door must open smoothly on trigger enter, got y={}",
            entities[1].position[1]
        );
        vm.dispose();
    }

    #[test]
    fn host_set_time_scale_emits_mutation() {
        let mut vm = QuickJsScriptVm::new().expect("init quickjs");
        let bundle = r#"
          const { defineScript } = globalThis.__DOJO_SDK__;
          globalThis.__DOJO_SCRIPTS__['scripts/SlowMoTest.ts'] = defineScript({
            props: {},
            onStart({ world }) { world.actions.setTimeScale(0.35); },
            onFixedUpdate({ world }) { world.actions.setTimeScale(1.0); },
          });
        "#;
        vm.load_bundle(bundle).expect("loadBundle");
        let entities = vec![ScriptEntitySnapshot {
            id: "actor".into(),
            name: "Actor".into(),
            parent_id: None,
            enabled: true,
            mobility: dojo_schema::EntityMobility::Movable,
            tags: vec![],
            position: [0.0; 3],
            rotation_deg: [0.0; 3],
            quaternion: [0.0, 0.0, 0.0, 1.0],
            scale: [1.0; 3],
            components: vec![],
        }];
        let mounts = vec![MountedScriptSpec {
            entity_id: "actor".into(),
            script_path: "scripts/SlowMoTest.ts".into(),
            props: serde_json::json!({}),
        }];
        vm.mount_scripts(&entities, &mounts).expect("mount");
        let start_muts = vm.start_all().expect("startAll");
        assert!(start_muts.iter().any(|m| matches!(
            m,
            ScriptWorldMutation::SetTimeScale { scale } if (scale - 0.35).abs() < 1e-6
        )));
        let update_muts = vm
            .fixed_update(1.0 / 60.0, 1.0 / 60.0, &entities, &ScriptInputSnapshot::default(), &[])
            .expect("fixedUpdate");
        assert!(update_muts.iter().any(|m| matches!(
            m,
            ScriptWorldMutation::SetTimeScale { scale } if (scale - 1.0).abs() < 1e-6
        )));
        vm.dispose();
    }

    #[test]
    fn host_spawn_damage_number_and_style_emit_mutations_with_sdk_helpers() {
        let mut vm = QuickJsScriptVm::new().expect("init quickjs");
        let bundle = r#"
          const {
            defineScript,
            packRgba,
            DAMAGE_FLAG_SHOW_PLUS,
            DAMAGE_FLAG_SHOW_MINUS,
            DAMAGE_FLAG_CRIT_BANG,
          } = globalThis.__DOJO_SDK__;
          globalThis.__DOJO_SCRIPTS__['scripts/DamageTest.ts'] = defineScript({
            props: {},
            onStart({ world }) {
              world.setDamageTextStyle({
                fontSizePx: 40,
                fontWeight: 0.03,
                italicShear: 0.1,
                outlineWidth: 0.18,
                defaultOutlineRgba: packRgba(20, 10, 30, 255),
                letterSpacing: 1.1,
                risePx: 60,
                spreadXPx: 50,
                spreadYPx: 24,
              });
              world.spawnDamageNumber(
                9876,
                1.5,
                2.25,
                -3.0,
                packRgba(255, 51, 85),
                packRgba(10, 10, 15, 242),
                1.25,
                DAMAGE_FLAG_CRIT_BANG | DAMAGE_FLAG_SHOW_MINUS,
                1.1,
              );
              world.spawnDamageNumber(42, 0, 1, 0, undefined, undefined, undefined, DAMAGE_FLAG_SHOW_PLUS);
            },
          });
        "#;
        vm.load_bundle(bundle).expect("loadBundle");
        let entities = vec![ScriptEntitySnapshot {
            id: "actor".into(),
            name: "Actor".into(),
            parent_id: None,
            enabled: true,
            mobility: dojo_schema::EntityMobility::Movable,
            tags: vec![],
            position: [0.0; 3],
            rotation_deg: [0.0; 3],
            quaternion: [0.0, 0.0, 0.0, 1.0],
            scale: [1.0; 3],
            components: vec![],
        }];
        let mounts = vec![MountedScriptSpec {
            entity_id: "actor".into(),
            script_path: "scripts/DamageTest.ts".into(),
            props: serde_json::json!({}),
        }];
        vm.mount_scripts(&entities, &mounts).expect("mount");
        let start_muts = vm.start_all().expect("startAll");
        assert_eq!(start_muts.len(), 3);
        match &start_muts[0] {
            ScriptWorldMutation::SetDamageTextStyle { style } => {
                assert_eq!(style.font_size_px, Some(40.0));
                assert_eq!(style.font_weight, Some(0.03));
                assert_eq!(style.italic_shear, Some(0.1));
                assert_eq!(style.outline_width, Some(0.18));
                assert_eq!(style.default_outline_rgba, Some(0x140A1EFF));
                assert_eq!(style.letter_spacing, Some(1.1));
                assert_eq!(style.rise_px, Some(60.0));
                assert_eq!(style.spread_x_px, Some(50.0));
                assert_eq!(style.spread_y_px, Some(24.0));
            }
            other => panic!("expected SetDamageTextStyle, got {other:?}"),
        }
        match &start_muts[1] {
            ScriptWorldMutation::SpawnDamageNumber {
                world_pos,
                value,
                fill_rgba,
                outline_rgba,
                scale,
                duration,
                flags,
            } => {
                assert_eq!(*world_pos, [1.5, 2.25, -3.0]);
                assert_eq!(*value, 9876);
                assert_eq!(*fill_rgba, 0xFF3355FF);
                assert_eq!(*outline_rgba, 0x0A0A0FF2);
                assert!((*scale - 1.25).abs() < 1e-6);
                assert!((*duration - 1.1).abs() < 1e-6);
                assert_eq!(*flags, 6);
            }
            other => panic!("expected SpawnDamageNumber, got {other:?}"),
        }
        match &start_muts[2] {
            ScriptWorldMutation::SpawnDamageNumber {
                world_pos,
                value,
                fill_rgba,
                outline_rgba,
                scale,
                duration,
                flags,
            } => {
                assert_eq!(*world_pos, [0.0, 1.0, 0.0]);
                assert_eq!(*value, 42);
                assert_eq!(*fill_rgba, 0);
                assert_eq!(*outline_rgba, 0);
                assert!((*scale - 1.0).abs() < 1e-6);
                assert_eq!(*duration, 0.0);
                assert_eq!(*flags, 1);
            }
            other => panic!("expected SpawnDamageNumber, got {other:?}"),
        }
        vm.dispose();
    }

    #[test]
    fn host_surface_field_api_is_safe_and_emits_mutations() {
        let mut vm = QuickJsScriptVm::new().expect("init quickjs");
        let bundle = r#"
          const { defineScript } = globalThis.__DOJO_SDK__;
          globalThis.__DOJO_SCRIPTS__['scripts/SurfaceFieldTest.ts'] = defineScript({
            props: {},
            onStart({ world }) {
              world.surfaceField.configure(0.4);
              const ground = new Uint32Array(4);
              const f32 = new Float32Array(ground.buffer);
              f32[0] = 1.0;
              f32[1] = 0.5;
              f32[2] = -2.0;
              f32[3] = 1.5;
              const sampled = world.surfaceField.sampleGroundBatch(ground, 1);
              if (sampled !== 0 || ground[3] !== 0) {
                throw new Error('expected 0 ground hits when physics handler is unbound');
              }
              const deltas = new Uint32Array([0x00020001, 0x3f800000, 0x01000001, 0x000000ff]);
              world.surfaceField.commitCellDeltas(deltas, 0);
              world.surfaceField.commitCellDeltas(deltas, 1);
              const bursts = new Uint32Array([1, 0, 0, 0, 0, 0, 0, 0x3f800000]);
              world.surfaceField.commitBursts(bursts, 1);
              world.surfaceField.clear();
            },
          });
        "#;
        vm.load_bundle(bundle).expect("loadBundle");
        let entities = vec![ScriptEntitySnapshot {
            id: "actor".into(),
            name: "Actor".into(),
            parent_id: None,
            enabled: true,
            mobility: dojo_schema::EntityMobility::Movable,
            tags: vec![],
            position: [0.0; 3],
            rotation_deg: [0.0; 3],
            quaternion: [0.0, 0.0, 0.0, 1.0],
            scale: [1.0; 3],
            components: vec![],
        }];
        let mounts = vec![MountedScriptSpec {
            entity_id: "actor".into(),
            script_path: "scripts/SurfaceFieldTest.ts".into(),
            props: serde_json::json!({}),
        }];
        vm.mount_scripts(&entities, &mounts).expect("mount");
        let start_muts = vm.start_all().expect("startAll");
        assert_eq!(start_muts.len(), 4);
        assert!(matches!(
            &start_muts[0],
            ScriptWorldMutation::SurfaceConfigure { cell_size } if (*cell_size - 0.4).abs() < 1e-6
        ));
        assert!(matches!(
            &start_muts[1],
            ScriptWorldMutation::SurfaceCommitDeltas { words } if words == &[0x00020001, 0x3f800000, 0x01000001, 0x000000ff]
        ));
        assert!(matches!(
            &start_muts[2],
            ScriptWorldMutation::SurfaceCommitBursts { words } if words.len() == 8 && words[0] == 1
        ));
        assert!(matches!(&start_muts[3], ScriptWorldMutation::SurfaceClear));
        vm.dispose();
    }
}
