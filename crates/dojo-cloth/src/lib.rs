//! Platform-independent character accessory cloth. All mutable state is per instance.
mod binding;
mod document;
mod playback;
mod solver;
pub use binding::*;
pub use document::*;
pub use playback::*;
pub use solver::*;
