import * as THREE from 'three';

type Point = [number, number, number];

export function batches(root: THREE.Group, clock: { value: number }) {
  const stone = new THREE.MeshStandardMaterial({ roughness: 0.79, metalness: 0.08 });
  const emission = new THREE.MeshBasicMaterial();
  const fire = new THREE.MeshBasicMaterial();
  fire.onBeforeCompile = (shader) => {
    shader.uniforms.clock = clock;
    shader.vertexShader =
      'uniform float clock;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
      #include <begin_vertex>
      float phase=instanceMatrix[3].x*6.+clock*10.;
      float height=max(position.y,0.);
      transformed.y+=height*(.19*sin(phase)+.13*cos(1.6*phase));
      transformed.x+=height*.64*sin(phase+height*2.);`,
      );
  };
  function batch(geometry: THREE.BufferGeometry, material: THREE.Material) {
    const transforms: THREE.Matrix4[] = [],
      colors: number[] = [];
    function add(
      color: number,
      x: number,
      y: number,
      z: number,
      w: number,
      h: number,
      d: number,
      rotation: THREE.Quaternion,
    ) {
      transforms.push(
        new THREE.Matrix4()
          .makeRotationFromQuaternion(rotation)
          .scale(new THREE.Vector3(w, h, d))
          .setPosition(x, y, z),
      );
      colors.push(color);
    }
    function draw() {
      if (!colors.length) return;
      const mesh = new THREE.InstancedMesh(geometry, material, colors.length);
      const tint = new THREE.Color();
      transforms.forEach((m, i) => {
        mesh.setMatrixAt(i, m);
        mesh.setColorAt(i, tint.set(colors[i]));
      });
      mesh.castShadow = mesh.receiveShadow = material === stone;
      root.add(mesh);
    }
    return { add, draw };
  }
  const cube = batch(new THREE.BoxGeometry(), stone);
  const lit = batch(new THREE.BoxGeometry(), emission);
  const cylinder = batch(new THREE.CylinderGeometry(1, 1, 1, 8), stone);
  const taper = batch(new THREE.CylinderGeometry(0.4, 1, 1, 8), stone);
  const facet = batch(new THREE.IcosahedronGeometry(1), stone);
  const lamp = batch(new THREE.SphereGeometry(1, 10, 7), emission);
  const flame = batch(new THREE.OctahedronGeometry(1), fire);
  const q = new THREE.Quaternion(),
    up = new THREE.Vector3(0, 1, 0),
    axis = new THREE.Vector3();
  function box(
    color: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    ry = 0,
    rz = 0,
    light = false,
  ) {
    const b = light ? lit : cube;
    b.add(color, x, y, z, w, h, d, q.setFromEuler(new THREE.Euler(0, ry, rz)));
  }
  function rod(color: number, a: Point, b: Point, r: number, narrow = false) {
    const shape = narrow ? taper : cylinder;
    axis.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const length = axis.length();
    shape.add(
      color,
      (a[0] + b[0]) * 0.5,
      (a[1] + b[1]) * 0.5,
      (a[2] + b[2]) * 0.5,
      r,
      length,
      r,
      q.setFromUnitVectors(up, axis.normalize()),
    );
  }
  function gem(
    color: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    angle = 0,
    light = false,
  ) {
    const shape = light ? lamp : facet;
    shape.add(color, x, y, z, w, h, d, q.setFromAxisAngle(new THREE.Vector3(0, 0, 1), angle));
  }
  function spark(color: number, x: number, y: number, z: number, r: number, h: number, angle: number) {
    flame.add(color, x, y, z, r, h, r, q.setFromAxisAngle(new THREE.Vector3(0, 0, 1), angle));
  }
  const points: number[] = [],
    shades: number[] = [];
  function panel(color: number, a: Point, b: Point, c: Point, d: Point) {
    const tint = new THREE.Color(color);
    for (const p of [a, b, c, a, c, d]) {
      points.push(...p);
      shades.push(tint.r, tint.g, tint.b);
    }
  }
  function finish() {
    for (const b of [cube, lit, cylinder, taper, facet, lamp, flame]) b.draw();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(shades, 3));
    g.computeVertexNormals();
    const surfaces = new THREE.Mesh(
      g,
      new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.63 }),
    );
    surfaces.castShadow = surfaces.receiveShadow = true;
    root.add(surfaces);
  }
  return { box, rod, gem, spark, panel, finish };
}
