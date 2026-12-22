import type { AttachmentInputs } from "@unimux/daemon-protocol";
import type { PromptInput, ResolvedAttachment } from "./types.js";

/** Like Paseo and T3, keep the persisted user message unchanged and build
 * provider-only attachment context from the managed, immutable files. */
export function attachmentPrompt(text: string, input: PromptInput, fallback: AttachmentInputs,
  canEncode?: (file: ResolvedAttachment) => boolean) {
  const inputs = input.attachmentInputs ?? fallback;
  const native: ResolvedAttachment[] = [];
  const references: string[] = [];
  for (const file of input.attachments ?? []) {
    if (inputs.nativeMimeTypes.includes(file.mimeType) && (!canEncode || canEncode(file))) native.push(file);
    else if (inputs.fileReferences) {
      const path = /[\r\n]/.test(file.path) ? JSON.stringify(file.path) : file.path;
      references.push("Attached file: " + path);
    } else throw new Error("This provider does not support the selected attachment");
  }
  const context = references.join("\n");
  return {text:[text, context].filter(Boolean).join("\n\n"), native};
}
