import type { Element as HastElement, Root as HastRoot } from "hast";
import type { Nodes, Root } from "mdast";
import { parse, parseFragment, serialize, type DefaultTreeAdapterMap as Html } from "parse5";
import { parseSrcset, stringifySrcset } from "srcset";
import type { Plugin } from "unified";
import type { VFile } from "vfile";
import { localFilePath } from "@unimux/daemon-protocol";
import { unfinishedTagStart } from "./streamingHtml";

export type WidgetSegment = { source: string; start: number; complete: boolean; document: boolean };

declare module "vfile" {
  interface DataMap { htmlWidgets: WidgetSegment[] }
}
declare module "hast" {
  interface ElementData { htmlWidget?: WidgetSegment }
}

// Elements with native transcript semantics. Anything requiring an independent
// style, scripting or form context is rendered by the browser in its own document.
const passive = new Set("a abbr b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td th thead tfoot time tr u ul var wbr article aside header footer main nav hgroup".split(" "));
const attributes = new Set("alt colspan datetime dir height href id lang open reversed rowspan scope src start title width".split(" "));
const voidTags = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const documentStart = /^\s*(?:<!doctype\s+html\b|<(?:html|head|body)(?:\s|>))/i;
const locations = { sourceCodeLocationInfo: true };

function elements(root: Html["parentNode"]): Html["element"][] {
  const result: Html["element"][] = [];
  function visit(parent: Html["parentNode"]) {
    for (const child of parent.childNodes) {
      if ("tagName" in child) {
        result.push(child);
        visit("content" in child ? child.content : child);
      }
    }
  }
  visit(root);
  return result;
}

function needsFrame(el: Html["element"]): boolean {
  return !passive.has(el.tagName) || el.attrs.some(a => !attributes.has(a.name) ||
    (a.name === "href" || a.name === "src") && /^(?:data|javascript|blob):/i.test(a.value.trim())) ||
    el.childNodes.some(child => "tagName" in child && needsFrame(child));
}

function afterHtmlTrivia(text: string) {
  let rest = text.trimStart();
  while (rest.startsWith("<!--")) {
    const end = rest.indexOf("-->", 4);
    if (end < 0) break;
    rest = rest.slice(end + 3).trimStart();
  }
  return rest;
}

function markdownFollows(text: string) {
  const rest = afterHtmlTrivia(text);
  if (!rest || rest === "<" || rest.startsWith("<!--") || rest.startsWith("<!") && !rest.includes(">")) return false;
  // The HTML parser drops unfinished opening tags, including quoted attributes
  // containing a literal '>'. A Markdown autolink or literal '<' in prose survives.
  return !rest.startsWith("<") || parseFragment(rest).childNodes.length > 0;
}

type Range = { start: number; end: number };
function markdownRanges(tree: Nodes) {
  const html: Range[] = [], code: Range[] = [], math: Range[] = [];
  function visit(node: Nodes) {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === "html") html.push({ start, end });
      if (node.type === "math" || node.type === "inlineMath") math.push({ start, end });
      if (node.type === "code" || node.type === "inlineCode") code.push({ start, end });
    }
    if ("children" in node) node.children.forEach(visit);
  }
  visit(tree);
  return { html, code, math };
}

// CommonMark can split one HTML element across several Markdown blocks. Index
// browser-parsed source spans, then substitute only within Markdown's raw HTML.
export const remarkHtmlWidgets: Plugin<[{ settled: boolean; streaming: boolean }], Root> = function ({ settled, streaming }) {
  return (tree, file) => {
    const rawSource = String(file), ranges = markdownRanges(tree);
    const tail = streaming ? unfinishedTagStart(rawSource, [...ranges.code, ...ranges.html, ...ranges.math]) : undefined;
    const source = tail === undefined ? rawSource : rawSource.slice(0, tail);
    const widgets: WidgetSegment[] = [], pieces: string[] = [];
    let consumed = 0;
    let index = 0;
    let indexed: { start: number; element: Html["element"]; base: number }[] = [];
    type Group = Range & { closed: boolean; document: boolean; framed: boolean };
    const groups: Group[] = [];
    function add(group: Group) {
      const { start, end, closed, document, framed } = group;
      const last = groups.at(-1);
      if (last && !document && !afterHtmlTrivia(source.slice(last.end, start))) {
        last.end = end;
        last.closed = closed;
        last.framed ||= framed;
      } else groups.push(group);
      consumed = end;
    }
    for (const range of ranges.html) {
      if (range.end <= consumed) continue;
      const raw = source.slice(range.start, range.end);
      if (documentStart.test(raw)) {
        const nodes = elements(parse(source.slice(range.start), locations));
        const container = ["html", "body", "head"].map(tag => nodes.find(node =>
          node.tagName === tag && node.sourceCodeLocation?.startTag)).find(Boolean);
        const close = container?.sourceCodeLocation?.endTag;
        add({ start: range.start, end: close ? range.start + close.endOffset : source.length, closed: !!close, document: true, framed: true });
        continue;
      }
      if (!/<[a-z]/i.test(raw)) continue;
      // Start a fresh HTML parse if earlier Markdown (e.g. a fenced script)
      // caused the fragment parser to treat this real opening tag as text.
      while (indexed[index] && indexed[index]!.start < range.start) index++;
      if (!indexed[index] || indexed[index]!.start >= range.end) {
        index = 0;
        indexed = elements(parseFragment(source.slice(range.start), locations)).flatMap(element => {
          const location = element.sourceCodeLocation?.startTag;
          return location ? [{ start: range.start + location.startOffset, element, base: range.start }] : [];
        }).sort((a,b) => a.start - b.start);
      }
      while (indexed[index] && indexed[index]!.start < range.end) {
        const { start, element, base } = indexed[index++]!;
        if (start < consumed) continue;
        const loc = element.sourceCodeLocation!;
        const end = base + loc.endOffset;
        if (end <= start || ranges.code.some(code => code.start < end && code.end > start)) continue;
        const closed = !!loc.endTag || voidTags.has(element.tagName) ||
          element.namespaceURI !== "http://www.w3.org/1999/xhtml" && source.slice(start,end).endsWith("/>");
        add({ start, end, closed, document: false, framed: needsFrame(element) });
      }
    }
    consumed = 0;
    for (const [i, group] of groups.entries()) {
      if (!group.framed) continue;
      const { start, end, document } = group;
      // Whitespace, a comment or the beginning of another tag can still be
      // followed by a sibling script. Only a Markdown boundary settles the group.
      const complete = settled || group.closed && (i + 1 < groups.length || markdownFollows(source.slice(end)));
      pieces.push(source.slice(consumed, start), `<unimux-widget data-slot="${widgets.length}"></unimux-widget>`);
      widgets.push({ start, source: source.slice(start, end), complete, document });
      consumed = end;
    }
    if (!widgets.length && tail === undefined) return;
    file.data.htmlWidgets = widgets;
    return this.parse(pieces.join("") + source.slice(consumed)) as Root;
  };
};

// Only passive markup is ever materialized in the application document.
export function rehypeTranscriptHtml() {
  return (tree: HastRoot, file: VFile) => {
    function visit(parent: HastRoot | HastElement) {
      parent.children = parent.children.filter(node => {
        if (node.type !== "element") return true;
        if (node.tagName === "unimux-widget") {
          const widget = file.data.htmlWidgets?.[Number(node.properties.dataSlot)];
          if (!widget) return false;
          node.tagName = "span"; node.properties = {}; node.data = { htmlWidget: widget };
        } else if (!passive.has(node.tagName) && node.tagName !== "input") return false;
        else {
          // remark-gfm's task checkbox is the only Markdown-generated control.
          if (node.tagName === "input" && !(node.properties.type === "checkbox" && node.properties.disabled)) return false;
          for (const key of Object.keys(node.properties)) {
            if (!attributes.has(key.toLowerCase()) && !["id","className","ariaLabel","ariaDescribedBy","ariaHidden","dataFootnoteRef","dataFootnoteBackref","checked","disabled","type","align"].includes(key)) delete node.properties[key];
          }
        }
        visit(node);
        return true;
      }) as typeof parent.children;
    }
    visit(tree);
  };
}

export async function widgetMarkup(widget: WidgetSegment, resolveFile: (source: string) => Promise<string>) {
  const root = widget.document ? parse(widget.source) : parseFragment(widget.source);
  const nodes = elements(root);
  if (!widget.complete) {
    for (const node of nodes) {
      if (node.tagName === "script" || node.tagName === "meta" && node.attrs.some(a =>
        a.name === "http-equiv" && a.value.toLowerCase() === "refresh")) {
        const parent = node.parentNode;
        if (parent) parent.childNodes = parent.childNodes.filter(child => child !== node);
        node.attrs = [];
      } else node.attrs = node.attrs.filter(attr => !attr.name.startsWith("on"));
    }
  }
  const base = nodes.find(node => node.tagName === "base")?.attrs.find(a => a.name === "href")?.value;
  const remoteBase = !!base && /^https?:\/\//i.test(base);
  let rewritten = !widget.complete;
  function resolve(url: string) {
    if (remoteBase || !localFilePath(url)) return url;
    rewritten = true;
    return resolveFile(url).then(signed => signed + (url.match(/#.*$/)?.[0] ?? ""), () => url);
  }
  await Promise.all(nodes.flatMap(node => node.attrs.map(async attr => {
    if (["src","href","poster","data"].includes(attr.name)) attr.value = await resolve(attr.value);
    else if (attr.name === "srcset") {
      const candidates = parseSrcset(attr.value);
      attr.value = stringifySrcset(await Promise.all(candidates.map(async item => ({ ...item, url: await resolve(item.url) }))));
    }
  })));
  return rewritten ? serialize(root) : widget.source;
}
