/** Only ordinary, credential-free web destinations are actionable as external links. */
export function webLinkUrl(value: string): URL | undefined {
  if (!value || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) return;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && url.hostname && !url.username && !url.password && url.href.length <= 8192) return url;
  } catch {}
}

/** Positive citation evidence supplied by a provider, not an arbitrary Markdown link. */
export interface WebCitation {
  url: string;
  title?: string;
}

export function normalizeWebCitations(citations: readonly WebCitation[]): WebCitation[] {
  const sources = new Map<string, WebCitation>();
  let remaining = 32 * 1024;
  for (const citation of citations) {
    if (!citation || typeof citation.url !== "string") continue;
    const url = webLinkUrl(citation.url)?.href;
    if (!url) continue;
    const title = typeof citation.title === "string" ? citation.title.trim().slice(0, 256) : undefined;
    const existing = sources.get(url);
    if (existing) {
      if (!existing.title && title && title.length <= remaining) { existing.title = title; remaining -= title.length; }
    } else {
      const size = url.length + (title?.length ?? 0);
      if (size > remaining) continue;
      remaining -= size;
      sources.set(url, { url, ...(title && { title }) });
      if (sources.size >= 64) break;
    }
  }
  return [...sources.values()];
}
