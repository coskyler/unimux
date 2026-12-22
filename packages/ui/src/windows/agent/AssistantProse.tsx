import { createContext, useContext, lazy, memo, Suspense, useDeferredValue } from "react";
import type { WebCitation } from "@unimux/daemon-protocol";

const Markdown = lazy(() => import("./AssistantMarkdown"));
export const TranscriptCopyContext = createContext(false);

export function PendingMarkdown({source}: {source: string}) {
  return useContext(TranscriptCopyContext) ? source : <span data-layout-pending data-incomplete-body="loading"/>;
}

type Props = {
  text: string;
  citations?: WebCitation[];
  sessionId?: string;
  online?: boolean;
  settled?: boolean;
  streaming?: boolean;
};

export const AssistantProse = memo(function AssistantProse({ text, citations, sessionId = "", online = true, settled = true, streaming = false }: Props) {
  const copying = useContext(TranscriptCopyContext);
  const body = useDeferredValue(text);
  const partial = streaming || body !== text;
  return <>
    {body !== text && <span hidden data-incomplete-body="loading"/>}
    <Suspense fallback={<PendingMarkdown source={text}/>}>
      <Markdown text={body} streaming={!copying && partial} citations={citations} sessionId={sessionId} online={online} settled={settled && body === text}/>
    </Suspense>
  </>;
});
