//! Pure-Rust asset schemas and prefab resolution for Dojo (zero Bevy/wgpu dependencies).

pub mod scene;
pub mod prefab;
pub mod mesh;
pub mod overlay;
pub mod surface;
pub mod commands;
pub mod render_features;
pub use render_features::RenderFeatures;
pub mod data;
pub mod physics_query;
pub mod script_ui;

pub use scene::*;
pub use prefab::*;
pub use mesh::*;
pub use commands::*;
pub use data::*;
pub use physics_query::*;
pub use script_ui::*;
