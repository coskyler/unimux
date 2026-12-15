import type { PopupItem } from "./PopupList";

function compact(text: string) {
  return text.replace(/[\s\p{P}]/gu, "");
}

function fuzzyMatch(text: string, parts: string[]) {
  let start = 0;
  for (const part of parts) {
    const index = text.indexOf(part, start);
    if (index < 0) return false;
    start = index + part.length;
  }
  return true;
}

export function searchPopupItems(items: readonly PopupItem[], query: string): readonly PopupItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;

  const joined = compact(needle);
  const terms = needle.split(/\s+/).map(compact).filter(Boolean);
  // Keep consecutive digits together so "63" can't skip over the 2 in "6.2.3".
  const fuzzyTerms = terms.map(term => term.match(/\p{N}+|./gu) ?? []);

  function rank(item: PopupItem) {
    const fields = [item.name.toLowerCase()];
    if (item.group) fields.push(item.group.toLowerCase());
    if (fields.includes(needle)) return 0;
    if (fields.some(field => field.startsWith(needle))) return 1;
    if (fields.some(field => field.includes(needle))) return 2;
    if (!joined) return;

    const normalized = fields.map(compact);
    if (normalized.some(field => field.includes(joined))) return 3;
    if (terms.every(term => normalized.some(field => field.includes(term)))) return 4;
    if (fuzzyTerms.every(parts => normalized.some(field => fuzzyMatch(field, parts)))) return 5;
  }

  const matches = items.flatMap(item => {
    const score = rank(item);
    return score === undefined ? [] : [{ item, score }];
  }).sort((a, b) => a.score - b.score);

  // Each login stays together, ordered by its best match.
  const groups = new Map<string | undefined, PopupItem[]>();
  for (const { item } of matches) {
    const key = item.groupId ?? item.group;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()].flat();
}
