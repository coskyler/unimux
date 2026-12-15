/** The webview decides which validated image and video formats it can decode. */
export function previewMediaKind(mimeType: string) {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
}

/** Request the original filename from a daemon media URL. */
export function mediaDownloadUrl(url: string) {
  return url.split("#", 1)[0] + "?download";
}

/** Decode a Markdown destination once. Resolution against a directory belongs to the host. */
export function localFilePath(source: string) {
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
    return path || undefined;
  } catch { /* Malformed URLs are not local file references. */ }
}
