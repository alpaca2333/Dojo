//! Pure-Rust asset schemas and prefab resolution for Dojo (zero Bevy/wgpu dependencies).

pub mod scene;
pub mod prefab;
pub mod mesh;
pub mod commands;
pub mod data;
pub mod physics_query;

pub use scene::*;
pub use prefab::*;
pub use mesh::*;
pub use commands::*;
pub use data::*;
pub use physics_query::*;
