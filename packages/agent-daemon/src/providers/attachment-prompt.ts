import type { AttachmentInputs } from "@unimux/agent-protocol";
import type { ResolvedAttachment } from "./types.js";

/** Like Paseo and T3, keep the persisted user message unchanged and build
 * provider-only attachment context from the managed, immutable files. */
export function attachmentPrompt(text: string, files: readonly ResolvedAttachment[], inputs: AttachmentInputs) {
  const native: ResolvedAttachment[] = [];
  const references: {name: string; path: string; mimeType: string; size: number}[] = [];
  for (const file of files) {
    if (inputs.nativeMimeTypes.includes(file.mimeType)) native.push(file);
    else if (inputs.fileReferences) references.push({name:file.name,path:file.path,mimeType:file.mimeType,size:file.size});
    else throw new Error("This provider does not support the selected attachment");
  }
  const context = references.length ? "Attached files (local file references):\n" + JSON.stringify(references, null, 2) : "";
  return {text:[text, context].filter(Boolean).join("\n\n"), native};
}
