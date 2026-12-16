//! Shared pure-JavaScript `dojo/script` v2 host harness executed inside embedded native VMs
//! (QuickJS-NG and V8) so gameplay scripts behave 100% identically to Browser PIE.

pub const DOJO_SCRIPT_HOST_JS: &str = r#"
(function (global) {
  function createSignalBus() {
    const map = Object.create(null);
    return {
      on(name, fn) {
        if (!map[name]) map[name] = new Set();
        map[name].add(fn);
        return () => { if (map[name]) map[name].delete(fn); };
      },
      once(name, fn) {
        const off = this.on(name, (p) => { off(); fn(p); });
        return off;
      },
      off(name, fn) {
        if (map[name]) map[name].delete(fn);
      },
      emit(name, payload) {
        const set = map[name];
        if (!set || set.size === 0) return;
        for (const fn of Array.from(set)) fn(payload);
      },
      clear() {
        for (const k of Object.keys(map)) delete map[k];
      }
    };
  }

  const prop = {
    number: (def) => ({ __dojoProp: true, kind: 'number', default: def }),
    boolean: (def) => ({ __dojoProp: true, kind: 'boolean', default: def }),
    string: (def) => ({ __dojoProp: true, kind: 'string', default: def }),
    color: (def) => ({ __dojoProp: true, kind: 'color', default: def }),
    vec3: (def) => ({ __dojoProp: true, kind: 'vec3', default: def }),
    enum: (def) => ({ __dojoProp: true, kind: 'enum', default: def }),
    entity: () => ({ __dojoProp: true, kind: 'entity', default: '' }),
    asset: (_k, opts) => ({ __dojoProp: true, kind: 'asset', default: (opts && opts.default) || (typeof opts === 'string' ? opts : '') }),
    struct: (fields) => ({ __dojoProp: true, kind: 'struct', fields: fields || {} }),
    array: (item, opts) => ({ __dojoProp: true, kind: 'array', item, default: (opts && opts.default) || [] }),
  };

  function signal(description) {
    return { __dojoSignal: true, description };
  }

  function defineDataSchema(opts) {
    return {
      __dojoDataSchema: true,
      id: opts.id,
      label: opts.label,
      description: opts.description,
      category: opts.category,
      usage: opts.usage || 'both',
      fields: opts.fields || {},
    };
  }

  function isDataSchemaDefinition(v) {
    return !!(v && typeof v === 'object' && v.__dojoDataSchema === true);
  }

  function defineScript(opts) {
    return {
      __dojoScript: true,
      displayName: opts.displayName,
      description: opts.description,
      runInEditor: !!opts.runInEditor,
      props: opts.props || {},
      signals: opts.signals || {},
      state: opts.state,
      onStart: opts.onStart,
      onFixedUpdate: opts.onFixedUpdate,
      onUpdate: opts.onUpdate,
      onDestroy: opts.onDestroy,
    };
  }

  const DAMAGE_FLAG_SHOW_PLUS = 1;
  const DAMAGE_FLAG_SHOW_MINUS = 2;
  const DAMAGE_FLAG_CRIT_BANG = 4;

  function packRgba(r, g, b, a) {
    const rr = Math.max(0, Math.min(255, Math.round(r))) & 255;
    const gg = Math.max(0, Math.min(255, Math.round(g))) & 255;
    const bb = Math.max(0, Math.min(255, Math.round(b))) & 255;
    const aa = a === undefined ? 255 : (Math.max(0, Math.min(255, Math.round(a))) & 255);
    return (((rr << 24) | (gg << 16) | (bb << 8) | aa) >>> 0);
  }

  global.__DOJO_SDK__ = {
    defineScript,
    defineDataSchema,
    isDataSchemaDefinition,
    prop,
    signal,
    DAMAGE_FLAG_SHOW_PLUS,
    DAMAGE_FLAG_SHOW_MINUS,
    DAMAGE_FLAG_CRIT_BANG,
    packRgba,
  };
  global.__DOJO_SCRIPTS__ = global.__DOJO_SCRIPTS__ || Object.create(null);
  global.__DOJO_DATA_ASSETS__ = global.__DOJO_DATA_ASSETS__ || Object.create(null);
  global.__DOJO_DATA_TABLES__ = global.__DOJO_DATA_TABLES__ || Object.create(null);

  let mutations = [];
  let entityMap = Object.create(null);
  let entityList = [];
  let worldSignals = createSignalBus();
  let instances = [];
  let fixedUpdaters = [];
  let updaters = [];
  let elapsedTime = 0;
  let currentInput = { move_x: 0, move_y: 0, keys_down: [], keys_pressed: [] };

  const inputApi = {
    isKeyDown(code) { return currentInput.keys_down.indexOf(code) >= 0; },
    wasKeyPressed(code) { return currentInput.keys_pressed.indexOf(code) >= 0; },
    getMoveAxis() { return { x: currentInput.move_x || 0, y: currentInput.move_y || 0 }; },
    getAimWorldPosition() { return null; },
    getCameraYaw() { return Math.PI; },
  };

  function quatMultiply(a, b) {
    return {
      x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
      y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
      z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
      w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    };
  }

  function quatRotateVec3(q, v) {
    const tx = 2 * (q.y * v.z - q.z * v.y);
    const ty = 2 * (q.z * v.x - q.x * v.z);
    const tz = 2 * (q.x * v.y - q.y * v.x);
    return {
      x: v.x + q.w * tx + (q.y * tz - q.z * ty),
      y: v.y + q.w * ty + (q.z * tx - q.x * tz),
      z: v.z + q.w * tz + (q.x * ty - q.y * tx),
    };
  }

  function getWorldTransform(view) {
    const chain = [];
    const seen = Object.create(null);
    let cur = view;
    let depth = 0;
    while (cur && depth < 32) {
      if (seen[cur.id]) break;
      seen[cur.id] = true;
      chain.push(cur);
      cur = cur.parentId ? entityMap[cur.parentId] : null;
      depth += 1;
    }
    let pos = { x: 0, y: 0, z: 0 };
    let quat = { x: 0, y: 0, z: 0, w: 1 };
    let scale = { x: 1, y: 1, z: 1 };
    for (let i = chain.length - 1; i >= 0; i--) {
      const t = chain[i].transform;
      const scaledLocal = {
        x: t.position.x * scale.x,
        y: t.position.y * scale.y,
        z: t.position.z * scale.z,
      };
      const rotLocal = quatRotateVec3(quat, scaledLocal);
      pos = { x: pos.x + rotLocal.x, y: pos.y + rotLocal.y, z: pos.z + rotLocal.z };
      quat = quatMultiply(quat, t.quaternion);
      scale = { x: scale.x * t.scale.x, y: scale.y * t.scale.y, z: scale.z * t.scale.z };
    }
    return { pos, quat };
  }

  function makeEntityView(snap) {
    const sigBus = createSignalBus();
    const mobility = snap.mobility === 'movable' ? 'movable' : 'static';
    const pos = { x: snap.position[0], y: snap.position[1], z: snap.position[2] };
    const quat = { x: snap.quaternion[0], y: snap.quaternion[1], z: snap.quaternion[2], w: snap.quaternion[3] };
    const scale = { x: snap.scale[0], y: snap.scale[1], z: snap.scale[2] };
    const rotDeg = [snap.rotation_deg[0], snap.rotation_deg[1], snap.rotation_deg[2]];
    let warnedStatic = false;

    function checkMovable(opName) {
      if (mobility === 'movable') return true;
      if (!warnedStatic) {
        warnedStatic = true;
        mutations.push({
          op: 'Log',
          level: 'warn',
          channel: 'script-runtime',
          source: 'host_js',
          message: 'Ignored ' + opName + ' on static entity "' + snap.id + '". Set entity mobility to Movable to move it in Play Mode.',
          entity_id: snap.id,
          script_path: null,
          line: null,
        });
      }
      return false;
    }

    const transform = {
      position: pos,
      quaternion: quat,
      scale: scale,
      setPosition(x, y, z) {
        if (!checkMovable('setPosition')) return;
        pos.x = x; pos.y = y; pos.z = z;
        mutations.push({ op: 'SetPosition', entity_id: snap.id, x, y, z });
      },
      setPositionY(y) {
        if (!checkMovable('setPositionY')) return;
        pos.y = y;
        mutations.push({ op: 'SetPositionY', entity_id: snap.id, y });
      },
      translate(dx, dy, dz) {
        if (!checkMovable('translate')) return;
        pos.x += dx; pos.y += dy; pos.z += dz;
        mutations.push({ op: 'Translate', entity_id: snap.id, dx, dy, dz });
      },
      setRotationDeg(x, y, z) {
        if (!checkMovable('setRotationDeg')) return;
        rotDeg[0] = x; rotDeg[1] = y; rotDeg[2] = z;
        mutations.push({ op: 'SetRotationDeg', entity_id: snap.id, x, y, z });
      },
      rotateY(rad) {
        if (!checkMovable('rotateY')) return;
        rotDeg[1] += (rad * 180) / Math.PI;
        mutations.push({ op: 'RotateY', entity_id: snap.id, rad });
      },
      setScale(x, y, z) {
        if (!checkMovable('setScale')) return;
        scale.x = x; scale.y = y; scale.z = z;
        mutations.push({ op: 'SetScale', entity_id: snap.id, x, y, z });
      },
      getWorldPosition() { return getWorldTransform(entityView).pos; },
      getWorldQuaternion() { return getWorldTransform(entityView).quat; },
      toDoc() {
        return {
          position: [pos.x, pos.y, pos.z],
          rotation: [rotDeg[0], rotDeg[1], rotDeg[2]],
          scale: [scale.x, scale.y, scale.z],
        };
      },
    };

    const entityView = {
      id: snap.id,
      name: snap.name,
      parentId: snap.parent_id,
      enabled: snap.enabled,
      mobility,
      tags: snap.tags || [],
      transform,
      components: [],
      hasTag(t) { return this.tags.indexOf(t) >= 0; },
      setEnabled(en) {
        this.enabled = !!en;
        mutations.push({ op: 'SetEnabled', entity_id: snap.id, enabled: !!en });
      },
      on(name, fn) { return sigBus.on(name, fn); },
      off(name, fn) { sigBus.off(name, fn); },
      emit(name, payload) {
        sigBus.emit(name, payload);
        mutations.push({ op: 'EmitSignal', entity_id: snap.id, signal: name, payload: payload === undefined ? null : payload });
      },
      _sync(s) {
        this.enabled = s.enabled;
        pos.x = s.position[0]; pos.y = s.position[1]; pos.z = s.position[2];
        quat.x = s.quaternion[0]; quat.y = s.quaternion[1]; quat.z = s.quaternion[2]; quat.w = s.quaternion[3];
        scale.x = s.scale[0]; scale.y = s.scale[1]; scale.z = s.scale[2];
        rotDeg[0] = s.rotation_deg[0]; rotDeg[1] = s.rotation_deg[1]; rotDeg[2] = s.rotation_deg[2];
      },
      _emitLocal(name, payload) {
        sigBus.emit(name, payload);
      }
    };
    return entityView;
  }

  function normDataPath(raw) {
    return String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^assets\//i, '');
  }

  const dataTableViewCache = Object.create(null);

  function buildTableView(doc) {
    const rowOrder = Array.isArray(doc.rowOrder) ? doc.rowOrder.slice() : Object.keys(doc.rows || {});
    const rows = doc.rows || {};
    return {
      rowOrder,
      get size() { return rowOrder.length; },
      has(k) { return Object.prototype.hasOwnProperty.call(rows, k); },
      get(k) { return rows[k]; },
      entries() { return rowOrder.filter((k) => Object.prototype.hasOwnProperty.call(rows, k)).map((k) => [k, rows[k]]); },
      values() { return rowOrder.filter((k) => Object.prototype.hasOwnProperty.call(rows, k)).map((k) => rows[k]); },
    };
  }

  const dataApi = {
    getAsset(path) {
      return global.__DOJO_DATA_ASSETS__[normDataPath(path)];
    },
    getTable(path) {
      const p = normDataPath(path);
      if (dataTableViewCache[p]) return dataTableViewCache[p];
      const doc = global.__DOJO_DATA_TABLES__[p];
      if (!doc) return undefined;
      dataTableViewCache[p] = buildTableView(doc);
      return dataTableViewCache[p];
    },
    getTableRow(path, rowKey) {
      const t = this.getTable(path);
      return t ? t.get(rowKey) : undefined;
    },
  };

  function normFilter(filter) {
    const f = filter || {};
    return {
      excludeEntityIds: Array.isArray(f.excludeEntityIds) ? f.excludeEntityIds : [],
      includeEntityIds: Array.isArray(f.includeEntityIds) ? f.includeEntityIds : [],
      requiredTags: Array.isArray(f.requiredTags) ? f.requiredTags : [],
      anyTags: Array.isArray(f.anyTags) ? f.anyTags : [],
      excludeTags: Array.isArray(f.excludeTags) ? f.excludeTags : [],
      channels: Array.isArray(f.channels) ? f.channels : [],
      includeTriggers: !!f.includeTriggers,
      includeSolid: f.includeSolid !== false,
      includeStatic: f.includeStatic !== false,
      includeMovable: f.includeMovable !== false,
      maxHits: typeof f.maxHits === 'number' && f.maxHits > 0 ? Math.floor(f.maxHits) : 32,
    };
  }

  function runPhysicsQuery(req) {
    if (typeof global.__dojoPhysicsQuery !== 'function') return [];
    try {
      const raw = global.__dojoPhysicsQuery(JSON.stringify(req));
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed.hits) ? parsed.hits : [];
    } catch (_) {
      return [];
    }
  }

  const physicsApi = {
    raycast(origin, direction, maxDistance, filter) {
      const hits = runPhysicsQuery({
        op: 'raycast',
        origin,
        direction,
        maxDistance: typeof maxDistance === 'number' ? maxDistance : 100,
        filter: normFilter(filter),
      });
      return hits.length > 0 ? hits[0] : null;
    },
    raycastAll(origin, direction, maxDistance, filter) {
      return runPhysicsQuery({
        op: 'raycastAll',
        origin,
        direction,
        maxDistance: typeof maxDistance === 'number' ? maxDistance : 100,
        filter: normFilter(filter),
      });
    },
    shapeCast(shape, origin, direction, maxDistance, rotation, filter) {
      const hits = runPhysicsQuery({
        op: 'shapeCast',
        shape,
        origin,
        direction,
        maxDistance: typeof maxDistance === 'number' ? maxDistance : 100,
        rotation: rotation || null,
        filter: normFilter(filter),
      });
      return hits.length > 0 ? hits[0] : null;
    },
    shapeCastAll(shape, origin, direction, maxDistance, rotation, filter) {
      return runPhysicsQuery({
        op: 'shapeCastAll',
        shape,
        origin,
        direction,
        maxDistance: typeof maxDistance === 'number' ? maxDistance : 100,
        rotation: rotation || null,
        filter: normFilter(filter),
      });
    },
    overlap(shape, position, rotation, filter) {
      return runPhysicsQuery({
        op: 'overlap',
        shape,
        position,
        rotation: rotation || null,
        filter: normFilter(filter),
      });
    },
    overlapSphere(center, radius, filter) {
      return this.overlap({ kind: 'sphere', radius }, center, undefined, filter);
    },
    overlapBox(center, halfExtents, rotation, filter) {
      return this.overlap({ kind: 'box', halfExtents }, center, rotation, filter);
    },
    overlapCapsule(center, halfHeight, radius, rotation, filter) {
      return this.overlap({ kind: 'capsule', halfHeight, radius }, center, rotation, filter);
    },
  };

  const worldApi = {
    get elapsedTime() { return elapsedTime; },
    signals: worldSignals,
    vfx: {
      activeCount: 0,
      spawn(assetPath, options) {
        mutations.push({ op: 'SpawnVfx', asset_path: assetPath, options: options || {} });
        return { id: 0, assetPath, isAlive: true, setParam(){}, setIntensity(){}, setScale(){}, setPosition(){}, setRotationDeg(){}, stop(){}, dispose(){} };
      }
    },
    anim: {
      play() { return 0; },
      stop() {},
      setPlayRate() {},
      getBoneWorldPosition() { return null; },
    },
    get physics() {
      if (typeof global.__dojoHasPhysics === 'function') {
        return global.__dojoHasPhysics() ? physicsApi : null;
      }
      return typeof global.__dojoPhysicsQuery === 'function' ? physicsApi : null;
    },
    data: dataApi,
    setMeshOverlay(entity, selection) {
      if (entity?.id && selection) mutations.push({ op: 'SetMeshOverlay', entity_id: entity.id, selection });
    },
    playCameraShake(rowName, options) {
      const row = dataApi.getTableRow('data/CameraShakes.dtable.json', rowName);
      if (!row) return;
      const { durationSec, frequencyHz, horizontalM, verticalM, rollDeg } = row;
      if (![durationSec, frequencyHz, horizontalM, verticalM, rollDeg].every(Number.isFinite)) return;
      const requestedScale = options && options.strengthScale;
      const scale = typeof requestedScale === 'number' && Number.isFinite(requestedScale) && requestedScale > 0
        ? requestedScale : 1;
      const preset = {
        durationSec, frequencyHz,
        horizontalM: horizontalM * scale,
        verticalM: verticalM * scale,
        rollDeg: rollDeg * scale,
      };
      if (options && options.loop) {
        if (typeof options.id !== 'string' || options.id.length === 0) return;
        mutations.push({ op: 'PlayCameraShake', preset, id: options.id, loop: true });
      } else {
        mutations.push({ op: 'PlayCameraShake', preset });
      }
    },
    stopCameraShake(id) {
      if (typeof id === 'string' && id.length > 0) {
        mutations.push({ op: 'StopCameraShake', id });
      }
    },
    spawnDamageNumber(value, x, y, z, colorRgba, outlineRgba, scale, flags, durationSec) {
      if (!Number.isFinite(value) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
      mutations.push({
        op: 'SpawnDamageNumber',
        world_pos: [x, y, z],
        value: value | 0,
        fill_rgba: typeof colorRgba === 'number' && Number.isFinite(colorRgba) ? (colorRgba >>> 0) : 0,
        outline_rgba: typeof outlineRgba === 'number' && Number.isFinite(outlineRgba) ? (outlineRgba >>> 0) : 0,
        scale: typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? scale : 1.0,
        duration: typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0.0,
        flags: typeof flags === 'number' && Number.isFinite(flags) ? ((flags >>> 0) & 0xFFFF) : 0,
      });
    },
    setDamageTextStyle(patch) {
      if (!patch || typeof patch !== 'object') return;
      const style = {};
      if (typeof patch.fontSizePx === 'number' && Number.isFinite(patch.fontSizePx)) style.fontSizePx = patch.fontSizePx;
      if (typeof patch.fontWeight === 'number' && Number.isFinite(patch.fontWeight)) style.fontWeight = patch.fontWeight;
      if (typeof patch.italicShear === 'number' && Number.isFinite(patch.italicShear)) style.italicShear = patch.italicShear;
      if (typeof patch.outlineWidth === 'number' && Number.isFinite(patch.outlineWidth)) style.outlineWidth = patch.outlineWidth;
      if (typeof patch.defaultOutlineRgba === 'number' && Number.isFinite(patch.defaultOutlineRgba)) style.defaultOutlineRgba = patch.defaultOutlineRgba >>> 0;
      if (typeof patch.letterSpacing === 'number' && Number.isFinite(patch.letterSpacing)) style.letterSpacing = patch.letterSpacing;
      if (typeof patch.risePx === 'number' && Number.isFinite(patch.risePx)) style.risePx = patch.risePx;
      if (typeof patch.spreadXPx === 'number' && Number.isFinite(patch.spreadXPx)) style.spreadXPx = patch.spreadXPx;
      if (typeof patch.spreadYPx === 'number' && Number.isFinite(patch.spreadYPx)) style.spreadYPx = patch.spreadYPx;
      mutations.push({ op: 'SetDamageTextStyle', style });
    },
    actions: {
      play() { return 0; },
      stop() {},
      setPlayRate() {},
      setRootMotion() {},
      getStatus() { return null; },
      startCustomMove() {},
      setSpaceJumpEnabled() {},
      applyEntityImpulse() {},
      spawnDynamicSphere() { return null; },
      destroyDynamicEntity() {},
      setTimeScale(scale) {
        if (typeof scale === 'number' && Number.isFinite(scale)) {
          mutations.push({ op: 'SetTimeScale', scale });
        }
      },
    },
    getEntity(id) { return id ? entityMap[id] : undefined; },
    getEntities() { return entityList; },
    findEntitiesByTag(tag) { return entityList.filter((e) => e.enabled && e.hasTag(tag)); },
    spawn(prefabPath, transform, name) {
      mutations.push({ op: 'SpawnPrefab', prefab_path: prefabPath, transform: transform || null, name: name || null });
      return null;
    },
  };

  function buildProps(schema, overrides) {
    const out = {};
    if (schema) {
      for (const k of Object.keys(schema)) {
        out[k] = schema[k].default;
      }
    }
    if (overrides) {
      for (const k of Object.keys(overrides)) {
        if (overrides[k] !== undefined) out[k] = overrides[k];
      }
    }
    return Object.freeze(out);
  }

  global.__dojoHost = {
    mount(entitiesJson, mountsJson) {
      const entities = JSON.parse(entitiesJson);
      const mounts = JSON.parse(mountsJson);
      entityMap = Object.create(null);
      entityList = [];
      instances = [];
      fixedUpdaters = [];
      updaters = [];
      worldSignals.clear();

      for (const s of entities) {
        const view = makeEntityView(s);
        entityMap[s.id] = view;
        entityList.push(view);
      }

      for (const m of mounts) {
        const def = global.__DOJO_SCRIPTS__[m.script_path];
        const ent = entityMap[m.entity_id];
        if (!def || !ent) continue;
        const props = buildProps(def.props, m.props);
        const state = def.state ? (def.state() || {}) : {};
        const log = {
          info(msg) { mutations.push({ op: 'Log', level: 'info', channel: 'script-runtime', source: m.script_path, message: String(msg), entity_id: m.entity_id, script_path: m.script_path, line: null }); },
          warn(msg) { mutations.push({ op: 'Log', level: 'warn', channel: 'script-runtime', source: m.script_path, message: String(msg), entity_id: m.entity_id, script_path: m.script_path, line: null }); },
          error(msg) { mutations.push({ op: 'Log', level: 'error', channel: 'script-runtime', source: m.script_path, message: String(msg), entity_id: m.entity_id, script_path: m.script_path, line: null }); },
        };
        const ctx = {
          entity: ent,
          world: worldApi,
          props,
          state,
          input: inputApi,
          log,
          emit(sig, payload) { ent.emit(sig, payload); },
        };
        const inst = { entity: ent, def, ctx, scriptPath: m.script_path, started: false, faulted: false };
        instances.push(inst);
        if (def.onFixedUpdate) fixedUpdaters.push(inst);
        if (def.onUpdate) updaters.push(inst);
      }
      return 'ok';
    },

    startAll() {
      mutations = [];
      for (const inst of instances) {
        if (inst.started || inst.faulted || !inst.entity.enabled) continue;
        inst.started = true;
        if (!inst.def.onStart) continue;
        try {
          inst.def.onStart(inst.ctx);
        } catch (err) {
          inst.faulted = true;
          inst.ctx.log.error('onStart fault: ' + (err && err.message ? err.message : String(err)));
        }
      }
      return JSON.stringify(mutations);
    },

    fixedUpdate(dt, elapsed, entitiesJson, inputJson, triggersJson) {
      mutations = [];
      elapsedTime = elapsed;
      currentInput = JSON.parse(inputJson);
      const entities = JSON.parse(entitiesJson);
      for (const s of entities) {
        const view = entityMap[s.id];
        if (view) view._sync(s);
      }
      const triggers = JSON.parse(triggersJson);
      for (const ev of triggers) {
        const trig = entityMap[ev.trigger_entity_id];
        const other = entityMap[ev.other_entity_id];
        if (trig) {
          const sig = ev.kind === 'enter' ? 'onTriggerEnter' : 'onTriggerExit';
          trig._emitLocal(sig, { otherEntityId: ev.other_entity_id, otherEntity: other });
        }
      }
      for (const inst of fixedUpdaters) {
        if (inst.faulted || !inst.entity.enabled) continue;
        try {
          inst.def.onFixedUpdate(inst.ctx, dt);
        } catch (err) {
          inst.faulted = true;
          inst.ctx.log.error('onFixedUpdate fault: ' + (err && err.message ? err.message : String(err)));
        }
      }
      return JSON.stringify(mutations);
    },

    update(dt, elapsed, entitiesJson, inputJson) {
      mutations = [];
      elapsedTime = elapsed;
      currentInput = JSON.parse(inputJson);
      const entities = JSON.parse(entitiesJson);
      for (const s of entities) {
        const view = entityMap[s.id];
        if (view) view._sync(s);
      }
      for (const inst of updaters) {
        if (inst.faulted || !inst.entity.enabled) continue;
        try {
          inst.def.onUpdate(inst.ctx, dt);
        } catch (err) {
          inst.faulted = true;
          inst.ctx.log.error('onUpdate fault: ' + (err && err.message ? err.message : String(err)));
        }
      }
      return JSON.stringify(mutations);
    },

    dispose() {
      for (const inst of instances) {
        if (inst.started && !inst.faulted && inst.def.onDestroy) {
          try { inst.def.onDestroy(inst.ctx); } catch (_) {}
        }
      }
      instances = [];
      fixedUpdaters = [];
      updaters = [];
      return 'ok';
    }
  };
})(globalThis);
"#;
