import { Check, Copy } from "lucide-react";
import { isValidElement, memo, useRef, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { IconButton } from "../../design/Button";

function CodeBlock({ children }: { children: ReactNode }) {
  const code = useRef<HTMLPreElement>(null);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed">();
  const language = isValidElement<{ className?: string }>(children)
    ? children.props.className?.match(/(?:^|\s)language-([^\s]+)/)?.[1]
    : undefined;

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
      <pre ref={code}>{children}</pre>
    </div>
  );
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ children }) => <div className="agent-table" role="region" aria-label="Table" tabIndex={0}><table>{children}</table></div>,
  a: ({ children, href }) => <span className="agent-link" title={href}>{children}</span>,
  img: ({ alt }) => alt ? <span>{alt}</span> : null,
};
const extensions = [remarkGfm];

export default memo(function AssistantMarkdown({ text }: { text: string }) {
  return <div className="agent-markdown"><Markdown skipHtml remarkPlugins={extensions} components={components}>{text}</Markdown></div>;
});
