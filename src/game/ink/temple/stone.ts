import * as THREE from 'three';

const tau = Math.PI * 2;

// The atlas is in arena coordinates so the carving and wear continue across joints.
export function pavement(zone: number, random: () => number) {
  const canvas = document.createElement('canvas');
  const k = 64;
  canvas.width = 36 * k;
  canvas.height = 18 * k;
  const c = canvas.getContext('2d')!;
  const image = c.createImageData(canvas.width, canvas.height);
  const noise = Float32Array.from({ length: 65536 }, () => random() - 0.5);
  function n(x: number, y: number) {
    const i = Math.floor(x),
      j = Math.floor(y),
      u = x - i,
      v = y - j;
    const a = (i + j * 256) & 65535;
    return (
      (noise[a] * (1 - u) + noise[(a + 1) & 65535] * u) * (1 - v) +
      (noise[(a + 256) & 65535] * (1 - u) + noise[(a + 257) & 65535] * u) * v
    );
  }
  const rgb = [
    [57, 80, 88],
    [75, 65, 88],
    [89, 65, 63],
  ][zone];
  for (let y = 0, a = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      const s = n(x / 153, y / 180),
        m = n(x / 34, y / 39),
        grain = n(x / 7, y / 5);
      const vein = Math.abs(n(x / 61 + grain * 0.15, y / 29 + x / 40 + m * 0.36 + s));
      const edge = Math.min(x, y, canvas.width - x, canvas.height - y) / k;
      const value =
        1 +
        s * 0.45 +
        m * 0.29 +
        grain * 0.18 +
        random() * 0.16 -
        0.08 +
        Math.max(0, 0.06 - vein) * 2 -
        0.36 / (1 + edge * edge) +
        0.05 * Math.min(1, edge / 5);
      image.data[a++] = rgb[0] * value;
      image.data[a++] = rgb[1] * value;
      image.data[a++] = rgb[2] * value;
      image.data[a++] = 255;
    }
  }
  c.putImageData(image, 0, 0);
  c.translate(18 * k, 9 * k);
  c.scale(k, k);
  const ink = ['#a6e5da', '#e4b4ff', '#ffc076'][zone];
  const gold = '#edbe78';
  function line(x: number, y: number, u: number, v: number) {
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(u, v);
    c.stroke();
  }
  function circle(r: number) {
    c.beginPath();
    c.arc(0, 0, r, 0, tau);
    c.stroke();
  }
  function carving() {
    c.lineWidth = 0.042;
    for (const r of [1.35, 1.52, 3.93, 4.05, 4.27, 5.78, 6.08, 6.18, 6.88, 6.98]) circle(r);
    c.lineWidth = 0.085;
    circle(5.68);
    for (let i = 0; i < 96; i++) {
      c.rotate(tau / 96);
      c.lineWidth = 0.035;
      line(5.81, 0, i % 4 ? 5.92 : 6.05, 0);
      c.beginPath();
      c.moveTo(6.2, -0.205);
      c.lineTo(6.74, -0.205);
      c.lineTo(6.74, 0.075);
      c.lineTo(6.44, 0.075);
      c.lineTo(6.44, -0.05);
      c.stroke();
    }
    for (let i = 0; i < 8; i++) {
      c.rotate(tau / 8);
      c.lineWidth = 0.12;
      for (let j = 0; j < 3; j++) {
        const x = 4.71 + j * 0.28;
        if ([7, 3, 5, 1, 0, 4, 2, 6][i] & (1 << j)) line(x, -0.82, x, 0.82);
        else {
          line(x, -0.82, x, -0.13);
          line(x, 0.13, x, 0.82);
        }
      }
      c.lineWidth = 0.046;
      c.save();
      c.rotate(tau / 16);
      for (const sign of [-1, 1]) {
        c.beginPath();
        c.moveTo(1.52, 0);
        c.bezierCurveTo(2.67, sign * 1.48, 3, sign * 0.33, 3.93, 0);
        c.stroke();
        c.beginPath();
        c.moveTo(1.62, 0);
        c.bezierCurveTo(2.54, sign * 0.74, 2.85, sign * 0.31, 3.37, 0);
        c.stroke();
        c.beginPath();
        c.moveTo(4.27, 0);
        c.lineTo(4.95, sign * 0.25);
        c.lineTo(5.66, 0);
        c.stroke();
        c.beginPath();
        c.moveTo(6.96, sign * 0.44);
        c.lineTo(7.72, 0);
        c.lineTo(6.78, sign * 0.18);
        c.stroke();
      }
      c.restore();
      c.beginPath();
      c.arc(5, 0, 1.1, Math.PI * 0.96, Math.PI * 1.04);
      c.stroke();
      c.beginPath();
      c.moveTo(0.28, 0);
      c.lineTo(0.67, 0.21);
      c.lineTo(1.34, 0);
      c.lineTo(0.67, -0.21);
      c.closePath();
      c.stroke();
    }
  }
  c.save();
  c.translate(0, 0.031);
  c.strokeStyle = '#020814';
  c.globalAlpha = 0.57;
  carving();
  c.translate(0, -0.031);
  c.strokeStyle = ink;
  c.globalAlpha = 0.31;
  carving();
  c.restore();
  c.strokeStyle = gold;
  for (const sign of [-1, 1]) {
    c.save();
    c.scale(sign, sign);
    c.globalAlpha = 0.54;
    c.lineWidth = 0.034;
    for (const offset of [0, 0.41]) {
      line(-17.6 + offset, 8.6 - offset, 17.6 - offset, 8.6 - offset);
      line(17.6 - offset, -8.6 + offset, 17.6 - offset, 8.6 - offset);
    }
    for (let i = -16; i < 17; i++) {
      const x = i - 0.5;
      c.strokeRect(x + 0.06, 8.28, 0.88, 0.22);
      line(x + 0.5, 8.28, x + 0.5, 8.5);
      if (Math.abs(i) < 8) c.strokeRect(17.28, x + 0.04, 0.22, 0.92);
    }
    for (const side of [-1, 1]) {
      c.save();
      c.scale(side, 1);
      c.translate(16.92, 7.92);
      c.lineWidth = 0.078;
      c.beginPath();
      c.moveTo(-4, 0);
      c.lineTo(-1.18, 0);
      c.lineTo(-1.18, -0.67);
      c.lineTo(-0.42, -0.67);
      c.lineTo(-0.42, -0.35);
      c.lineTo(-0.72, -0.35);
      c.lineTo(-0.72, -1.18);
      c.lineTo(0, -1.18);
      c.lineTo(0, -4);
      c.stroke();
      c.restore();
    }
    c.restore();
  }
  for (let i = 0; i < 105; i++) {
    let x = random() * 36 - 18,
      y = random() * 18 - 9;
    const angle = random() * tau;
    c.strokeStyle = '#07091188';
    c.lineWidth = 0.012 + random() * 0.022;
    for (let j = 0; j < 14; j++) {
      const a = angle + random() * 2.6 - 1.3,
        len = random() * 0.23;
      const u = x + Math.cos(a) * len,
        v = y + Math.sin(a) * len;
      line(x, y, u, v);
      x = u;
      y = v;
      c.lineWidth *= 0.92;
    }
  }
  const positions: number[] = [],
    uvs: number[] = [],
    colors: number[] = [],
    indices: number[] = [];
  for (let j = 0; j < 12; j++) {
    for (let i = -(j % 2); i < 12; i++) {
      const x0 = Math.max(-18, -18 + 3 * i + 1.5 * (j % 2)),
        x1 = Math.min(18, -15 + 3 * i + 1.5 * (j % 2));
      const y = j * 1.5 - 9;
      const shade = 0.78 + random() * 0.37,
        height = -random() * 0.016;
      const start = positions.length / 3;
      for (const inset of [0.008, 0.055]) {
        const l = x0 + inset,
          r = x1 - inset,
          t = y + inset,
          b = y + 1.5 - inset,
          bevel = inset < 0.05;
        for (const [px, pz] of [
          [l + 0.056, t],
          [r - 0.056, t],
          [r, t + 0.05],
          [r, b - 0.05],
          [r - 0.056, b],
          [l + 0.056, b],
          [l, b - 0.05],
          [l, t + 0.05],
        ]) {
          positions.push(px, height - (bevel ? 0.048 : 0), pz);
          uvs.push(0.5 + px / 36, 0.5 - pz / 18);
          const f = shade * (bevel ? 0.47 : 1);
          colors.push(f, f, f);
        }
      }
      for (let a = 0; a < 8; a++) {
        const u = start + a,
          v = start + ((a + 1) % 8);
        indices.push(u, u + 8, v, v, u + 8, v + 8);
        if (a >= 1 && a <= 6) indices.push(start + 8, v + 8, u + 8);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  const mesh = new THREE.Mesh(
    geometry.toNonIndexed(),
    new THREE.MeshStandardMaterial({
      map,
      bumpMap: map,
      bumpScale: 0.068,
      roughness: 0.74,
      metalness: 0.1,
      vertexColors: true,
    }),
  );
  mesh.geometry.computeVertexNormals();
  mesh.receiveShadow = true;
  return mesh;
}
