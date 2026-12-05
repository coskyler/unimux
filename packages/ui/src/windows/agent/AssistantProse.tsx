import { lazy, memo, Suspense, useDeferredValue } from "react";
import type { WebCitation } from "@unimux/agent-protocol";

const Markdown = lazy(() => import("./AssistantMarkdown"));
export const AssistantProse = memo(function AssistantProse({text,citations,itemId,sessionId="",online=true}: {text:string; citations?:WebCitation[]; itemId?:string;sessionId?:string;online?:boolean}) {
  const body = useDeferredValue(text);
  return <>{body !== text && <span hidden data-incomplete-body/>}<Suspense fallback={<p className="agent-prose-fallback">{body}</p>}><Markdown text={body} citations={citations} itemId={itemId} sessionId={sessionId} online={online}/></Suspense></>;
});
