#import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput

#ifdef MULTISAMPLED
@group(0) @binding(0) var selection_depth: texture_depth_multisampled_2d;

fn has_selection(pixel: vec2<i32>) -> bool {
    for (var sample = 0u; sample < textureNumSamples(selection_depth); sample += 1u) {
        if textureLoad(selection_depth, pixel, i32(sample)) > 0.0 {
            return true;
        }
    }
    return false;
}
#else
@group(0) @binding(0) var selection_depth: texture_depth_2d;

fn has_selection(pixel: vec2<i32>) -> bool {
    return textureLoad(selection_depth, pixel, 0) > 0.0;
}
#endif

// Nearest offsets first: a one-pixel core and a softer second pixel, independent of zoom.
const OFFSETS = array(
    vec2(1, 0), vec2(-1, 0), vec2(0, 1), vec2(0, -1),
    vec2(1, 1), vec2(-1, 1), vec2(1, -1), vec2(-1, -1),
    vec2(2, 0), vec2(-2, 0), vec2(0, 2), vec2(0, -2),
);

@fragment
fn fragment(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let pixel = vec2<i32>(in.position.xy);
    if has_selection(pixel) {
        return vec4(0.0); // Exterior silhouette only, not normal/material/mesh boundaries.
    }

    let size = vec2<i32>(textureDimensions(selection_depth));
    var offsets = OFFSETS;
    for (var i = 0u; i < 12u; i += 1u) {
        let neighbor = pixel + offsets[i];
        if any(neighbor < vec2(0)) || any(neighbor >= size) {
            continue;
        }
        if has_selection(neighbor) {
            return vec4(1.0, 0.68, 0.0, select(0.65, 1.0, i < 8u));
        }
    }
    return vec4(0.0);
}
