import { extname } from "node:path";
import { IMAGE_ATTACHMENT_MIME_TYPES, type AttachmentInputs } from "@unimux/daemon-protocol";
import { attachmentPrompt } from "../attachment-prompt.js";
import type { PromptInput } from "../types.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";

// Codex decodes localAudio by path extension. A MIME match alone is insufficient.
const audioExtensions = new Map([
  ["audio/wav", ".wav"], ["audio/mpeg", ".mp3"], ["audio/mp4", ".m4a"], ["audio/x-m4a", ".m4a"],
  ["audio/webm", ".webm"], ["audio/ogg", ".ogg"], ["audio/ogg; codecs=opus", ".ogg"],
]);

// The model/list schema defaults an omitted inputModalities field to text and image.
export const defaultInputs: AttachmentInputs = { nativeMimeTypes: IMAGE_ATTACHMENT_MIME_TYPES, fileReferences: true };

export function modelInputs(modalities?: string[]): AttachmentInputs {
  if (modalities === undefined) return defaultInputs;
  const supported = new Set(Array.isArray(modalities) ? modalities : []);
  return { fileReferences: true, nativeMimeTypes: [
    ...(supported.has("image") ? IMAGE_ATTACHMENT_MIME_TYPES : []),
    ...(supported.has("audio") ? audioExtensions.keys() : []),
  ] };
}

export function codexInput(text: string, input: PromptInput = {}): TurnStartParams["input"] {
  const prompt = attachmentPrompt(text, input, defaultInputs, file =>
    !file.mimeType.startsWith("audio/") || audioExtensions.get(file.mimeType) === extname(file.path).toLowerCase());
  return [
    ...(prompt.text ? [{ type: "text" as const, text: prompt.text, text_elements: [] }] : []),
    ...prompt.native.map(file => ({ type: audioExtensions.has(file.mimeType) ? "localAudio" as const : "localImage" as const, path: file.path })),
  ];
}
