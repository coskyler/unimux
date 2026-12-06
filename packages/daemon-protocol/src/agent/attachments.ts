import type { Attachment } from "./methods.js";

export const IMAGE_ATTACHMENT_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/** Native prompt formats and file-reference delivery are independent capabilities.
 * A provider must opt in to references if its runtime can inspect local files. */
export interface AttachmentInputs {
  nativeMimeTypes: readonly string[];
  fileReferences?: true;
}

export type FileTypeFilter = "*" | readonly string[];

export function attachmentFileTypes(inputs?: AttachmentInputs): FileTypeFilter {
  return inputs?.fileReferences ? "*" : inputs?.nativeMimeTypes ?? [];
}

export function acceptsFileType(filter: FileTypeFilter, mimeType: string): boolean {
  return filter === "*" || filter.includes(mimeType);
}

export function acceptsAttachmentType(inputs: AttachmentInputs | undefined, mimeType: string): boolean {
  return acceptsFileType(attachmentFileTypes(inputs), mimeType);
}

// The managed folder ID and the original filename together locate an immutable attachment.
export function attachmentKey(file: Attachment): string {
  return JSON.stringify([file.id, file.name]);
}
