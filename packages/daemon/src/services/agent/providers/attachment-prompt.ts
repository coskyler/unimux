import type { AttachmentInputs } from "@unimux/daemon-protocol";
import type { ResolvedAttachment } from "./types.js";

/** Like Paseo and T3, keep the persisted user message unchanged and build
 * provider-only attachment context from the managed, immutable files. */
export function attachmentPrompt(text: string, files: readonly ResolvedAttachment[], inputs: AttachmentInputs) {
  const native: ResolvedAttachment[] = [];
  const references: string[] = [];
  for (const file of files) {
    if (inputs.nativeMimeTypes.includes(file.mimeType)) native.push(file);
    else if (inputs.fileReferences) {
      const path = /[\r\n]/.test(file.path) ? JSON.stringify(file.path) : file.path;
      references.push("Attached file: " + path);
    } else throw new Error("This provider does not support the selected attachment");
  }
  const context = references.join("\n");
  return {text:[text, context].filter(Boolean).join("\n\n"), native};
}
