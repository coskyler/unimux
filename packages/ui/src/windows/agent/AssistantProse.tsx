import { lazy, memo, Suspense, useDeferredValue, useState } from "react";
import type { WebCitation } from "@unimux/daemon-protocol";
import { htmlStart } from "./streamingHtml";

const Markdown = lazy(() => import("./AssistantMarkdown"));
type Props = {
  text: string;
  citations?: WebCitation[];
  sessionId?: string;
  online?: boolean;
  settled?: boolean;
  streaming?: boolean;
};

function ProseFallback({ text, streaming }: { text: string; streaming: boolean }) {
  const [startedStreaming] = useState(streaming);
  const firstTag = streaming || startedStreaming ? text.search(htmlStart) : -1;
  return <p className="agent-prose-fallback">{firstTag < 0 ? text : text.slice(0, firstTag)}</p>;
}

export const AssistantProse = memo(function AssistantProse({ text, citations, sessionId = "", online = true, settled = true, streaming = false }: Props) {
  const body = useDeferredValue(text);
  const partial = streaming || body !== text;
  return <>
    {body !== text && <span hidden data-incomplete-body/>}
    <Suspense fallback={<ProseFallback text={body} streaming={!!sessionId && partial}/>}>
      <Markdown text={body} streaming={partial} citations={citations} sessionId={sessionId} online={online} settled={settled && body === text}/>
    </Suspense>
  </>;
});
