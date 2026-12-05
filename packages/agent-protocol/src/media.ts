// Formats supported by both the desktop preview and the daemon's byte validation.
const mediaTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
};

const extensions = new Map(Object.entries(mediaTypes).map(([extension, mime]) => [mime, extension]));

export function isPreviewMedia(mimeType: string): boolean {
  return extensions.has(mimeType);
}

export function previewMediaExtension(mimeType: string): string | undefined {
  return extensions.get(mimeType);
}

export function previewMediaMime(path: string): string | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(mediaTypes, extension) ? mediaTypes[extension] : undefined;
}

/** Decode a Markdown destination once. Resolution against a directory belongs to the host. */
export function localMediaReference(source: string) {
  try {
    let pathname = source.split(/[?#]/, 1)[0]!;
    if (/^file:/i.test(source)) {
      const url = new URL(source);
      if (url.host || /%2f|%5c/i.test(url.pathname)) return;
      pathname = url.pathname;
      if (/^\/[a-z]:\//i.test(pathname)) pathname = pathname.slice(1);
    }
    const path = decodeURIComponent(pathname);
    if (/^[\\/]{2}|[\u0000-\u001f\u007f]/.test(path)) return;
    if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return;
    const mimeType = previewMediaMime(path);
    if (mimeType) return { path, mimeType };
  } catch { /* Malformed URLs are not local media references. */ }
}
