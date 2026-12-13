import * as THREE from 'three';

// Low waterline, with long luminous currents broken by smaller ripples.
export function abyss(zone: number, clock: { value: number }) {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      clock,
      tint: { value: new THREE.Color([0x20989a, 0x9252ad, 0xe34010][zone]) },
      base: { value: new THREE.Color([0x04131e, 0x100a20, 0x240910][zone]) },
    },
    vertexShader: `varying vec2 p;
    void main(){ p=position.xy; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `varying vec2 p; uniform float clock; uniform vec3 tint,base;
      float hash(vec2 p){vec3 q=fract(p.xyx*vec3(.0973,.1031,.1099));q+=dot(q,q.yzx+19.19);return fract((q.x+q.y)*q.z);}
      float n(vec2 p){vec2 i=floor(p),u=fract(p);u=u*u*(3.-2.*u);
        return mix(mix(hash(i),hash(i+vec2(1,0)),u.x),mix(hash(i+vec2(0,1)),hash(i+1.),u.x),u.y);}
      void main(){
        vec2 uv=p*vec2(.65,2.3); float t=clock*.15;
        float a=n(uv*.23+vec2(t,0)); float b=n(uv*.73+3.*a-vec2(t,t*.3));
        float f=n(uv*1.75+vec2(-t,t*.4)+b*2.2+a*.7);
        float m=pow(a*.44+b*.32+f*.24,3.);
        float edge=length(max(abs(p)-vec2(18.,9.),0.));
        float rim=smoothstep(.56,.85,b)*smoothstep(.6,.92,f);
        vec3 col=base+tint*(.83*m+.48*rim)*smoothstep(.0,4.,edge);
        gl_FragColor=vec4(col,1.);
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = -4.6;
  return mesh;
}

export function lights(
  root: THREE.Group,
  clock: { value: number },
  random: () => number,
  accent: number,
) {
  const plane = new THREE.PlaneGeometry(1, 1);
  const lightMaterial = new THREE.ShaderMaterial({
    uniforms: { clock },
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    vertexShader: `varying vec3 light; varying vec2 xy; uniform float clock;
      void main(){xy=position.xy*2.; float t=clock+instanceMatrix[3].x*7.;
        light=instanceColor*(.89+.085*sin(9.*t)+.08*sin(15.6*t));
        gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.);}`,
    fragmentShader: `varying vec3 light; varying vec2 xy;
      void main(){float q=max(0.,1.-length(xy));gl_FragColor=vec4(light,q*q*(.32+.56*q*q*q*q));}`,
  });
  const matrices: THREE.Matrix4[] = [],
    colors: THREE.Color[] = [];
  function glow(
    x: number,
    y: number,
    z: number,
    width: number,
    height: number,
    color: number,
    strength = 1,
    floor = false,
  ) {
    matrices.push(
      new THREE.Matrix4()
        .makeRotationX(floor ? -Math.PI / 2 : -0.87)
        .scale(new THREE.Vector3(width, height, 1))
        .setPosition(x, y, z),
    );
    colors.push(new THREE.Color(color).multiplyScalar(strength));
  }
  function finish() {
    const halos = new THREE.InstancedMesh(plane, lightMaterial, matrices.length);
    matrices.forEach((m, i) => {
      halos.setMatrixAt(i, m);
      halos.setColorAt(i, colors[i]);
    });
    halos.renderOrder = 1;
    root.add(halos);
    const motes = new THREE.BufferGeometry(),
      pos: number[] = [],
      rgb: number[] = [];
    for (let i = 0; i < 410; i++) {
      pos.push(random() * 54 - 27, random() * 8, random() * 32 - 16);
      new THREE.Color(i % 3 ? accent : 0xffad50).toArray(rgb, 3 * i);
    }
    motes.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    motes.setAttribute('color', new THREE.Float32BufferAttribute(rgb, 3));
    root.add(
      new THREE.Points(
        motes,
        new THREE.ShaderMaterial({
          uniforms: { clock },
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          vertexColors: true,
          vertexShader: `uniform float clock; varying vec3 rgb;
        void main(){vec3 p=position; float t=clock*(.5+.16*sin(p.x));p.y=mod(p.y+t,8.)-2.;
          p.x+=sin(t+position.z)*1.4;p.z+=cos(t+position.y);
          rgb=color*sin((p.y+2.)*.392699)*(.58+.4*sin(t*4.+position.z));
          gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);gl_PointSize=2.+2.*(1.+sin(position.x*2.));}`,
          fragmentShader: `varying vec3 rgb; void main(){float f=max(0.,1.-length(2.*gl_PointCoord-1.));gl_FragColor=vec4(rgb,f*f);}`,
        }),
      ),
    );
  }
  return { glow, finish };
}
