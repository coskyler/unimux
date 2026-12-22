use std::{env, path::PathBuf, process::Command};

fn xcrun(sdk: &str, args: &[&str]) -> String {
    let out = Command::new("xcrun")
        .args(["--sdk", sdk])
        .args(args)
        .output()
        .expect("xcrun");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().into()
}

fn build_network() {
    let (sdk, arch, goarch, suffix) = match env::var("TARGET").unwrap().as_str() {
        "aarch64-apple-ios" => ("iphoneos", "arm64", "arm64", ""),
        "aarch64-apple-ios-sim" => ("iphonesimulator", "arm64", "arm64", "-simulator"),
        "x86_64-apple-ios" => ("iphonesimulator", "x86_64", "amd64", "-simulator"),
        target => panic!("unsupported iOS target {target}"),
    };
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let root = xcrun(sdk, &["--show-sdk-path"]);
    let flags = format!("-isysroot \"{root}\" -target {arch}-apple-ios18.0{suffix}");
    let mut go = Command::new("go");
    for (name, _) in env::vars_os() {
        let var = name.to_string_lossy();
        if var.starts_with("TS_") || var.starts_with("TSNET_") {
            go.env_remove(name);
        }
    }
    let tags = [
        "ts_omit_logtail",
        "ts_omit_webclient",
        "ts_omit_peerapiserver",
        "ts_omit_taildrop",
        "ts_omit_serve",
    ];
    let status = go
        .current_dir("../network")
        .env("GOOS", "ios")
        .env("GOARCH", goarch)
        .env("CGO_ENABLED", "1")
        .env("CC", xcrun(sdk, &["--find", "clang"]))
        .env("CGO_CFLAGS", &flags)
        .env("CGO_LDFLAGS", &flags)
        .args([
            "build",
            "-mod=readonly",
            "-trimpath",
            "-buildmode=c-archive",
        ])
        .args(["-tags", &tags.join(","), "-ldflags=-s -w", "-o"])
        .arg(out.join("libunimux_net.a"))
        .arg("./ios")
        .status()
        .expect("Go is required to build the mobile networking library");
    assert!(status.success(), "mobile network build failed");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=unimux_net");
    println!("cargo:rustc-link-lib=framework=Security");
    println!("cargo:rustc-link-lib=framework=SystemConfiguration");
    println!("cargo:rustc-link-lib=resolv");
    for path in [
        "../network",
        "../../tailnet",
        "src/links.m",
        "Info.ios.plist",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    cc::Build::new()
        .file("src/links.m")
        .flag("-fobjc-arc")
        .compile("links");
}
fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        build_network()
    }
    tauri_build::build();
}
