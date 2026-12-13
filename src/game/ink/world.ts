import * as T from 'three';
import { createHero } from './hero';
import { createFoe } from './foes';
import { createTemple } from './temple';
import type { Run, Actor } from './combat';
import { hues } from './content';
import { colors } from './runes';
const { PI, cos, sin, min, max } = Math,
  TAU = 2 * PI;
const X = (x: number) => (x - 720) / 34,
  Z = (y: number) => (y - 441) / 34;
const white = '#fff6d7',
  red = '#ff3926';
// One instanced batch per silhouette. All paths, tells, impacts and projectiles occupy world space.
function effects(scene: T.Scene) {
  const tmp = new T.Object3D(),
    col = new T.Color();
  function batch(geometry: T.BufferGeometry, n: number, opacity = 1, light = true) {
    const m = new T.InstancedMesh(
      geometry,
      new T.MeshBasicMaterial({
        transparent: true,
        opacity,
        depthWrite: false,
        side: T.DoubleSide,
        blending: light ? T.AdditiveBlending : T.NormalBlending,
      }),
      n,
    );
    m.instanceMatrix.setUsage(T.DynamicDrawUsage);
    m.frustumCulled = false;
    m.renderOrder = light ? 5 : 2;
    scene.add(m);
    return m;
  }
  const disk = new T.CircleGeometry(1, 48).rotateX(-PI / 2),
    cube = new T.BoxGeometry(),
    ball = new T.IcosahedronGeometry(1, 1);
  const glow = batch(disk, 256, 0.22),
    shadow = batch(disk, 64, 0.39, false),
    band = batch(new T.RingGeometry(0.953, 1, 64).rotateX(-PI / 2), 256, 0.91),
    orb = batch(ball, 256),
    bars = batch(cube, 2600),
    wash = batch(cube, 170, 0.23),
    body = batch(ball, 160, 1, false);
  // Soft additive falloff preserves colour on bright stone; a hard core stays readable.
  const pixels = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < 4096; i++) {
    const v = max(0, 1 - Math.hypot((i % 64) - 31.5, Math.floor(i / 64) - 31.5) / 32);
    pixels.set([255, 255, 255, Math.round(255 * v * v)], 4 * i);
  }
  const falloff = new T.DataTexture(pixels, 64, 64);
  falloff.magFilter = T.LinearFilter;
  falloff.needsUpdate = true;
  const flares = batch(new T.PlaneGeometry(1, 1).rotateX(-0.64), 680, 0.72),
    dust = batch(new T.OctahedronGeometry(), 620, 0.92);
  for (const m of [flares, shadow, glow])
    if (m.material instanceof T.MeshBasicMaterial) {
      m.material.map = falloff;
      m.material.opacity = m === shadow ? 0.95 : m === glow ? 0.7 : 0.8;
    }
  if (band.material instanceof T.MeshBasicMaterial) band.material.opacity = 0.69;
  const all = [glow, shadow, band, orb, bars, wash, body, flares, dust];
  function put(
    m: T.InstancedMesh,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: string,
    a = 0,
    tilt = 0,
  ) {
    if (m.count >= m.instanceMatrix.count) return;
    tmp.position.set(x, y, z);
    tmp.rotation.set(0, -a, tilt, 'YXZ');
    tmp.scale.set(w, h, d);
    tmp.updateMatrix();
    m.setMatrixAt(m.count, tmp.matrix);
    m.setColorAt(m.count++, col.set(color));
  }
  function circle(x: number, z: number, r: number, color: string, y = 0.093) {
    put(band, x, y, z, r, 1, r, color);
  }
  function beam(
    x: number,
    y: number,
    z: number,
    X: number,
    Y: number,
    Z: number,
    w: number,
    color: string,
  ) {
    const dx = X - x,
      dz = Z - z,
      dy = Y - y;
    put(
      bars,
      (x + X) / 2,
      (y + Y) / 2,
      (z + Z) / 2,
      Math.hypot(dx, dz, dy),
      w,
      w,
      color,
      Math.atan2(dz, dx),
      Math.atan2(dy, Math.hypot(dx, dz)),
    );
  }
  function arc(
    x: number,
    z: number,
    r: number,
    a: number,
    span: number,
    col: string,
    width: number,
    h: number,
  ) {
    let px = x + r * cos(a),
      pz = z + r * sin(a),
      py = h;
    const n = Math.ceil(Math.abs(span) * 9);
    for (let i = 1; i <= n; i++) {
      const u = i / n,
        b = a + span * u,
        nx = x + r * cos(b),
        nz = z + r * sin(b),
        ny = h + sin(u * PI) * 0.32;
      beam(px, py, pz, nx, ny, nz, width * (0.1 + u), col);
      px = nx;
      pz = nz;
      py = ny;
    }
  }
  function ground(e: Actor) {
    const x = X(e.x),
      z = Z(e.y),
      s = e.radius / 34;
    put(shadow, x, 0.055, z, s * 1.83, 0.01, s * 1.42, '#000009');
    put(shadow, x, 0.056, z, s * 0.7, 0.01, s * 0.59, '#000009');
  }
  return (g: Run, t: number) => {
    for (const m of all) m.count = 0;
    const p = g.p;
    ground(p);
    const px = X(p.x),
      pz = Z(p.y);
    if (g.mode !== 'title') {
      circle(px, pz, 1, g.awake > 0 ? hues[0] : hues[1]);
      if (g.inv > 0) circle(px, pz, 1.2, white);
      if (g.kit.guard > 0) {
        arc(px, pz, 1.52, 8 * t, TAU, g.kit.color(1), 0.18, 0.76);
        arc(px, pz, 1.47, -9 * t, TAU, white, 0.06, 1.04);
      }
      if (g.awake > 0)
        for (let i = 0; i < 12; i++) {
          const a = t * 4 + i * 2.4;
          put(
            dust,
            px + cos(a) * 0.9,
            (t * 1.8 + i * 0.21) % 2.3,
            pz + sin(a) * 0.9,
            0.048,
            0.18,
            0.048,
            '#ff9729',
            a,
            0.3,
          );
        }
      for (const e of g.enemies) {
        const k = e.kind,
          u = e.wind,
          pat = e.pattern;
        ground(e);
        const x = X(e.x),
          z = Z(e.y);
        if (e.spawn > 0) circle(x, z, 1.7 * e.spawn * 2, red);
        if (e.flash > 0.3) put(orb, x, 1, z, 0.45 * e.flash, 0.64 * e.flash, 0.41 * e.flash, white);
        let j = 0;
        for (const el of g.runes.status(e)) {
          const a = t * 3 + j++ * 2.09;
          put(
            orb,
            x + cos(a) * 0.73,
            0.85 + sin(t * 4 + a) * 0.28,
            z + sin(a) * 0.73,
            0.1,
            0.23,
            0.1,
            colors[el],
            a,
            0.55,
          );
        }
        if (e.seal > 0) {
          arc(x, z, 2.2, t * 4, TAU, red, 0.24, 1);
          arc(x, z, 2.2, -t * 4, TAU, red, 0.24, 2);
        }
        if (e.burn > 0)
          for (let i = 0; i < 7; i++) {
            const a = i * 2.4 + t;
            put(
              dust,
              x + cos(a) * 0.4,
              (t * 2.4 + i * 0.31) % 1.85,
              z + sin(a) * 0.4,
              0.09,
              0.29,
              0.08,
              i % 2 ? '#ff5e0e' : '#ffa62c',
              a,
              0.38,
            );
          }
        if (g.runes.frozen(e)) {
          put(glow, x, 0.12, z, 1.25, 1, 1.25, colors[0]);
          for (let i = 0; i < 6; i++) {
            const a = (i * PI) / 3;
            put(
              dust,
              x + cos(a) * 0.63,
              0.53,
              z + sin(a) * 0.63,
              0.14,
              0.8 + 0.39 * sin(i * 9),
              0.18,
              colors[0],
              a,
              -0.28,
            );
          }
        }
        if (!u) continue;
        if (pat === 1 || pat === 2) {
          const length = (pat === 2 ? 1450 : k === 1 ? 223 : k === 6 ? 388 : 523) / 34,
            w = pat === 2 ? 0.22 : (e.radius + 22) / 34;
          for (let i = k === 9 ? -2 : 0; i <= (k === 9 ? 2 : 0); i++) {
            const a = e.angle + i * 0.23,
              dx = cos(a),
              dz = sin(a);
            put(wash, x + (dx * length) / 2, 0.115, z + (dz * length) / 2, length, 0.03, w * 2, red, a);
            for (const b of [-w, w]) {
              const sx = x - dz * b,
                sz = z + dx * b;
              beam(sx, 0.14, sz, sx + dx * length * u, 0.14, sz + dz * length * u, 0.06, '#ff6738');
            }
          }
        } else {
          const cx = pat === 3 ? X(e.tx) : x,
            cz = pat === 3 ? Z(e.ty) : z,
            r = (pat === 3 ? (k === 5 ? 95 : 132) : pat === 0 ? g.reach(k) : 76) / 34;
          circle(cx, cz, r, red);
          circle(cx, cz, r * u, '#ff8842');
          put(glow, cx, 0.08, cz, r, 1, r, red);
        }
      }
      for (const f of g.fields) {
        const x = X(f.x),
          z = Z(f.y),
          r = f.r / 34,
          color = f.kind === 0 ? hues[0] : f.kind === 3 ? hues[1] : hues[2];
        put(glow, x, 0.067, z, r, 1, r, color);
        circle(x, z, r, color);
        for (let j = 0; j < 6; j++) {
          const a = (j * PI) / 3 + t;
          beam(
            x + cos(a) * r,
            0.13,
            z + sin(a) * r,
            x + cos(a + 2.094) * r,
            0.13,
            z + sin(a + 2.094) * r,
            0.037,
            color,
          );
        }
        arc(x, z, r * 0.8, -t * 4, 4, color, 0.13, 0.3);
      }
      for (const s of g.shots) {
        const x = X(s.x),
          z = Z(s.y),
          enemy = s.kind < 0,
          color = enemy ? red : s.kind === 1 || s.kind === 4 ? hues[2] : hues[1],
          r = enemy ? 0.32 : 0.21;
        put(flares, x, 1, z, r * 7, r * 7, 1, color);
        put(body, x, 1, z, r, r, r, color);
        put(orb, x, 1.13, z + 0.1, r * 0.69, r * 0.69, r * 0.69, enemy ? '#ffb339' : white);
        put(glow, x, 0.15, z, 0.65, 1, 0.65, color);
        put(
          bars,
          x - cos(s.a) * 0.4,
          1,
          z - sin(s.a) * 0.4,
          enemy ? 0.59 : 1.16,
          0.11,
          0.11,
          color,
          s.a,
        );
      }
      for (const f of g.fx) {
        const x = X(f.x),
          z = Z(f.y),
          q = f.t / f.life,
          u = 1 - q,
          r = f.r / 34,
          { a, b, color } = f;
        switch (f.type) {
          case 'spark':
            put(
              dust,
              x + cos(a) * r * u,
              0.6 + sin(u * PI) * b * 0.09,
              z + sin(a) * r * u,
              0.5 * q,
              0.093 * q,
              0.079 * q,
              color,
              a,
              0.26,
            );
            if (u < 0.45)
              put(
                flares,
                x + cos(a) * r * u,
                0.6 + sin(u * PI) * b * 0.09,
                z + sin(a) * r * u,
                0.88 * q,
                0.88 * q,
                1,
                color,
              );
            break;
          case 'ghost':
            put(flares, x, 1, z, 2 * q, 2 * q, 1, color);
            for (let i = -1; i <= 1; i++) {
              put(
                dust,
                x - sin(a) * i * 0.34,
                0.73 + i * 0.33,
                z + cos(a) * i * 0.34,
                1.56 * q,
                0.102 * q,
                0.094 * q,
                i === 0 ? '#ff501f' : color,
                a,
              );
            }
            break;
          case 'ring':
            circle(x, z, r * (1 - q ** 3), color, 0.16 + u * 0.19);
            put(glow, x, 0.14, z, r * q, 1, r * q, color);
            break;
          case 'bolt': {
            let lx = x,
              lz = z,
              ly = 1;
            const up = Math.abs(b - f.y) >= 175 && Math.abs(a - f.x) <= 45;
            for (let i = 1; i <= 7; i++) {
              const m = i / 7,
                nx = x + (X(a) - x) * m + sin(i * 2.7 + u * 4) * 0.43,
                nz = up ? z : z + (Z(b) - z) * m,
                ny = up ? m * 8 : 1 + sin(i * 2.1) * 0.28;
              beam(lx, ly, lz, nx, ny, nz, 0.21 * q, color);
              lx = nx;
              ly = ny;
              lz = nz;
            }
            break;
          }
          case 'slash':
            put(bars, x + (cos(a) * r) / 2, 1, z + (sin(a) * r) / 2, r, 0.2 * q, 0.3 * q, color, a);
            put(wash, x + (cos(a) * r) / 2, 1, z + (sin(a) * r) / 2, r, 0.6 * q, 1.2 * q, color, a);
            break;
          case 'arc': {
            const dir = b === 1 ? -1 : 1,
              span = b === 2 ? TAU : 3.24,
              start = a + dir * span * (u * 0.78 - 0.5),
              angle = dir * span * (min(1, 0.42 + u * 1.8) - u * 0.78);
            arc(x, z, r, start, angle, white, 0.17 * q, 0.9);
            arc(x, z, r * 0.94, start, angle, color, 0.38 * q, 0.84);
            arc(x, z, r * 1.07, start, angle, color, 0.07 * q, 0.74);
            break;
          }
          case 'pillar':
            put(flares, x, 1.5, z, 6 * q, 8 * q, 1, color);
            for (let i = 0; i < 9; i++) {
              const d = i * 2.4;
              put(
                dust,
                x + cos(d) * r * u,
                (3 * sin(PI * u) * ((i % 3) + 1)) / 3,
                z + sin(d) * r * u,
                0.11 * q,
                0.98 * q,
                0.11 * q,
                color,
                d,
                -0.63,
              );
            }
            put(bars, x, 3 * q, z, 0.48 * q, 6 * q, 0.48 * q, color);
            put(wash, x, 3 * q, z, 1.8 * q, 7 * q, 1.8 * q, color);
            circle(x, z, r * u, color);
            break;
        }
      }
    }
    for (const m of all) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  };
}
export function viewport(canvas: HTMLCanvasElement) {
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
  });
  renderer.setSize(1440, 810, false);
  // Present a single surface, including when the host captures only the WebGL canvas.
  const layer = document.createElement('canvas');
  layer.width = canvas.width;
  layer.height = canvas.height;
  const ui = layer.getContext('2d')!;
  const texture = new T.CanvasTexture(layer);
  texture.colorSpace = T.SRGBColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = T.LinearFilter;
  const overlay = new T.Scene();
  const screen = new T.OrthographicCamera(-1, 1, 1, -1, 0, 2);
  screen.position.z = 1;
  overlay.add(new T.Mesh(new T.PlaneGeometry(2, 2), new T.MeshBasicMaterial({
    map: texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
  })));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(33, 16 / 9, 0.1, 135),
    aim = new T.Vector3(),
    tmp = new T.Vector3(),
    ground = new T.Plane(new T.Vector3(0, 1, 0), 0),
    ray = new T.Raycaster(),
    ndc = new T.Vector2();
  scene.background = new T.Color(0x0a1321);
  scene.fog = new T.FogExp2(0x0d1825, 0.009);
  const sun = new T.DirectionalLight(0xffebcc, 2.15),
    rim = new T.DirectionalLight(0x99eaff, 2.25),
    fill = new T.HemisphereLight(0xfff4f0, 0x9999bc, 1.22);
  sun.position.set(-9, 17, 6);
  rim.position.set(5, 8, -12);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -23, right: 23, top: 19, bottom: -19, near: 0.1, far: 55 });
  sun.shadow.normalBias = 0.035;
  sun.shadow.bias = -0.00035;
  scene.add(fill, sun, rim);
  const hero = createHero(),
    fx = effects(scene);
  scene.add(hero.root);
  const flash = new T.PointLight(0xff9853, 0, 9, 1.6);
  scene.add(flash);
  type Rig = ReturnType<typeof createFoe>;
  const active = new Map<Actor, Rig>(),
    free: Rig[][] = Array.from({ length: 14 }, () => []),
    temples: ReturnType<typeof createTemple>[] = [];
  let zone = -1,
    wasTitle = true,
    last = 0,
    lastRoom = -1;
  function shadows(o: T.Object3D) {
    if (o instanceof T.Mesh && !o.material.transparent) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  }
  hero.root.traverse(shadows);
  function prepare(g: Run, t: number) {
    const p = g.p,
      title = g.mode === 'title',
      level = Math.floor(g.room / 3);
    if (level !== zone) {
      if (zone >= 0) temples[zone].root.visible = false;
      zone = level;
      if (!temples[zone]) {
        const temple = (temples[zone] = createTemple(zone));
        scene.add(temple.root);
        temple.root.traverse((o) => {
          if (o instanceof T.Mesh) o.receiveShadow = true;
        });
      }
      temples[zone].root.visible = true;
      rim.color.setHex([0x93e9ff, 0xef98ff, 0xff7948][zone]);
      scene.fog!.color.setHex([0x0d1825, 0x22132b, 0x27131b][zone]);
    }
    temples[zone].update(t);
    const dt = min(0.1, max(0, t - last));
    last = t;
    for (const [e, rig] of active)
      if (!g.enemies.includes(e)) {
        rig.root.visible = false;
        free[e.kind].push(rig);
        active.delete(e);
      }
    for (const e of g.enemies) {
      let rig = active.get(e);
      if (!rig) {
        rig = free[e.kind].pop() ?? createFoe(e.kind);
        if (!rig.root.parent) {
          scene.add(rig.root);
          rig.root.traverse(shadows);
        }
        active.set(e, rig);
        rig.root.visible = true;
      }
      rig.root.position.set(X(e.x), 0, Z(e.y));
      rig.root.rotation.y = PI / 2 - e.angle;
      rig.root.scale.setScalar(max(0.01, 1 - e.spawn * 1.95));
      rig.update(e);
    }
    if (title) p.time = t;
    hero.root.position.set(X(p.x), 0, Z(p.y));
    hero.root.rotation.y = title ? -0.6 + sin(t * 0.48) * 0.24 : PI / 2 - p.angle;
    hero.update(p, g.dash);
    const light = g.fx.find((f) => f.type === 'pillar' || f.type === 'arc' || f.type === 'slash');
    flash.position.copy(hero.root.position);
    flash.position.y = 2.6;
    flash.color.set(title ? '#ff7634' : (light?.color ?? hues[p.weapon]));
    flash.intensity = title ? 3 : light ? (12 * light.t) / light.life : 1;
    if (title) {
      camera.position.set(-0.85, 1.65 + sin(t * 0.6) * 0.07, 5.75);
      camera.lookAt(-1.04, 1.09, 0.56);
    } else {
      tmp.set(X(p.x) * 0.43, 0.35, Z(p.y) * 0.36);
      if (wasTitle || lastRoom !== g.room) aim.copy(tmp);
      else aim.lerp(tmp, 1 - Math.exp(-dt * 8.5));
      const s = g.shake * 0.012;
      camera.position.set(aim.x + s * sin(t * 142), 25.6, aim.z + 20.7 + s * cos(t * 170));
      camera.lookAt(aim);
    }
    wasTitle = title;
    lastRoom = g.room;
    fx(g, t);
    camera.updateMatrixWorld();
  }
  return {
    ui,
    prepare,
    present(changed: boolean) {
      if (changed) texture.needsUpdate = true;
      renderer.render(scene, camera);
      renderer.autoClear = false;
      renderer.render(overlay, screen);
      renderer.autoClear = true;
    },
    project(x: number, y: number, h: number) {
      tmp.set(X(x), h, Z(y)).project(camera);
      return ndc.set(720 + 720 * tmp.x, 405 - 405 * tmp.y);
    },
    aim(x: number, y: number) {
      ray.setFromCamera(ndc.set(x / 720 - 1, 1 - y / 405), camera);
      ray.ray.intersectPlane(ground, tmp);
      return ndc.set(tmp.x * 34 + 720, tmp.z * 34 + 441);
    },
  };
}
