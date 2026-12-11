use serde::{Deserialize, Serialize};

/// Session-local rendering overrides, never serialized into scene assets.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderFeatures {
    pub msaa: bool,
    /// FXAA is suppressed while MSAA is enabled; the two must not stack.
    pub fxaa: bool,
    pub hdr: bool,
    pub bloom: bool,
    pub tonemapping: bool,
    pub depth_prepass: bool,
    pub transmission: bool,
    pub shadows: bool,
    pub directional_lights: bool,
    pub point_lights: bool,
    pub sky: bool,
    pub fog: bool,
    pub geometry: bool,
    pub vfx: bool,
    pub overlays: bool,
    pub selection_outline: bool,
    pub debug_draw: bool,
    pub stylized: bool,
    pub environment_lighting: bool,
    pub render_scale: f32,
}

impl Default for RenderFeatures {
    fn default() -> Self {
        Self {
            msaa: false,
            fxaa: true,
            hdr: true,
            bloom: true,
            tonemapping: true,
            depth_prepass: true,
            transmission: true,
            shadows: true,
            directional_lights: true,
            point_lights: true,
            sky: true,
            fog: true,
            geometry: true,
            vfx: true,
            overlays: true,
            selection_outline: true,
            debug_draw: true,
            stylized: true,
            environment_lighting: true,
            render_scale: 1.0,
        }
    }
}

impl RenderFeatures {
    pub fn validated(mut self) -> Self {
        self.render_scale = if self.render_scale.is_finite() {
            self.render_scale.clamp(0.25, 1.0)
        } else {
            1.0
        };
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn defaults_and_scale_are_safe() {
        let mut flags: RenderFeatures = serde_json::from_str(r#"{"hdr":false}"#).unwrap();
        assert!(!flags.msaa);
        assert!(flags.fxaa);
        assert!(flags.bloom); // requested state survives HDR-off
        assert!(!flags.hdr);
        flags.render_scale = 0.0;
        assert_eq!(flags.validated().render_scale, 0.25);
        assert!(serde_json::from_str::<RenderFeatures>(r#"{"unknown":true}"#).is_err());
    }
}
