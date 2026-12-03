import type { Attachment } from "./messages.js";
import { IMAGE_ATTACHMENT_MIME_TYPES } from "./constants.js";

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

const PREVIEW_MEDIA_MIME_TYPES: readonly string[] = [...IMAGE_ATTACHMENT_MIME_TYPES, "video/mp4", "video/quicktime", "video/webm"];

/** Only verified raster images and supported video containers are served inline. */
export function isPreviewMedia(mimeType: string): boolean {
  return PREVIEW_MEDIA_MIME_TYPES.includes(mimeType);
}

// A digest identifies bytes, not the user's selected file name. Preserve
// distinct names even when files have identical contents (including empty files).
export function attachmentKey(file: Attachment): string {
  return JSON.stringify([file.id,file.name,file.mimeType,file.size]);
}
