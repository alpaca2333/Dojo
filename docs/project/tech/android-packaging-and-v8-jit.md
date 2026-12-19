# Android ARM64 Packaging, Native Gameplay Script Parity & V8 JIT Runtime

## 1. Background & Problems

Before this change, Dojo's native runtime (`dojo-player`) and packager (`dojo-cli pack`) had three gaps preventing Android delivery and real gameplay execution:

1. **Native gameplay scripts were non-functional on real scenes**:
   - `dojo-cli`'s esbuild SDK shim omitted `packRgba` and `isScriptDefinition`.
   - `crates/dojo-script-abi/src/host_js.rs` only exposed basic transform/physics APIs and lacked `world.actions.*`, `world.anim.*`, `world.vfx.spawn` (`VfxHandle`), `world.hud.*`, `world.setHealthBar`, `world.setEntityPresentation`, `entity.getComponent`, and `input.getCameraYaw` / `getAimWorldPosition`.
   - `crates/dojo-runtime/src/lib.rs` gated all 20+ PIE `RuntimeCommand` handlers behind `pie.browser_scripts` (`run_id` match) rather than accepting native `script_vm` commands, never passed keyboard/mouse/action/anim-event snapshots to `script_vm`, never invoked `vm.update()`, and never lazily loaded `.danim` / `.dvfx.json` assets referenced dynamically by scripts.
   - `dojo-cli pack` did not scan hardcoded asset path literals inside bundled JS (leaving 30+ script-referenced VFX/animations/icons out of `game.dpak`).
2. **Embedded JS engine lacked Android JIT support**:
   - `dojo-script-qjs` (QuickJS-NG) is an interpreter without JIT.
   - `dojo-script-v8` previously only wrapped desktop `rusty_v8` (`v8 = "130"`), had no official `aarch64-linux-android` prebuilt archive, recompiled JS strings via `v8::Script::compile` on every frame, and lacked physics / bone-pose host callbacks.
3. **No Android packaging / runtime entry**:
   - `dojo-player` was desktop-only, unpacked `.dpak` files to `std::env::temp_dir()`, and had no `cdylib` + `#[bevy_main]` GameActivity entry or Gradle project.

## 2. Selected Architecture

### 2.1 Native Script Parity via Unified `RuntimeCommand` Routing
- `crates/dojo-script-abi/src/lib.rs` adds `ScriptWorldMutation::RuntimeCommand { command: Box<dojo_schema::RuntimeCommand> }`, `BonePoseQueryHandler`, `ScriptEntitySnapshot.components`, and full `ScriptInputSnapshot` parity (`camera_yaw`, `aim_world_pos`, `action_state`, `entity_anim_events`, `dynamic_entities`).
- `crates/dojo-script-abi/src/host_js.rs` implements the full `BrowserPieScripts.ts` contract and emits `{ op: 'RuntimeCommand', command: { ..., runId: 0 } }` for combat actions, entity animations, VFX handles, HUD updates, dynamic physics spheres/models, health bars, and entity presentation.
- `crates/dojo-runtime/src/lib.rs` introduces `PieRuntimeState::accepts_script_run(run_id)` (accepting either the active `browser_scripts.run_id` or `script_vm.is_some() && run_id == 0`), eliminating duplicated runtime command logic between Browser PIE and Native/Android PIE.
- `MotionAssetBank::ensure_clip_loaded` and `SpawnPieVfx` lazily decode `.danim` and `.dvfx.json` assets via `motion_bytes_loader` on first scripted access.

### 2.2 Zero-Compile V8 JIT Engine (`dojo-script-v8`)
- **Android (`v8-android` feature on `target_os = "android"`)**:
  - Uses prebuilt ARM64 `libv8android.so` (V8 10.0.139, Ignition + TurboFan JIT enabled, no-intl) + embedded `snapshot_blob.bin`.
  - Thin C++17 bridge (`crates/dojo-script-v8/cpp/dojo_v8_bridge.cpp`) compiled via `cc` in `build.rs` with `-DV8_COMPRESS_POINTERS -DV8_31BIT_SMIS_ON_64BIT_ARCH` (verified directly against `libv8android.so`'s `v8::V8::Initialize(int)` build-config check).
  - Caches persistent `v8::Global<v8::Function>` handles for `__dojoHost.{mount, startAll, fixedUpdate, update, dispose}` — **zero per-frame JS compilation**.
  - Binds synchronous native callbacks `__dojoHasPhysics`, `__dojoPhysicsQuery`, and `__dojoBonePoseQuery`.
- **Desktop (`v8-engine` feature)**:
  - Refactored `rusty_v8` implementation to cache `v8::Global<v8::Function>` handles and expose the exact same physics + bone-pose callbacks.

### 2.3 Zero-Unpack `.dpak` Streaming & Android `GameActivity`
- `crates/dojo-vfs/src/lib.rs` adds `DpakReader::from_bytes(Arc<[u8]>)` alongside file-backed `DpakReader::open`.
- `crates/dojo-player/src/dpak_reader.rs` implements Bevy's `AssetReader` directly on `Arc<DpakReader>` (`DpakAssetReader`), removing temporary directory extraction completely on both Desktop and Android.
- `crates/dojo-player` builds both `cdylib` (`libdojo_player.so` with `#[bevy_main]`) and desktop binary (`dojo-player`), using `bevy/android-game-activity` (`androidx.games:games-activity:4.4.0`, matching `android-activity 0.6.1`).
- On Android (`cfg!(target_os = "android")`), `PiePlayerHudRuntime` activates mobile touch layout automatically (top-left health/shield/mana, bottom-left multi-touch virtual joystick, bottom-right Basic Attack + Dash + Defend + 4 arc skills; `InventoryUi` moves quickbar to top-right). Desktop mouse/keyboard HUD remains unchanged.

### 2.4 One-Command Android APK Build Pipeline
- `android/` contains a minimal Gradle 8.11 + AGP 8.7.3 project (`minSdk 26`, `targetSdk 35`, `arm64-v8a`, `noCompress 'dpak'`).
- `MainActivity.java` extends `GameActivity`, loads `c++_shared` → `v8android` → `dojo_player` in dependency order, and enables immersive landscape fullscreen.
- `npm run pack:android` (`tools/build_android.mjs`) orchestrates:
  1. `dojo-cli pack --target android` → bundles TS scripts + full asset closure (including script-referenced literals) into `android/app/src/main/assets/game.dpak`.
  2. `cargo ndk -t arm64-v8a -P 26` with `-Wl,-z,max-page-size=16384` → `libdojo_player.so`.
  3. Stages `libv8android.so` and NDK `libc++_shared.so` into `android/app/src/main/jniLibs/arm64-v8a/`.
  4. Runs Gradle `assembleDebug` (or `--release` for `assembleRelease`) and outputs `dist-android/DojoGame-<variant>.apk`.

## 3. Tradeoffs & Alternatives

- **Prebuilt `libv8android.so` + C++ FFI vs `rusty_v8` on Android**: `rusty_v8` does not publish official `aarch64-linux-android` archives and building V8 from Chromium source requires >30 GB and hours. The prebuilt ARM64 `libv8android.so` + 350-line C++ FFI bridge provides real V8 JIT with ~15 MB `.so` footprint and 1-second incremental C++ compilation.
- **Native-only V8 on Android (no QuickJS bundled in APK)**: Android links `dojo-script-v8/v8-android` directly and omits `dojo-script-qjs` via target-specific Cargo dependencies, avoiding unnecessary binary size and `rquickjs-sys` cross-bindgen overhead.
- **`useLegacyPackaging = true` for `jniLibs`**: Because prebuilt `libv8android.so` has `0x1000` (4KB) ELF `LOAD` alignment while `libdojo_player.so` is built with `0x4000` (16KB), legacy `jniLibs` packaging ensures clean installation across Android 8–15 devices. Upgrading to a 16KB-relinked V8 binary later enables `useLegacyPackaging = false`.

## 4. Verification Commands

- Full-scene native gameplay script parity (all 12 real TS scripts in `Playground.dscene.json`):
  ```bash
  cargo run -p dojo-cli -- verify-scripts --entry scenes/Playground.dscene.json
  ```
- Android APK build:
  ```bash
  npm run pack:android
  ```
- Unit & HUD tests + WASM sync:
  ```bash
  cargo test -p dojo-script-abi -p dojo-script-qjs -p dojo-script-v8 -p dojo-vfs
  cargo test -p dojo-runtime --features bevy/x11 player_hud
  npm run typecheck && npm run build:wasm
  ```
