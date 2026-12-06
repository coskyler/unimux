import { localFilePath, webLinkUrl, type WebCitation } from "@unimux/agent-protocol";
import { Check, Copy } from "lucide-react";
import { isValidElement, lazy, Suspense, memo, useRef, useMemo, useState, type ReactNode, type ComponentProps } from "react";
import Markdown, { defaultUrlTransform, type Components, type ExtraProps } from "react-markdown";
import type { Element } from "hast";
import type { Nodes } from "mdast";
import remarkMath from "@ziloen/remark-math";
import rehypeRaw from "rehype-raw";
import { remarkHtmlWidgets, rehypeTranscriptHtml } from "./markdownHtml";
import { htmlStart } from "./streamingHtml";
import { HtmlWidget } from "./HtmlWidget";
import remarkGfm from "remark-gfm";
import { IconButton } from "../../design/Button";
import { TranscriptImage, type ImageDimensions } from "./TranscriptImage";
import { MarkdownFile, MarkdownFileLink } from "./MarkdownFile";
import { CitationGroup, WebLink } from "./WebLink";

const TranscriptMath = lazy(() => import("./TranscriptMath"));
const CodeHighlight = lazy(() => import("./CodeHighlight"));

function CodeBlock({ children }: { children: ReactNode }) {
  const code = useRef<HTMLPreElement>(null);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed">();
  const language = isValidElement<{ className?: string; children?: ReactNode }>(children)
    ? children.props.className?.match(/(?:^|\s)language-([^\s]+)/)?.[1]
    : undefined;

  const text = isValidElement<{children?:ReactNode}>(children) && typeof children.props.children === "string" ? children.props.children : undefined;

  async function copy() {
    if (!code.current) return;
    const text = (code.current.textContent ?? "").replace(/\n$/, "");
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus("copied");
    } catch {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(code.current);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setCopyStatus("failed");
    }
  }

  return (
    <div className="agent-code">
      <div className="agent-code-header">
        <span>{language ?? "Code"}</span>
        {copyStatus === "failed" && <span role="status">Code selected. Press your copy shortcut.</span>}
        <IconButton aria-label={copyStatus === "copied" ? "Code copied" : "Copy code"} title="Copy code" onClick={() => void copy()}>
          {copyStatus === "copied" ? <Check size={13} /> : <Copy size={13} />}
        </IconButton>
      </div>
      <pre className="scroll-x" ref={code}>{language && !/^(?:txt|text|plaintext)$/i.test(language) && text !== undefined ? <Suspense fallback={children}><CodeHighlight language={language} text={text}/></Suspense> : children}</pre>
    </div>
  );
}

const renderLink = ({ children, href, node: _node, ...props }: ComponentProps<"a"> & ExtraProps) => href?.startsWith("#") ?
    <a {...props} href={href} className="agent-link" onClick={event => {
      event.preventDefault();
      const target = event.currentTarget.closest(".agent-markdown")?.querySelector(`#${CSS.escape(href.slice(1))}`);
      target?.scrollIntoView({ block: "nearest" });
    }}>{children}</a> :
    href ? <WebLink href={href}>{children}</WebLink> : <span>{children}</span>;

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ children, node: _node, ...props }) => <div className="agent-table scroll-x" role="region" aria-label="Table" tabIndex={0}><table {...props}>{children}</table></div>,
};
const extensions = [remarkGfm];
const mathExtensions = [remarkGfm, remarkMath];

function mathElement(_state: unknown, node: Extract<Nodes, {type: "inlineMath" | "math"}>): Element {
  return {
    type: "element",
    tagName: "span",
    properties: {className: [node.type === "math" ? "math-display" : "math-inline"]},
    children: [{type: "text", value: node.value}],
  };
}
const mathOptions = {handlers: {inlineMath: mathElement, math: mathElement}};

type MarkdownMedia = { sessionId: string; online: boolean; settled: boolean; streaming: boolean };

function markdownUrl(url: string) {
  return defaultUrlTransform(url) || (localFilePath(url) ? url : "");
}

function RemoteImage({url, alt, dimensions}: {url: string; alt: string; dimensions: ImageDimensions}) {
  const [failed, setFailed] = useState(false);
  if (failed) return <WebLink href={url}>{alt}</WebLink>;
  return <span className="agent-image">
    <TranscriptImage imageKey={url} url={url} alt={alt} dimensions={dimensions} referrerPolicy="no-referrer" onError={() => setFailed(true)}/>
  </span>;
}

const MarkdownBlock = memo(function MarkdownBlock({text, sessionId, online, settled, streaming}:{text:string}&MarkdownMedia) {
  const renderers = useMemo<Components>(() => ({
    ...components,
    span: ({node, ...props}) => {
      if (node?.data?.htmlWidget) return <HtmlWidget widget={node.data.htmlWidget} sessionId={sessionId} online={online}/>;
      if ((props.className === "math-inline" || props.className === "math-display") && typeof props.children === "string") {
        return <Suspense fallback={props.children}><TranscriptMath tex={props.children} display={props.className === "math-display"}/></Suspense>;
      }
      return <span {...props}/>;
    },
    img: ({src, alt, width, height, title}) => {
      const dimensions = { width, height, title };
      const local = src && localFilePath(src);
      if (local && sessionId) return <MarkdownFile key={src} sessionId={sessionId}
        source={src} dimensions={dimensions} alt={alt ?? ""} online={online}/>;
      const url = src && webLinkUrl(src);
      const label = alt || "Image";
      if (!url) return <span className="agent-muted">{label} — Media unavailable</span>;
      return url.protocol === "https:" ? <RemoteImage dimensions={dimensions} key={url.href} url={url.href} alt={label}/> :
        <WebLink href={url.href}>{label}</WebLink>;
    },
    a: props => {
      const local = props.href && localFilePath(props.href);
      return local && sessionId ? <MarkdownFileLink key={props.href} sessionId={sessionId} source={props.href!}>{props.children}</MarkdownFileLink> : renderLink(props);
    },
  }), [sessionId, online]);
  const html = !!sessionId && htmlStart.test(text);
  const plugins = /\$|\\\(|\\\[/.test(text) ? mathExtensions : extensions;
  return <Markdown skipHtml={!html} remarkRehypeOptions={mathOptions} remarkPlugins={html ? [...plugins, [remarkHtmlWidgets, { settled, streaming }]] : plugins}
    rehypePlugins={html ? [rehypeRaw, rehypeTranscriptHtml] : undefined} components={renderers} urlTransform={markdownUrl}>{text}</Markdown>;
});

// Only split unambiguous top-level blocks. Complex CommonMark constructs retain
// a single document (reference links, lists, quotes, indented code, HTML, display math).
function markdownBlocks(text:string): string[] {
  if (htmlStart.test(text) || /\$\$|\\\[/.test(text)) return [text];
  if (/^ {0,3}(?:\[.*?\]:|>|<|[-+*] |[0-9]+[.)] |\t| {4})|\[\^|\r/m.test(text)) return [text];
  const blocks:string[] = [];
  let start=0, offset=0, blank=false, fence:string|undefined;
  for (const line of text.split("\n")) {
    const marker=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0]===fence[0] && marker[1]!.length>=fence.length && !marker[2]!.trim()) fence=undefined;
    } else if (!line.trim()) blank=true;
    else {
      if (blank && offset>start && !/^\s/.test(line)) {blocks.push(text.slice(start,offset));start=offset;}
      blank=false;
      if (marker && (marker[1]![0]==="~" || !marker[2]!.includes("`"))) fence=marker[1];
    }
    offset+=line.length+1;
  }
  blocks.push(text.slice(start));
  return blocks;
}
export default memo(function AssistantMarkdown({ text, citations, sessionId, online, settled, streaming }: { text: string; citations?: readonly WebCitation[] }&MarkdownMedia) {
  const blocks = markdownBlocks(text);
  return <div className="agent-markdown">{blocks.map((block,index)=><MarkdownBlock key={index} text={block} sessionId={sessionId} online={online} settled={settled} streaming={streaming && index === blocks.length - 1}/>)}
    {citations && <CitationGroup citations={citations} />}
  </div>;
});
