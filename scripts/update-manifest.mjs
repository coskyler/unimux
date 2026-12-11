import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const [action, directory] = process.argv.slice(2);
const {version} = JSON.parse(await readFile(new URL("../packages/ui/src-tauri/tauri.conf.json", import.meta.url)));
if (action === "platform") {
  const mac = process.platform === "darwin";
  const bundle = join(directory, mac ? "macos" : "nsis");
  const files = (await readdir(bundle)).filter(name => name.endsWith(mac ? ".app.tar.gz.sig" : ".exe.sig"));
  if (files.length !== 1) throw new Error(`Expected one signed updater package in ${bundle}`);
  const name = basename(files[0], ".sig");
  const signature = (await readFile(join(bundle, files[0]), "utf8")).trim();
  if (!signature) throw new Error("Missing updater signature");
  const platform = `${mac ? "darwin" : "windows"}-${process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch}`;
  const url = `https://github.com/coskyler/unimux/releases/download/v${version}/${encodeURIComponent(name)}`;
  await writeFile(join(directory, `${platform}.json`), JSON.stringify({[platform]: {url, signature}}));
} else if (action === "merge") {
  const files = (await readdir(directory, {recursive:true})).filter(name => /(?:darwin|windows)-[\w]+\.json$/.test(name));
  const platforms = Object.assign({}, ...await Promise.all(files.map(async name => JSON.parse(await readFile(join(directory, name))))));
  if (!["darwin", "windows"].every(os => Object.keys(platforms).some(key => key.startsWith(os+"-")))) throw new Error("Both signed platforms are required");
  await writeFile(join(directory, "latest.json"), JSON.stringify({version, platforms}, null, 2));
} else throw new Error("Use platform or merge with a bundle directory");
