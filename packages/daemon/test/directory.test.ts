import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import test from "node:test";
import type { DirectoryListing } from "@unimux/daemon-protocol";
import { startDaemon } from "../src/daemon.js";
import { connect } from "./client.js";

test("directory.list uses the daemon's filesystem and returns navigable absolute paths", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-folders-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, []);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  t.after(client.close);
  const path = join(dataDir, "workspace");
  await mkdir(join(path, "Zebra"), { recursive: true });
  await mkdir(join(path, ".hidden"));
  await mkdir(join(path, "apple 🍏"));
  await writeFile(join(path, "readme.md"), "not a folder");
  await symlink(join(path, "Zebra"), join(path, "link"), "junction");
  if (process.platform !== "win32") await symlink(join(path, "missing"), join(path, "broken"));
  const list = (params: object) => client.rpc<DirectoryListing>("directory.list", params);
  assert.equal((await list({})).path, homedir());
  assert.deepEqual(await list({ path }), {
    path, parent: dirname(path),
    directories: [".hidden", "apple 🍏", "link", "Zebra"].map(name => ({ name, path: join(path, name) })),
  });
  assert.deepEqual(await list({ path: join(path, "link") }), { path: join(path, "link"), parent: path, directories: [] });
  await assert.rejects(list({ path: "." }), /absolute/);
  await assert.rejects(list({ path: join(path, "missing") }), /ENOENT/);
  const root = parse(path).root;
  if (process.platform === "win32") {
    assert.equal((await list({ path: root })).parent, null);
    assert.ok((await list({ path: null })).directories.some(d => d.path === root.toUpperCase()));
  } else {
    assert.equal((await list({ path: root })).parent, undefined);
  }
});
