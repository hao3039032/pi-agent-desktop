use std::{env, path::Path};

fn main() {
    tauri_build::build();
    // The lib's test harness links the Windows resources tauri-build just wrote
    // (the `extern "C"` block after the module list in lib.rs says why) and
    // looks for them in OUT_DIR, which cargo does not add to the search path
    // on its own.
    let out_dir = env::var("OUT_DIR").expect("OUT_DIR is set by cargo");
    if Path::new(&out_dir).join("resource.lib").exists() {
        println!("cargo:rustc-link-search=native={out_dir}");
    }
}
