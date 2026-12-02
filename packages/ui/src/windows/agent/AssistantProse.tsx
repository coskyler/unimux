import { lazy, memo, Suspense, useDeferredValue } from "react";
import type { WebCitation, MediaReference } from "@unimux/agent-protocol";

const Markdown = lazy(() => import("./AssistantMarkdown"));
export const AssistantProse = memo(function AssistantProse({text,citations,media,sessionId="",online=true}: {text:string; citations?:WebCitation[]; media?:MediaReference[];sessionId?:string;online?:boolean}) {
  const body = useDeferredValue(text);
  return <Suspense fallback={<p className="agent-prose-fallback">{body}</p>}><Markdown text={body} citations={citations} media={media} sessionId={sessionId} online={online}/></Suspense>;
});
