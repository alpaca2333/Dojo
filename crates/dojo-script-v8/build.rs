use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=V8_ANDROID_DIR");
    println!("cargo:rerun-if-changed=cpp/dojo_v8_bridge.cpp");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let v8_android = env::var_os("CARGO_FEATURE_V8_ANDROID").is_some();

    if target_os != "android" || !v8_android {
        return;
    }

    let v8_dir = env::var("V8_ANDROID_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from("/data/super-agent-dev/dojo-cache/android-toolchain/v8-android")
        });

    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let abi = match target_arch.as_str() {
        "aarch64" => "arm64-v8a",
        "arm" => "armeabi-v7a",
        "x86_64" => "x86_64",
        "x86" => "x86",
        other => panic!("Unsupported Android arch for v8-android: {other}"),
    };

    let include_dir = v8_dir.join("include");
    let lib_dir = v8_dir.join("jni").join(abi);
    let snapshot_src = v8_dir
        .join("snapshot_blob")
        .join(abi)
        .join("snapshot_blob.bin");

    assert!(
        include_dir.join("v8.h").is_file(),
        "V8 headers not found at {}. Set V8_ANDROID_DIR.",
        include_dir.display()
    );
    assert!(
        lib_dir.join("libv8android.so").is_file(),
        "libv8android.so not found at {}. Set V8_ANDROID_DIR.",
        lib_dir.display()
    );

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
    let snapshot_dst = out_dir.join("v8_snapshot_blob.bin");
    if snapshot_src.is_file() {
        std::fs::copy(&snapshot_src, &snapshot_dst).unwrap_or_else(|e| {
            panic!(
                "Failed copying {} -> {}: {e}",
                snapshot_src.display(),
                snapshot_dst.display()
            )
        });
    } else {
        std::fs::write(&snapshot_dst, &[]).expect("write empty snapshot placeholder");
    }

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .file("cpp/dojo_v8_bridge.cpp")
        .include(&include_dir)
        .flag("-std=c++17")
        .flag("-fno-exceptions")
        .flag("-fno-rtti")
        .flag("-Wno-unused-parameter")
        .cpp_link_stdlib("c++_shared");

    if target_arch == "aarch64" || target_arch == "x86_64" {
        // Verified via disassembly of libv8android.so (_ZN2v82V810InitializeEi):
        // bit 0 (kPointerCompression) = 1, bit 1 (k31BitSmis) = 1, bits 2/3 = 0.
        build.define("V8_COMPRESS_POINTERS", None);
        build.define("V8_31BIT_SMIS_ON_64BIT_ARCH", None);
    }

    build.compile("dojo_v8_bridge");

    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    println!("cargo:rustc-link-lib=dylib=v8android");
    println!("cargo:rustc-link-lib=dylib=c++_shared");
    println!("cargo:rustc-link-lib=dylib=log");
}
