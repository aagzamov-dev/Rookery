// Prevents an extra console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The AppImage's GTK 3 can crash when Wayland cursor themes reload.
    // Prefer X11 where available, and respect an explicit backend choice.
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_some()
        && std::env::var_os("GDK_BACKEND").is_none()
        && std::env::var_os("DISPLAY").is_some_and(|display| !display.is_empty())
    {
        // This runs before Tauri or GTK starts any threads.
        std::env::set_var("GDK_BACKEND", "x11,wayland");
    }

    rookery_tauri_lib::run()
}
