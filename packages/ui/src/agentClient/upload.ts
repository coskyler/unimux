import { clientId } from "./ids";
import { type Attachment } from "@unimux/agent-protocol";
import type { AgentClient } from "./client";

const uploads = new WeakMap<AgentClient, Promise<unknown>>();

/** Stream bounded frames rather than sending a large base64 JSON message. */
export function uploadAttachment(client: AgentClient, file: File): Promise<Attachment> {
  const pending = (uploads.get(client) ?? Promise.resolve()).then(() => upload(client, file));
  uploads.set(client, pending.catch(() => {}));
  return pending;
}

async function upload(client: AgentClient, file: File): Promise<Attachment> {
  if (!file.size) throw new Error("Choose a nonempty file.");
  const uploadId = clientId();
  const name = file.name || "Attachment";
  try {
  for (let offset = 0; offset < file.size; offset += 128 * 1024) {
    const bytes = new Uint8Array(await file.slice(offset, offset + 128 * 1024).arrayBuffer());
    // Keep spread calls well below the JavaScript argument limit.
    let binary = "";
    for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
    const result = await client.request("attachment.upload", { uploadId, name, mimeType: file.type, size: file.size, offset, data: btoa(binary) });
    if (result) return result;
  }
  throw new Error("Attachment upload did not complete.");
  } catch (error) {
    await client.request("attachment.upload.abort", { uploadId }).catch(() => {});
    throw error;
  }
}

// All attachment entry points share validation and deduplication before updating a draft.
export async function stageAttachments(client: AgentClient, inputs: readonly (File | string)[], existing: readonly Attachment[],
    mimeTypes: readonly string[], add: (attachment: Attachment) => void) {
  const selected = new Set(existing.map(file => file.id));
  for (const source of inputs) {
    if (typeof source !== "string" && !mimeTypes.includes(source.type)) throw new Error("This provider does not support that file type.");
    const file = typeof source === "string" ? await client.request("attachment.stage", { path: source }) : await uploadAttachment(client, source);
    if (!mimeTypes.includes(file.mimeType)) throw new Error("This provider does not support that file type.");
    if (selected.has(file.id)) continue;
    selected.add(file.id);
    add(file);
  }
}
