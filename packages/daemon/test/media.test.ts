import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Attachment } from "@unimux/daemon-protocol";
import { hostTest } from "./fixtures/host-test.js";
import { openReferencedFile } from "../src/services/agent/media/referenced-file.js";
import { codexImageData } from "../src/services/agent/providers/codex/activity.js";
import { attachmentPrompt } from "../src/services/agent/providers/attachment-prompt.js";
import { AttachmentStore } from "../src/services/agent/sessions/attachments.js";

// Only headers are needed for type detection. Decoding belongs to the webview.
const container = (brand: string) => Buffer.from("\0\0\0\x14ftyp" + brand + "\0\0\0\0" + brand);
const svg = Buffer.from('\uFEFF<?xml version="1.0"?>\n<!-- icon -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle r="4"/></svg>');

test("draft signing retries temporary read errors and refuses incomplete keys", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-draft-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = join(dir, ".draft-key");
  const store = new AttachmentStore(dir);
  const file = { id: "a".repeat(64), name: "file.txt", size: 1, mimeType: "text/plain" };
  const signed = await new AttachmentStore(dir).draft(file);
  const original = await readFile(key);
  await rm(key);
  await mkdir(key);
  await assert.rejects(store.draft(file));
  await rm(key, { recursive: true });
  await writeFile(key, original.subarray(0, 10));
  await assert.rejects(store.draft(file), /invalid draft key/i);
  assert.deepEqual(await readFile(key), original.subarray(0, 10));
  await writeFile(key, original);
  assert.equal(await store.canPreviewDraft(signed), true);
});

test("file references, staged files and provider output agree on media types", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-formats-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const store = new AttachmentStore(join(dir, "attachments"));
  for (const [name, bytes, mimeType] of [
    ["icon.svg", svg, "image/svg+xml"],
    ["photo.avif", container("avif"), "image/avif"],
    ["phone.heic", container("heic"), "image/heic"],
    ["phone.heif", container("mif1"), "image/heif"],
    ["scan.tiff", Buffer.from("II*\0\x08\0\0\0\0\0\0\0\0\0"), "image/tiff"],
    ["scan.tif", Buffer.concat([Buffer.from("MM\0*\0\0\x20\0"), Buffer.alloc(8192)]), "image/tiff"],
    ["drawing.bmp", Buffer.from("BM8\0\0\0\0\0\0\0"), "image/bmp"],
    ["clip.m4v", container("M4V "), "video/mp4"],
    ["clip.mov", container("qt  "), "video/quicktime"],
  ] as const) {
    const path = join(dir, name);
    await writeFile(path, bytes);
    const reference = await openReferencedFile(path);
    await reference.handle.close();
    assert.equal(reference.mimeType, mimeType, name);
    assert.equal((await store.stage(path)).mimeType, mimeType, name);
    assert.equal((await store.media({path})).mimeType, mimeType, name);
    assert.equal((await store.media({data: bytes.toString("base64"), mimeType})).mimeType, mimeType, name);
  }
  await assert.rejects(store.media({data: container("heic").toString("base64"), mimeType:"video/mp4"}), /Unsupported media/);
  const heic = await store.media({data: container("mif1").toString("base64"), mimeType:"image/heic"});
  assert.equal(heic.mimeType, "image/heif");
  const audio = join(dir, "music.m4a");
  await writeFile(audio, container("isom"));
  assert.equal((await store.stage(audio)).mimeType, "audio/mp4");
});

test("generated images and tool files can be previewed independently of native prompt formats", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-provider-images-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const store = new AttachmentStore(dir);
  const image = codexImageData("data:image/svg+xml;base64," + svg.toString("base64"));
  assert.ok(image);
  const output = await store.media(image);
  const tool = await store.toolFile(image, 1);
  assert.equal(output.mimeType, "image/svg+xml");
  assert.equal(tool.mimeType, output.mimeType);
  const [file] = await store.resolve([output]);
  const prompt = attachmentPrompt("Inspect", { attachments: [file!] }, {nativeMimeTypes:["image/png"], fileReferences:true});
  assert.deepEqual(prompt.native, []);
  assert.ok(prompt.text.includes(file!.path));
});

hostTest("SVG uploads require an SVG root and are served as sandboxed images", async (t, { startDaemon, connect }) => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-svg-"));
  const daemon = await startDaemon({dataDir:dir, port:0}, []);
  t.after(async () => { await daemon.close(); await rm(dir, {recursive:true, force:true}); });
  const client = await connect(daemon.discovery);
  const upload = (bytes: Buffer) => client.rpc<Attachment>("attachment.upload", {
    uploadId:"icon", name:"icon.svg", mimeType:"image/svg+xml", offset:0, size:bytes.length, data:bytes.toString("base64"),
  });
  const file = await upload(svg);
  assert.equal(file.mimeType, "image/svg+xml");
  const {url} = await client.rpc<{url:string}>("attachment.url", {file});
  const response = await fetch(url);
  assert.equal(response.headers.get("content-type"), file.mimeType);
  assert.match(response.headers.get("content-security-policy")!, /sandbox; default-src 'none'/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), svg);
  for (const text of ["<html><svg/></html>", "<!-- <svg/> -->", "<svg-other/>"]) {
    const invalid = await upload(Buffer.from(text));
    assert.equal(invalid.mimeType, "application/octet-stream");
    await assert.rejects(client.rpc("attachment.url", {file:invalid}), /inline media preview/);
  }
});
