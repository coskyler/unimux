export const htmlStart = /<(?=[a-z!/]|$)/i;

// A quoted attribute can contain angle brackets, including the final character of a chunk.
const unfinishedTag = /<[!/]?(?:[a-z][a-z0-9-]*(?:[\s/](?:[^<>"'`]|"[^"]*"|'[^']*')*(?:"[^"]*|'[^']*)?)?)?$/i;

export function unfinishedTagStart(source: string, protectedRanges: {start: number; end: number}[]) {
  let offset = 0;
  while (offset < source.length) {
    const match = unfinishedTag.exec(source.slice(offset));
    if (!match) return;
    const start = offset + match.index;
    const protectedRange = protectedRanges.find(range => range.start <= start && start < range.end);
    if (protectedRange) {
      offset = protectedRange.end;
      continue;
    }
    let unescaped = start;
    while (source[unescaped - 1] === "\\") unescaped--;
    if ((start - unescaped) % 2 === 0) return start;
    offset = start + 1;
  }
}
