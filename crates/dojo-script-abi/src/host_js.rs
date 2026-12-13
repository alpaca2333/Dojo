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

  global.__DOJO_SDK__ = { defineScript, defineDataSchema, isDataSchemaDefinition, prop, signal };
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

  function makeEntityView(snap) {
    const sigBus = createSignalBus();
    const pos = { x: snap.position[0], y: snap.position[1], z: snap.position[2] };
    const quat = { x: snap.quaternion[0], y: snap.quaternion[1], z: snap.quaternion[2], w: snap.quaternion[3] };
    const scale = { x: snap.scale[0], y: snap.scale[1], z: snap.scale[2] };
    const rotDeg = [snap.rotation_deg[0], snap.rotation_deg[1], snap.rotation_deg[2]];

    const transform = {
      position: pos,
      quaternion: quat,
      scale: scale,
      setPosition(x, y, z) {
        pos.x = x; pos.y = y; pos.z = z;
        mutations.push({ op: 'SetPosition', entity_id: snap.id, x, y, z });
      },
      setPositionY(y) {
        pos.y = y;
        mutations.push({ op: 'SetPositionY', entity_id: snap.id, y });
      },
      translate(dx, dy, dz) {
        pos.x += dx; pos.y += dy; pos.z += dz;
        mutations.push({ op: 'Translate', entity_id: snap.id, dx, dy, dz });
      },
      setRotationDeg(x, y, z) {
        rotDeg[0] = x; rotDeg[1] = y; rotDeg[2] = z;
        mutations.push({ op: 'SetRotationDeg', entity_id: snap.id, x, y, z });
      },
      rotateY(rad) {
        rotDeg[1] += (rad * 180) / Math.PI;
        mutations.push({ op: 'RotateY', entity_id: snap.id, rad });
      },
      setScale(x, y, z) {
        scale.x = x; scale.y = y; scale.z = z;
        mutations.push({ op: 'SetScale', entity_id: snap.id, x, y, z });
      },
      getWorldPosition() { return { x: pos.x, y: pos.y, z: pos.z }; },
      getWorldQuaternion() { return { x: quat.x, y: quat.y, z: quat.z, w: quat.w }; },
      toDoc() {
        return {
          position: [pos.x, pos.y, pos.z],
          rotation: [rotDeg[0], rotDeg[1], rotDeg[2]],
          scale: [scale.x, scale.y, scale.z],
        };
      },
    };

    return {
      id: snap.id,
      name: snap.name,
      parentId: snap.parent_id,
      enabled: snap.enabled,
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
      includeTriggers: !!f.includeTriggers,
      includeSolid: f.includeSolid !== false,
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
        return { id: 0, assetPath, isAlive: true, setParam(){}, setIntensity(){}, setScale(){}, setPosition(){}, stop(){}, dispose(){} };
      }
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
    playCameraShake(rowName) {
      const row = dataApi.getTableRow('data/CameraShakes.dtable.json', rowName);
      if (!row) return;
      const { durationSec, frequencyHz, horizontalM, verticalM, rollDeg } = row;
      if (![durationSec, frequencyHz, horizontalM, verticalM, rollDeg].every(Number.isFinite)) return;
      mutations.push({ op: 'PlayCameraShake', preset: { durationSec, frequencyHz, horizontalM, verticalM, rollDeg } });
    },
    actions: {
      play() { return 0; },
      stop() {},
      setPlayRate() {},
      getStatus() { return null; },
      startCustomMove() {},
      setSpaceJumpEnabled() {},
      applyEntityImpulse() {},
      spawnDynamicSphere() { return null; },
      destroyDynamicEntity() {},
      setTimeScale() {},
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
