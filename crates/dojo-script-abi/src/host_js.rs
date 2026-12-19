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
  let currentInput = {
    move_x: 0,
    move_y: 0,
    keys_down: [],
    keys_pressed: [],
    camera_yaw: Math.PI,
    aim_world_pos: null,
    action_state: null,
  };
  let currentActionState = null;
  let nextVfxId = 1;
  let activeVfxCount = 0;
  let nextActionId = 1;
  let nextEntityAnimPlayId = 1;
  let nextDynamicEntityId = 1;
  let preloadedModels = Object.create(null);

  // Native PIE Player Combat HUD accumulator (matches BrowserPieScripts + PiePlayerHudStore)
  let hudHealth = null;
  let hudShield = null;
  let hudResource = null;
  let hudSkills = [];
  let hudDamageIndicators = [];
  let nextDamageIndicatorId = 1;
  let hudDirty = false;
  let hudLastFlushTime = -10;
  let hudLastSerialized = '';

  function pushRuntimeCmd(command) {
    mutations.push({ op: 'RuntimeCommand', command });
  }

  function normAssetPath(raw) {
    return String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^assets\//i, '');
  }

  function toVec3Tuple(v, fb) {
    if (!v) return fb || [0, 0, 0];
    if (Array.isArray(v)) return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
    return [Number(v.x) || 0, Number(v.y) || 0, Number(v.z) || 0];
  }

  function toQuatTuple(q, fb) {
    if (!q) return fb || [0, 0, 0, 1];
    if (Array.isArray(q)) {
      return [Number(q[0]) || 0, Number(q[1]) || 0, Number(q[2]) || 0, q[3] === undefined ? 1 : Number(q[3]) || 0];
    }
    return [Number(q.x) || 0, Number(q.y) || 0, Number(q.z) || 0, q.w === undefined ? 1 : Number(q.w) || 0];
  }

  function computeScreenDirDeg(playerPos, srcPos, camYaw) {
    const dx = srcPos.x - playerPos.x;
    const dz = srcPos.z - playerPos.z;
    if (dx * dx + dz * dz < 1e-6) return null;
    const fwdX = -Math.sin(camYaw);
    const fwdZ = -Math.cos(camYaw);
    const rightX = Math.cos(camYaw);
    const rightZ = -Math.sin(camYaw);
    const f = dx * fwdX + dz * fwdZ;
    const r = dx * rightX + dz * rightZ;
    return (Math.atan2(r, f) * 180) / Math.PI;
  }

  function flushNativeHud(force) {
    const now = elapsedTime;
    let hasInd = false;
    if (hudDamageIndicators.length > 0) {
      const kept = [];
      for (let i = 0; i < hudDamageIndicators.length; i++) {
        const rec = hudDamageIndicators[i];
        if (now - rec.createdAtSec < rec.durationSec) kept.push(rec);
      }
      hudDamageIndicators = kept;
      hasInd = kept.length > 0;
    }
    if (!force && !hudDirty && !hasInd) return;
    if (!force && !hudDirty && now - hudLastFlushTime < 0.03) return;
    hudDirty = false;
    hudLastFlushTime = now;

    const playerEnt = entityList.find((e) => e.enabled && e.hasTag('player')) || null;
    const playerPos = playerEnt ? playerEnt.transform.getWorldPosition() : { x: 0, y: 0, z: 0 };
    const camYaw = typeof currentInput.camera_yaw === 'number' ? currentInput.camera_yaw : Math.PI;
    const indicators = [];
    for (let i = 0; i < hudDamageIndicators.length; i++) {
      const rec = hudDamageIndicators[i];
      let srcPos = null;
      if (rec.sourceEntityId && entityMap[rec.sourceEntityId]) {
        srcPos = entityMap[rec.sourceEntityId].transform.getWorldPosition();
      } else if (rec.hasFallbackPos) {
        srcPos = { x: rec.fallbackX, y: playerPos.y, z: rec.fallbackZ };
      }
      const angle = srcPos ? computeScreenDirDeg(playerPos, srcPos, camYaw) : null;
      indicators.push({
        id: rec.id,
        angleDeg: angle === null ? 0 : angle,
        ageSec: Math.max(0, now - rec.createdAtSec),
        durationSec: rec.durationSec,
        intensity: rec.intensity,
        hitCount: rec.hitCount,
        isOmnidirectional: angle === null,
      });
    }

    const active = Boolean(hudHealth || hudShield || hudSkills.length > 0 || indicators.length > 0);
    const hudDoc = {
      active,
      elapsedTime: Math.round(now * 30) / 30,
      health: hudHealth,
      shield: hudShield,
      resource: hudResource,
      skills: hudSkills,
      damageIndicators: indicators,
    };
    const serialized = JSON.stringify(hudDoc);
    if (!force && serialized === hudLastSerialized) return;
    hudLastSerialized = serialized;
    pushRuntimeCmd({ type: 'SetPiePlayerHud', runId: 0, hud: hudDoc });
  }

  const inputApi = {
    isKeyDown(code) { return currentInput.keys_down.indexOf(code) >= 0; },
    wasKeyPressed(code) { return currentInput.keys_pressed.indexOf(code) >= 0; },
    getMoveAxis() { return { x: currentInput.move_x || 0, y: currentInput.move_y || 0 }; },
    getAimWorldPosition() {
      const a = currentInput.aim_world_pos;
      return Array.isArray(a) && a.length >= 3 ? { x: a[0], y: a[1], z: a[2] } : null;
    },
    getCameraYaw() {
      return typeof currentInput.camera_yaw === 'number' && Number.isFinite(currentInput.camera_yaw)
        ? currentInput.camera_yaw
        : Math.PI;
    },
  };

  function eulerXYZDegToQuat(xDeg, yDeg, zDeg) {
    const d2r = Math.PI / 180;
    const hx = (Number(xDeg) || 0) * d2r * 0.5;
    const hy = (Number(yDeg) || 0) * d2r * 0.5;
    const hz = (Number(zDeg) || 0) * d2r * 0.5;
    const cx = Math.cos(hx), sx = Math.sin(hx);
    const cy = Math.cos(hy), sy = Math.sin(hy);
    const cz = Math.cos(hz), sz = Math.sin(hz);
    return {
      x: sx * cy * cz + cx * sy * sz,
      y: cx * sy * cz - sx * cy * sz,
      z: cx * cy * sz + sx * sy * cz,
      w: cx * cy * cz - sx * sy * sz,
    };
  }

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
        const q = eulerXYZDegToQuat(x, y, z);
        quat.x = q.x; quat.y = q.y; quat.z = q.z; quat.w = q.w;
        mutations.push({ op: 'SetRotationDeg', entity_id: snap.id, x, y, z });
      },
      rotateY(rad) {
        if (!checkMovable('rotateY')) return;
        rotDeg[1] += (rad * 180) / Math.PI;
        const q = eulerXYZDegToQuat(rotDeg[0], rotDeg[1], rotDeg[2]);
        quat.x = q.x; quat.y = q.y; quat.z = q.z; quat.w = q.w;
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
      components: Array.isArray(snap.components) ? snap.components : [],
      getComponent(type) {
        for (let i = 0; i < this.components.length; i++) {
          if (this.components[i] && this.components[i].type === type) return this.components[i];
        }
        return undefined;
      },
      getComponents(type) {
        const out = [];
        for (let i = 0; i < this.components.length; i++) {
          if (this.components[i] && this.components[i].type === type) out.push(this.components[i]);
        }
        return out;
      },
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

  const _sfScratchBuf = new ArrayBuffer(4);
  const _sfScratchF32 = new Float32Array(_sfScratchBuf);
  const _sfScratchU32 = new Uint32Array(_sfScratchBuf);

  function sfBitsToF32(bits) {
    _sfScratchU32[0] = bits >>> 0;
    return _sfScratchF32[0];
  }

  function sfF32ToBits(val) {
    _sfScratchF32[0] = val;
    return _sfScratchU32[0] >>> 0;
  }

  const surfaceFieldApi = {
    configure(cellSize) {
      if (typeof cellSize !== 'number' || !Number.isFinite(cellSize) || cellSize <= 0) return;
      mutations.push({ op: 'SurfaceConfigure', cell_size: cellSize });
    },
    sampleGroundBatch(inOutWords, count) {
      if (!inOutWords || typeof count !== 'number' || count <= 0) return 0;
      const n = Math.min(count | 0, Math.floor((inOutWords.length || 0) / 4));
      if (n <= 0) return 0;
      const hasPhys = typeof global.__dojoHasPhysics === 'function'
        ? !!global.__dojoHasPhysics()
        : typeof global.__dojoPhysicsQuery === 'function';
      if (!hasPhys) {
        for (let i = 0; i < n; i++) {
          const base = i * 4;
          const refYBits = inOutWords[base + 1] >>> 0;
          inOutWords[base] = refYBits;
          inOutWords[base + 1] = 0;
          inOutWords[base + 2] = 0;
          inOutWords[base + 3] = 0;
        }
        return 0;
      }
      for (let i = 0; i < n; i++) {
        const base = i * 4;
        const x = sfBitsToF32(inOutWords[base]);
        const refY = sfBitsToF32(inOutWords[base + 1]);
        const z = sfBitsToF32(inOutWords[base + 2]);
        const rawMaxStep = sfBitsToF32(inOutWords[base + 3]);
        const maxStep = Math.max(0.4, Math.min(8.0, Number.isFinite(rawMaxStep) ? rawMaxStep : 1.0));
        const rayOriginY = refY + Math.min(maxStep, 2.2);
        const maxDist = maxStep * 2.0 + 1.0;
        const hits = runPhysicsQuery({
          op: 'raycast',
          origin: { x, y: rayOriginY, z },
          direction: { x: 0, y: -1, z: 0 },
          maxDistance: maxDist,
          filter: {
            excludeEntityIds: [],
            includeEntityIds: [],
            requiredTags: [],
            anyTags: [],
            excludeTags: [],
            channels: ['worldStatic'],
            includeTriggers: false,
            includeSolid: true,
            includeStatic: true,
            includeMovable: false,
            maxHits: 1,
          },
        });
        const hit = hits.length > 0 ? hits[0] : null;
        if (hit && hit.point && hit.normal && Math.abs(hit.point.y - refY) <= maxStep && hit.normal.y >= 0.35) {
          inOutWords[base] = sfF32ToBits(hit.point.y);
          inOutWords[base + 1] = sfF32ToBits(hit.normal.x);
          inOutWords[base + 2] = sfF32ToBits(hit.normal.z);
          inOutWords[base + 3] = 1;
        } else {
          inOutWords[base] = sfF32ToBits(refY);
          inOutWords[base + 1] = 0;
          inOutWords[base + 2] = 0;
          inOutWords[base + 3] = 0;
        }
      }
      return n;
    },
    commitCellDeltas(words, count) {
      if (!words || typeof count !== 'number' || count <= 0) return;
      const n = Math.min(count | 0, Math.floor((words.length || 0) / 4));
      if (n <= 0) return;
      const len = n * 4;
      const out = new Array(len);
      for (let i = 0; i < len; i++) out[i] = words[i] >>> 0;
      mutations.push({ op: 'SurfaceCommitDeltas', words: out });
    },
    commitBursts(words, count) {
      if (!words || typeof count !== 'number' || count <= 0) return;
      const n = Math.min(count | 0, Math.floor((words.length || 0) / 8));
      if (n <= 0) return;
      const len = n * 8;
      const out = new Array(len);
      for (let i = 0; i < len; i++) out[i] = words[i] >>> 0;
      mutations.push({ op: 'SurfaceCommitBursts', words: out });
    },
    clear() {
      mutations.push({ op: 'SurfaceClear' });
    },
  };

  const uiListeners = new Set();
  let lastUiPointer = { x: 0, y: 0, viewportW: 1280, viewportH: 720 };
  let lastUiInputCaptured = false;
  let lastUiTouchLayout = false;

  const uiApi = {
    setLayer(layer) {
      if (layer && typeof layer.layerId === 'string') {
        mutations.push({ op: 'SetScriptUiLayer', layer });
      }
    },
    removeLayer(layerId) {
      if (typeof layerId === 'string' && layerId.length > 0) {
        mutations.push({ op: 'RemoveScriptUiLayer', layer_id: layerId });
      }
    },
    onEvent(handler) {
      if (typeof handler !== 'function') return () => {};
      uiListeners.add(handler);
      return () => uiListeners.delete(handler);
    },
    getPointer() { return lastUiPointer; },
    isInputCaptured() { return lastUiInputCaptured; },
    isTouchLayout() { return lastUiTouchLayout; },
  };

  const hudApi = {
    setHealth(h) {
      if (!h) return;
      const prevDamageTime = hudHealth ? hudHealth.lastDamageTime : -10;
      const prevDamageAmt = hudHealth ? hudHealth.lastDamageAmount : 0;
      const dmgAmt = typeof h.lastDamageAmount === 'number' ? h.lastDamageAmount : 0;
      hudHealth = {
        current: Number(h.current) || 0,
        max: Math.max(1, Number(h.max) || 1),
        ratio: Number(h.ratio) || 0,
        isDead: Boolean(h.isDead),
        lastDamageTime: h.damaged && dmgAmt > 0 ? elapsedTime : prevDamageTime,
        lastDamageAmount: h.damaged && dmgAmt > 0 ? dmgAmt : prevDamageAmt,
        respawnRemaining: Number(h.respawnRemaining) || 0,
      };
      hudDirty = true;
    },
    setShield(s) {
      if (!s) {
        if (hudShield !== null) {
          hudShield = null;
          hudDirty = true;
        }
        return;
      }
      hudShield = {
        current: Number(s.current) || 0,
        max: Math.max(0, Number(s.max) || 0),
        ratio: Number(s.ratio) || 0,
        regenerating: Boolean(s.regenerating),
        regenDelayRemaining: Number(s.regenDelayRemaining) || 0,
        regenDelayTotal: Number(s.regenDelayTotal) || 0,
        lastHitTime: typeof s.lastHitTime === 'number' ? s.lastHitTime : -10,
      };
      hudDirty = true;
    },
    setResources(r) {
      if (!r) return;
      hudResource = {
        mana: Number(r.mana) || 0,
        maxMana: Math.max(1, Number(r.maxMana) || 1),
      };
      hudDirty = true;
    },
    setSkills(list) {
      if (!Array.isArray(list)) return;
      hudSkills = list.map((s) => ({
        slot: String(s.slot || ''),
        keyLabel: String(s.keyLabel || ''),
        rowName: String(s.rowName || ''),
        displayName: String(s.displayName || ''),
        iconId: String(s.iconId || ''),
        cooldownRemaining: Math.round((Number(s.cooldownRemaining) || 0) * 30) / 30,
        cooldownTotal: Number(s.cooldownTotal) || 0,
        manaCost: Number(s.manaCost) || 0,
        canAfford: s.canAfford !== false,
        active: Boolean(s.active),
        pressed: Boolean(s.pressed),
        stacks: Number(s.stacks) || 0,
        isUltimate: Boolean(s.isUltimate),
        accentColor: s.accentColor || '#70b8ff',
      }));
      hudDirty = true;
    },
    reportDamage(ev) {
      if (!ev) return;
      const amt = Math.max(0, Number(ev.amount) || 0);
      const maxHp = Math.max(1, Number(ev.maxHealth) || (hudHealth ? hudHealth.max : 100));
      const intensity = Math.max(0.25, Math.min(1.0, amt / (maxHp * 0.35)));
      const dur = typeof ev.durationSec === 'number' && ev.durationSec > 0 ? ev.durationSec : 1.25;
      const srcPos = ev.sourcePosition || ev.hitPoint || null;
      const existing = ev.sourceEntityId
        ? hudDamageIndicators.find((r) => r.sourceEntityId === ev.sourceEntityId)
        : null;
      if (existing) {
        existing.createdAtSec = elapsedTime;
        existing.durationSec = dur;
        existing.intensity = Math.max(existing.intensity, intensity);
        existing.hitCount += 1;
        if (srcPos) {
          existing.fallbackX = srcPos.x;
          existing.fallbackZ = srcPos.z;
          existing.hasFallbackPos = true;
        }
      } else {
        if (hudDamageIndicators.length >= 5) hudDamageIndicators.shift();
        hudDamageIndicators.push({
          id: nextDamageIndicatorId++,
          sourceEntityId: ev.sourceEntityId || null,
          fallbackX: srcPos ? srcPos.x : 0,
          fallbackZ: srcPos ? srcPos.z : 0,
          hasFallbackPos: Boolean(srcPos),
          createdAtSec: elapsedTime,
          durationSec: dur,
          intensity,
          hitCount: 1,
        });
      }
      hudDirty = true;
    },
  };

  function registerDynamicEntityView(id, name, pos, scale, tags) {
    if (entityMap[id]) {
      const old = entityMap[id];
      const idx = entityList.indexOf(old);
      if (idx >= 0) entityList.splice(idx, 1);
    }
    const view = makeEntityView({
      id,
      name: name || id,
      parent_id: null,
      enabled: true,
      mobility: 'movable',
      tags: Array.isArray(tags) ? tags.slice() : [],
      position: pos,
      rotation_deg: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      scale: scale || [1, 1, 1],
      components: [],
    });
    entityMap[id] = view;
    entityList.push(view);
    return view;
  }

  function queryBoneWorldPoseNative(entityId, boneName, offset) {
    if (!entityId || !boneName || typeof global.__dojoBonePoseQuery !== 'function') return null;
    try {
      const off = offset ? toVec3Tuple(offset) : null;
      const raw = global.__dojoBonePoseQuery(
        String(entityId),
        String(boneName),
        off ? off[0] : 0,
        off ? off[1] : 0,
        off ? off[2] : 0,
        Boolean(off),
      );
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }

  const worldApi = {
    get elapsedTime() { return elapsedTime; },
    signals: worldSignals,
    vfx: {
      get activeCount() { return activeVfxCount; },
      spawn(assetPath, options) {
        const vfxId = nextVfxId++;
        const cleanPath = normAssetPath(assetPath);
        let alive = true;
        activeVfxCount += 1;
        const opts = options || {};
        pushRuntimeCmd({
          type: 'SpawnPieVfx',
          runId: 0,
          vfxId,
          assetPath: cleanPath,
          position: toVec3Tuple(opts.position),
          rotationDeg: opts.rotationDeg ? toVec3Tuple(opts.rotationDeg) : [0, 0, 0],
          scale: typeof opts.scale === 'number' ? opts.scale : 1,
          intensity: typeof opts.intensity === 'number' ? opts.intensity : 1,
          looping: opts.loop === undefined ? null : Boolean(opts.loop),
          playbackSpeed: typeof opts.playbackSpeed === 'number' ? opts.playbackSpeed : 1,
          seed: typeof opts.seed === 'number' ? (opts.seed >>> 0) : 1337,
          autoDestroy: opts.autoDestroy !== false,
          parentEntityId: opts.parentEntityId || null,
          boneName: opts.boneName || null,
          offset: opts.offset ? toVec3Tuple(opts.offset) : [0, 0, 0],
          params: opts.params || null,
        });
        function stopInternal(graceful) {
          if (!alive) return;
          alive = false;
          activeVfxCount = Math.max(0, activeVfxCount - 1);
          pushRuntimeCmd({ type: 'StopPieVfx', runId: 0, vfxId, graceful: Boolean(graceful) });
        }
        return {
          id: vfxId,
          assetPath: cleanPath,
          get isAlive() { return alive; },
          setParam(name, value) {
            if (!alive || !name) return;
            const p = {};
            p[name] = value;
            pushRuntimeCmd({ type: 'UpdatePieVfx', runId: 0, vfxId, params: p });
          },
          setIntensity(intensity) {
            if (!alive) return;
            pushRuntimeCmd({ type: 'UpdatePieVfx', runId: 0, vfxId, intensity });
          },
          setScale(scale) {
            if (!alive) return;
            pushRuntimeCmd({ type: 'UpdatePieVfx', runId: 0, vfxId, scale });
          },
          setPosition(x, y, z) {
            if (!alive) return;
            pushRuntimeCmd({ type: 'UpdatePieVfx', runId: 0, vfxId, position: [x, y, z] });
          },
          setRotationDeg(x, y, z) {
            if (!alive) return;
            pushRuntimeCmd({ type: 'UpdatePieVfx', runId: 0, vfxId, rotationDeg: [x, y, z] });
          },
          stop(stopOpts) { stopInternal(stopOpts && stopOpts.graceful !== undefined ? stopOpts.graceful : true); },
          dispose() { stopInternal(false); },
        };
      },
    },
    anim: {
      play(entityId, opts) {
        if (!entityId || !opts || !opts.clipPath) return 0;
        const playId = nextEntityAnimPlayId++;
        pushRuntimeCmd({
          type: 'PlayPieEntityAnim',
          runId: 0,
          entityId: String(entityId),
          playId,
          clipPath: normAssetPath(opts.clipPath),
          looping: Boolean(opts.loop),
          playRate: typeof opts.playRate === 'number' ? opts.playRate : 1,
          blendIn: typeof opts.blendIn === 'number' ? opts.blendIn : 0.12,
          startTime: typeof opts.startTime === 'number' ? opts.startTime : 0,
          holdEnd: Boolean(opts.holdEnd),
        });
        return playId;
      },
      stop(entityId, blendOut) {
        if (!entityId) return;
        pushRuntimeCmd({
          type: 'StopPieEntityAnim',
          runId: 0,
          entityId: String(entityId),
          blendOut: typeof blendOut === 'number' ? blendOut : 0.15,
        });
      },
      setPlayRate(entityId, playRate) {
        if (!entityId) return;
        pushRuntimeCmd({
          type: 'SetPieEntityAnimRate',
          runId: 0,
          entityId: String(entityId),
          playRate: Number(playRate) || 1,
        });
      },
      getBoneWorldPose(entityId, boneName, offset) {
        return queryBoneWorldPoseNative(entityId, boneName, offset);
      },
      getBoneWorldPosition(entityId, boneName, offset) {
        const pose = queryBoneWorldPoseNative(entityId, boneName, offset);
        return pose ? pose.position : null;
      },
    },
    get physics() {
      if (typeof global.__dojoHasPhysics === 'function') {
        return global.__dojoHasPhysics() ? physicsApi : null;
      }
      return typeof global.__dojoPhysicsQuery === 'function' ? physicsApi : null;
    },
    data: dataApi,
    surfaceField: surfaceFieldApi,
    ui: uiApi,
    hud: hudApi,
    setMeshOverlay(entity, selection) {
      if (entity && entity.id && selection) mutations.push({ op: 'SetMeshOverlay', entity_id: entity.id, selection });
    },
    setMeshOverlayParams(entity, params) {
      if (entity && entity.id && params) mutations.push({ op: 'SetMeshOverlayParams', entity_id: entity.id, params });
    },
    setEntityPresentation(entityId, opts) {
      if (!entityId || !opts) return;
      pushRuntimeCmd({
        type: 'SetPieEntityPresentation',
        runId: 0,
        entityId: String(entityId),
        visible: Boolean(opts.visible),
        physicsEnabled: Boolean(opts.physicsEnabled),
      });
    },
    setHealthBar(entityId, fraction, height) {
      if (!entityId) return;
      pushRuntimeCmd({
        type: 'SetPieHealthBar',
        runId: 0,
        entityId: String(entityId),
        fraction: Number(fraction) || 0,
        height: Number(height) || 0,
      });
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
      play(opts) {
        if (!opts || !opts.clipPath) return 0;
        const actionId = nextActionId++;
        const cleanClipPath = normAssetPath(opts.clipPath);
        currentActionState = {
          actionId,
          time: 0,
          duration: 1,
          active: true,
          finished: false,
        };
        pushRuntimeCmd({
          type: 'PlayPiePlayerAction',
          runId: 0,
          actionId,
          clipPath: cleanClipPath,
          playRate: typeof opts.playRate === 'number' ? opts.playRate : 1,
          blendIn: typeof opts.blendIn === 'number' ? opts.blendIn : 0.08,
          blendOut: typeof opts.blendOut === 'number' ? opts.blendOut : 0.15,
          useRootMotion: opts.useRootMotion !== false,
          lockMovement: opts.lockMovement !== false,
          targetYawRad: opts.targetYawRad === undefined ? null : opts.targetYawRad,
          turnSpeedDeg: typeof opts.turnSpeedDeg === 'number' ? opts.turnSpeedDeg : 3000,
          segments: Array.isArray(opts.segments)
            ? opts.segments.map((s) => ({
                startTime: Number(s.startTime) || 0,
                endTime: Number(s.endTime) || 0,
                playRate: typeof s.playRate === 'number' ? s.playRate : 1,
              }))
            : [],
          maxDuration: opts.maxDuration === undefined ? null : opts.maxDuration,
        });
        return actionId;
      },
      stop(actionId, blendOut) {
        pushRuntimeCmd({
          type: 'StopPiePlayerAction',
          runId: 0,
          actionId: actionId === undefined ? null : actionId,
          blendOut: typeof blendOut === 'number' ? blendOut : 0.12,
        });
      },
      setPlayRate(actionId, playRate) {
        pushRuntimeCmd({
          type: 'SetPiePlayerActionRate',
          runId: 0,
          actionId,
          playRate: Number(playRate) || 1,
        });
      },
      setRootMotion(actionId, enabled) {
        pushRuntimeCmd({
          type: 'SetPiePlayerActionRootMotion',
          runId: 0,
          actionId,
          useRootMotion: Boolean(enabled),
        });
      },
      getStatus() {
        return currentActionState;
      },
      startCustomMove(opts) {
        if (!opts) return;
        pushRuntimeCmd({
          type: 'StartPiePlayerCustomMove',
          runId: 0,
          distance: Number(opts.distance) || 0,
          duration: Number(opts.duration) || 0,
          yawRad: opts.yawRad === undefined ? null : opts.yawRad,
          useEaseOutCurve: opts.useEaseOutCurve !== false,
        });
      },
      setSpaceJumpEnabled(enabled) {
        pushRuntimeCmd({
          type: 'SetPieSpaceJumpEnabled',
          runId: 0,
          enabled: Boolean(enabled),
        });
      },
      applyEntityImpulse(entityId, displacement, durationSec) {
        if (!entityId || !displacement) return;
        pushRuntimeCmd({
          type: 'ApplyPieEntityImpulse',
          runId: 0,
          entityId: String(entityId),
          displacement: toVec3Tuple(displacement),
          duration: typeof durationSec === 'number' ? durationSec : 0,
        });
      },
      preloadModel(modelPath) {
        const clean = normAssetPath(modelPath);
        if (!clean || preloadedModels[clean]) return;
        preloadedModels[clean] = true;
        pushRuntimeCmd({ type: 'PreloadPieModel', runId: 0, modelPath: clean });
      },
      spawnDynamicSphere(opts) {
        if (!opts) return null;
        const id = opts.id || ('__pie_dyn_' + (nextDynamicEntityId++));
        const pos = toVec3Tuple(opts.position);
        const vel = toVec3Tuple(opts.velocity);
        const view = registerDynamicEntityView(id, opts.name || id, pos, [1, 1, 1], opts.tags || ['projectile']);
        pushRuntimeCmd({
          type: 'SpawnPieDynamicSphere',
          runId: 0,
          entityId: id,
          position: pos,
          velocity: vel,
          radius: typeof opts.radius === 'number' ? opts.radius : 0.6,
          angularDamping: typeof opts.angularDamping === 'number' ? opts.angularDamping : 8,
          linearDamping: typeof opts.linearDamping === 'number' ? opts.linearDamping : 0,
          gravityScale: typeof opts.gravityScale === 'number' ? opts.gravityScale : 1,
          lockRotations: Boolean(opts.lockRotations),
          color: opts.color || null,
          visible: Boolean(opts.visible),
        });
        return view;
      },
      spawnDynamicModel(opts) {
        if (!opts || !opts.modelPath) return null;
        const cleanModel = normAssetPath(opts.modelPath);
        if (!cleanModel) return null;
        const id = opts.id || ('__pie_dyn_' + (nextDynamicEntityId++));
        const pos = toVec3Tuple(opts.position);
        const rot = toQuatTuple(opts.rotation);
        const scale = toVec3Tuple(opts.scale, [1, 1, 1]);
        const vel = toVec3Tuple(opts.velocity);
        const angVel = toVec3Tuple(opts.angularVelocity);
        const colliderSize = toVec3Tuple(opts.colliderSize, [0.3, 0.3, 0.3]);
        const colliderOffset = toVec3Tuple(opts.colliderOffset);
        const view = registerDynamicEntityView(id, opts.name || id, pos, scale, opts.tags || ['debris']);
        preloadedModels[cleanModel] = true;
        pushRuntimeCmd({
          type: 'SpawnPieDynamicModel',
          runId: 0,
          entityId: id,
          modelPath: cleanModel,
          position: pos,
          rotation: rot,
          scale,
          velocity: vel,
          angularVelocity: angVel,
          colliderSize,
          colliderOffset,
          mass: typeof opts.mass === 'number' ? opts.mass : 3.0,
          friction: typeof opts.friction === 'number' ? opts.friction : 0.72,
          restitution: typeof opts.restitution === 'number' ? opts.restitution : 0.25,
          linearDamping: typeof opts.linearDamping === 'number' ? opts.linearDamping : 0.15,
          angularDamping: typeof opts.angularDamping === 'number' ? opts.angularDamping : 0.6,
          gravityScale: typeof opts.gravityScale === 'number' ? opts.gravityScale : 1.0,
          worldOnlyCollision: opts.worldOnlyCollision !== false,
          castShadow: opts.castShadow !== false,
          receiveShadow: opts.receiveShadow !== false,
          visible: opts.visible !== false,
          materialOverrides: Array.isArray(opts.materialOverrides)
            ? opts.materialOverrides.map((ov) => ({
                slot: String(ov.slot || ''),
                material: normAssetPath(ov.material),
              }))
            : [],
        });
        return view;
      },
      destroyDynamicEntity(entityId) {
        if (!entityId) return;
        pushRuntimeCmd({ type: 'DestroyPieDynamicEntity', runId: 0, entityId: String(entityId) });
        const view = entityMap[entityId];
        if (view) {
          delete entityMap[entityId];
          const idx = entityList.indexOf(view);
          if (idx >= 0) entityList.splice(idx, 1);
        }
      },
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
      flushNativeHud(false);
      return JSON.stringify(mutations);
    },

    fixedUpdate(dt, elapsed, entitiesJson, inputJson, triggersJson) {
      mutations = [];
      elapsedTime = elapsed;
      currentInput = JSON.parse(inputJson);
      currentActionState = currentInput.action_state || null;
      if (Array.isArray(currentInput.ui_pointer) && currentInput.ui_pointer.length >= 4) {
        lastUiPointer = {
          x: currentInput.ui_pointer[0],
          y: currentInput.ui_pointer[1],
          viewportW: currentInput.ui_pointer[2],
          viewportH: currentInput.ui_pointer[3],
        };
      }
      lastUiInputCaptured = Boolean(currentInput.ui_input_captured);
      lastUiTouchLayout = Boolean(currentInput.ui_touch_layout);
      if (Array.isArray(currentInput.ui_events) && currentInput.ui_events.length > 0) {
        for (const ev of currentInput.ui_events) {
          for (const fn of uiListeners) {
            try { fn(ev); } catch (_) {}
          }
        }
      }
      const entities = JSON.parse(entitiesJson);
      for (const s of entities) {
        const view = entityMap[s.id];
        if (view) view._sync(s);
      }
      if (Array.isArray(currentInput.dynamic_entities)) {
        for (const dyn of currentInput.dynamic_entities) {
          const view = entityMap[dyn.entityId];
          if (view && dyn.transform) {
            const p = dyn.transform.position || [0, 0, 0];
            const r = dyn.transform.rotation || [0, 0, 0];
            const sc = dyn.transform.scale || [1, 1, 1];
            view.transform.position.x = p[0];
            view.transform.position.y = p[1];
            view.transform.position.z = p[2];
            view.transform.scale.x = sc[0];
            view.transform.scale.y = sc[1];
            view.transform.scale.z = sc[2];
            if (Array.isArray(dyn.quaternion) && dyn.quaternion.length >= 4) {
              view.transform.quaternion.x = dyn.quaternion[0];
              view.transform.quaternion.y = dyn.quaternion[1];
              view.transform.quaternion.z = dyn.quaternion[2];
              view.transform.quaternion.w = dyn.quaternion[3];
            } else {
              const q = eulerXYZDegToQuat(r[0], r[1], r[2]);
              view.transform.quaternion.x = q.x;
              view.transform.quaternion.y = q.y;
              view.transform.quaternion.z = q.z;
              view.transform.quaternion.w = q.w;
            }
          }
        }
      }
      if (Array.isArray(currentInput.entity_anim_events)) {
        for (const aev of currentInput.entity_anim_events) {
          const ent = entityMap[aev.entityId];
          if (!ent || !ent.enabled) continue;
          if (aev.kind === 'notify') {
            ent._emitLocal('anim:notify', {
              playId: aev.playId,
              notifyType: aev.notifyType || '',
              label: aev.label,
              payload: aev.payload,
              time: aev.time,
            });
          } else if (aev.kind === 'finished') {
            ent._emitLocal('anim:finished', {
              playId: aev.playId,
              time: aev.time,
            });
          } else if (aev.kind === 'unselectableChanged') {
            ent._emitLocal('anim:unselectableChanged', {
              playId: aev.playId,
              unselectable: Boolean(aev.unselectable),
            });
          }
        }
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
      flushNativeHud(false);
      return JSON.stringify(mutations);
    },

    update(dt, elapsed, entitiesJson, inputJson) {
      mutations = [];
      elapsedTime = elapsed;
      currentInput = JSON.parse(inputJson);
      if (Array.isArray(currentInput.ui_pointer) && currentInput.ui_pointer.length >= 4) {
        lastUiPointer = {
          x: currentInput.ui_pointer[0],
          y: currentInput.ui_pointer[1],
          viewportW: currentInput.ui_pointer[2],
          viewportH: currentInput.ui_pointer[3],
        };
      }
      lastUiInputCaptured = Boolean(currentInput.ui_input_captured);
      lastUiTouchLayout = Boolean(currentInput.ui_touch_layout);
      if (Array.isArray(currentInput.ui_events) && currentInput.ui_events.length > 0) {
        for (const ev of currentInput.ui_events) {
          for (const fn of uiListeners) {
            try { fn(ev); } catch (_) {}
          }
        }
      }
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
