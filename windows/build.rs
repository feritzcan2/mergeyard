use std::{env, fs, path::PathBuf};

fn main() {
    // The installer carries the release package. Builds for development have
    // none and say so when they are opened.
    println!("cargo:rerun-if-env-changed=MERGEYARD_PAYLOAD");
    println!("cargo:rerun-if-env-changed=MERGEYARD_BUILD");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("payload.zip");
    match env::var_os("MERGEYARD_PAYLOAD") {
        Some(payload) => {
            println!(
                "cargo:rerun-if-changed={}",
                PathBuf::from(&payload).display()
            );
            fs::copy(payload, &out).expect("MERGEYARD_PAYLOAD");
        }
        None => fs::write(&out, b"").unwrap(),
    }
    tauri_build::build()
}
