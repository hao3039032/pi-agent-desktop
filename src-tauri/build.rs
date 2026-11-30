use std::{env, path::PathBuf};

fn main() {
    tauri_build::build();
    // The lib's test harness links the Windows resources tauri-build just wrote
    // (the `extern "C"` block after the module list in lib.rs says why) and
    // looks for them in OUT_DIR, which cargo does not add to the search path
    // on its own.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR is set by cargo"));
        // embed-resource uses resource.lib on MSVC/non-Windows hosts, but
        // libresource.a on a Windows GNU host. Both satisfy #[link("resource")].
        assert!(
            out_dir.join("resource.lib").is_file() || out_dir.join("libresource.a").is_file(),
            "tauri-build did not produce resource.lib or libresource.a in {}",
            out_dir.display()
        );
        println!("cargo:rustc-link-search=native={}", out_dir.display());
    }
}
