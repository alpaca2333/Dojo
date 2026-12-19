//! Desktop executable entry point for Dojo Native Player.

fn main() {
    #[cfg(not(target_os = "android"))]
    dojo_player::run_desktop_cli();
}
