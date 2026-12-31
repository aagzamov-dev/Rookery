fn main() {
    tauri_build::build();

    // Tauri's embed-resource links the Common Controls v6 manifest only to
    // binaries. Without it, the native Dashboard example fails before main.
    if std::env::var("TARGET").unwrap().ends_with("-windows-msvc") {
        let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        println!(
            "cargo:rustc-link-arg-examples={}",
            out.join("resource.lib").display()
        );
    }
}
