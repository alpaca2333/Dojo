// Startup probes for the WGSL emitted by Bevy 0.20 WESL, not a general WGSL
// rewriter. Only touch the forward lighting programs; never change bind layouts.
const SOLID = `@fragment
fn fragment() -> @location(0) vec4<f32> {
    return vec4<f32>(1.0, 0.0, 1.0, 1.0);
}`;

export const shaderTests = ['solid', 'noShadow', 'hardShadow', 'noCluster'];

export function testFragment(code: string, test: string | null, lfpOnly: boolean): string {
  if ((!test && !lfpOnly) || !code.includes('fn fragment(') || code.includes('@vertex')) return code;
  const lfp = code.includes('fn eval_lfp_direct_light(') && code.includes('fn lfp_lighting(');
  if (lfpOnly) return lfp ? SOLID : code;
  if (!lfp && !code.includes('apply_pbr_lighting(')) return code;
  if (test === 'solid') return SOLID;
  if (test === 'noCluster') {
    // The WESL printer aligns closing braces with the loop, including nested ifs.
    // Keep directional lights and cluster data needed by decals and debug views.
    return code.replace(/^( +)for \(var i: u32 = (?:point_(?:start|end)|clusterable_object_index_ranges\.first_(?:point|spot)_light_index_offset);[^\n]*\{\n[\s\S]*?^\1\}$/gm, '');
  }
  if (test !== 'noShadow' && test !== 'hardShadow') return code;
  const hardware = new Map<string, string>();
  for (const match of code.matchAll(/^fn (\w+shadow_sampling__\d+sample_shadow_(map|cubemap)_hardware)\(/gm)) {
    hardware.set(match[2], match[1]);
  }
  // WESL emits top-level functions with unindented closing braces. Preserve
  // fetch signatures so every original call site, including fog, stays valid.
  return code.replace(/^(fn (\w+shadow_sampling\w*|\w+_shadows__\d+(?:fetch_(?:point|spot|directional)_shadow|sample_directional_cascade))\([^\n]*\{)\n[\s\S]*?^\}/gm,
    (body: string, signature: string, name: string) => {
      if (name.includes('_shadows__')) return test === 'noShadow' ? `${signature}\n    return 1.0;\n}` : body;
      if (test === 'noShadow') return '';
      if (name.endsWith('_hardware') && name.includes('sample_shadow_')) return body;
      const kind = /sample_shadow_(map|cubemap)(?:_pcss)?$/.exec(name)?.[1];
      if (!kind) return '';
      const sampler = hardware.get(kind);
      if (!sampler) throw new Error(`hardShadow: 未找到 ${kind} 硬件比较函数`);
      const index = kind === 'map' ? 'array_index' : 'light_id';
      return `${signature}\n    return ${sampler}(light_local, depth, ${index});\n}`;
    });
}
