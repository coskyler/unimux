// Keep generated Xcode files, signing identities and SDK paths out of git.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeNotices } from "../../../scripts/tailnet-notices.mjs";
import { appIconSvg } from "../../ui/scripts/app-icon.mjs";

const mode = process.argv[2] ?? "simulator";
const variant = process.argv[3] ?? (mode === "ipa" ? "official" : "dev");
if (process.platform !== "darwin" || !["simulator", "test", "ipa"].includes(mode) ||
    !["dev", "official"].includes(variant) || process.argv.length > (mode === "test" ? 3 : 4)) {
  throw new Error("Run pnpm ios test, or pnpm ios <simulator|ipa> [dev|official], on macOS with Xcode installed.");
}
const read = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: "inherit" });
const developer = process.env.DEVELOPER_DIR || read("xcode-select", "-p");
const xcode = existsSync(join(developer, "usr/bin/xcodebuild")) ? developer : "/Applications/Xcode.app/Contents/Developer";
process.env.DEVELOPER_DIR = xcode;
// Homebrew's standalone rustc can precede rustup's shims on macOS.
const toolchain = dirname(read("rustup", "which", "cargo"));
process.env.PATH = [join(xcode, "usr/bin"), toolchain, process.env.PATH].join(":");
const simulator = mode !== "ipa";
const arch = simulator ? "aarch64-sim" : "aarch64";
const tauri = (...args) => run("pnpm", "run", "tauri", ...args);
run("xcodebuild", "-checkFirstLaunchStatus");
run("rustup", "target", "add", simulator ? "aarch64-apple-ios-sim" : "aarch64-apple-ios");
mkdirSync("build", { recursive: true });
await writeNotices({
  cwd: "network", target: "./ios", bin: "build",
  env: { ...process.env, GOOS: "ios", GOARCH: "arm64", CGO_ENABLED: "1" },
});
writeFileSync("build/ios-icon.svg", appIconSvg("ios"));
tauri("icon", "build/ios-icon.svg");

function build(variant) {
  const official = variant === "official";
  const config = official ? "src-tauri/tauri.official.conf.json" : "src-tauri/tauri.conf.json";
  const { productName, identifier } = JSON.parse(readFileSync(config, "utf8"));
  const args = official ? ["--config", config] : [];
  // Tauri preserves an existing XcodeGen spec, including the last build's ID and name.
  const spec = "src-tauri/gen/apple/project.yml";
  if (existsSync(spec)) unlinkSync(spec);
  tauri("ios", "init", "--ci", "--skip-targets-install", ...args);
  tauri("ios", "build", "--ci", "--target", arch, simulator ? "--debug" : "--no-sign", ...args);

  const bundle = resolve("src-tauri/gen/apple/build", simulator ? `arm64-sim/${productName}.app` : `arm64/${productName}.ipa`);
  const info = JSON.parse(simulator ? read("plutil", "-convert", "json", "-o", "-", join(bundle, "Info.plist")) :
    execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
      input: execFileSync("unzip", ["-p", bundle, `Payload/${productName}.app/Info.plist`]), encoding: "utf8",
    }));
  if (info.CFBundleIdentifier !== identifier || (info.CFBundleDisplayName ?? info.CFBundleName) !== productName) {
    throw new Error("Incorrect app identity for " + variant);
  }
  for (const key of ["UISupportedInterfaceOrientations", "UISupportedInterfaceOrientations~ipad"]) {
    if (info[key]?.join() !== "UIInterfaceOrientationPortrait") throw new Error("Unexpected orientations in " + key);
  }
  if (info.CFBundleSupportedPlatforms[0] !== (simulator ? "iPhoneSimulator" : "iPhoneOS")) throw new Error("Wrong target platform.");
  if (simulator) {
    console.log("Simulator app", bundle);
    return bundle;
  }
  const ipa = resolve("build", productName + ".ipa");
  run("unzip", "-tq", bundle);
  run("unzip", "-tq", bundle, "*TAILNET-LICENSES.txt");
  copyFileSync(bundle, ipa);
  console.log("Unsigned IPA for AltStore Classic", ipa);
}

if (mode === "test") {
  process.env.UNIMUX_SIMULATOR_OFFICIAL_APP = build("official");
  process.env.UNIMUX_SIMULATOR_APP = build("dev");
  run("pnpm", "test");
} else {
  build(variant);
}
