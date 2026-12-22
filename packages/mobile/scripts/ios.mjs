// Keep generated Xcode files, signing identities and SDK paths out of git.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeNotices } from "../../../scripts/tailnet-notices.mjs";

const mode = process.argv[2] ?? "simulator";
if (process.platform !== "darwin" || !["simulator", "test", "ipa"].includes(mode)) {
  throw new Error("Run pnpm ios [simulator|test|ipa] on macOS with Xcode installed.");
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
tauri("icon", "../ui/src-tauri/icons/source.png");
tauri("ios", "init", "--ci", "--skip-targets-install");
tauri("ios", "build", "--ci", "--target", arch, simulator ? "--debug" : "--no-sign");

const bundle = resolve("src-tauri/gen/apple/build", simulator ? "arm64-sim/Unimux.app" : "arm64/Unimux.ipa");
const info = JSON.parse(simulator ? read("plutil", "-convert", "json", "-o", "-", join(bundle, "Info.plist")) :
  execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
    input: execFileSync("unzip", ["-p", bundle, "Payload/Unimux.app/Info.plist"]), encoding: "utf8",
  }));
for (const key of ["UISupportedInterfaceOrientations", "UISupportedInterfaceOrientations~ipad"]) {
  if (info[key]?.join() !== "UIInterfaceOrientationPortrait") throw new Error("Unexpected orientations in " + key);
}
if (info.CFBundleSupportedPlatforms[0] !== (simulator ? "iPhoneSimulator" : "iPhoneOS")) throw new Error("Wrong target platform.");
if (simulator) {
  console.log("Simulator app", bundle);
  if (mode === "test") {
    process.env.UNIMUX_SIMULATOR_APP = bundle;
    run("pnpm", "test");
  }
} else {
  const ipa = resolve("build/Unimux.ipa");
  run("unzip", "-tq", bundle);
  run("unzip", "-tq", bundle, "*TAILNET-LICENSES.txt");
  copyFileSync(bundle, ipa);
  console.log("Unsigned IPA for AltStore Classic", ipa);
}
