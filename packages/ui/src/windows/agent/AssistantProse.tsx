import { lazy, memo, Suspense, useDeferredValue } from "react";
import type { WebCitation } from "@unimux/agent-protocol";

const Markdown = lazy(() => import("./AssistantMarkdown"));
export const AssistantProse = memo(function AssistantProse({text,citations}: {text:string; citations?:WebCitation[]}) {
  const body = useDeferredValue(text);
  return <Suspense fallback={<p className="agent-prose-fallback">{body}</p>}><Markdown text={body} citations={citations}/></Suspense>;
});
