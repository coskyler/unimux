import { lazy, memo, Suspense, useDeferredValue } from "react";
import type { WebCitation } from "@unimux/agent-protocol";

const Markdown = lazy(() => import("./AssistantMarkdown"));
type Props = {
  text: string;
  citations?: WebCitation[];
  sessionId?: string;
  online?: boolean;
  settled?: boolean;
};

export const AssistantProse = memo(function AssistantProse({ text, citations, sessionId = "", online = true, settled = true }: Props) {
  const body = useDeferredValue(text);
  return <>
    {body !== text && <span hidden data-incomplete-body/>}
    <Suspense fallback={<p className="agent-prose-fallback">{body}</p>}>
      <Markdown text={body} citations={citations} sessionId={sessionId} online={online} settled={settled && body === text}/>
    </Suspense>
  </>;
});
