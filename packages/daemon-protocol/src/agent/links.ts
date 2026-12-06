/** Only ordinary, credential-free web destinations are actionable as external links. */
export function webLinkUrl(value: string): URL | undefined {
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && url.hostname && !url.username && !url.password) return url;
  } catch {}
}

/** Positive citation evidence supplied by a provider, not an arbitrary Markdown link. */
export interface WebCitation {
  url: string;
  title?: string;
}

export function normalizeWebCitations(citations: readonly WebCitation[]): WebCitation[] {
  const sources = new Map<string, WebCitation>();
  for (const citation of citations) {
    if (!citation || typeof citation.url !== "string") continue;
    const url = webLinkUrl(citation.url)?.href;
    if (!url) continue;
    const title = typeof citation.title === "string" ? citation.title.trim() : undefined;
    const existing = sources.get(url);
    if (existing) {
      if (!existing.title && title) existing.title = title;
    } else {
      sources.set(url, { url, ...(title && { title }) });
    }
  }
  return [...sources.values()];
}
