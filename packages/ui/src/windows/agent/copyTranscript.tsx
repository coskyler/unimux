import type { ReactNode } from "react";
import type { ConversationItem } from "@unimux/agent-protocol";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AgentClient } from "../../agentClient/client";
import { AgentClientContext } from "../../agentClient/context";
import { readCompleteItem } from "../../agentClient/content";
import type { SessionState } from "../../agentClient/session";
import { TimelineItem } from "./TimelineItem";
import { itemTurn, projectTimeline } from "./timelineModel";
import type { TranscriptHistory } from "./transcriptHistory";

// Select All includes previously revealed pages even if their DOM has been recycled.
// Render a page at a time to reuse the transcript's Markdown, disclosures and labels.
export async function copyRevealedText(
  history: TranscriptHistory,
  client: AgentClient,
  data: SessionState,
  expanded: ReadonlySet<string>,
  rendered: ReadonlyMap<string, string>,
) {
  const host = document.createElement("div");
  host.className = "agent-transcript-copy";
  host.inert = true;
  document.body.append(host);
  const root = createRoot(host);
  const parts: BlobPart[] = [];
  const headers = new Set<string>();
  try {
    const project = (items: readonly ConversationItem[]) => projectTimeline({ ...data, items }, expanded,
      { live: true, sending: false, stopping: false });
    for await (const page of history.revealedItems()) {
      let items = page;
      let timeline = project(items);
      const initialLabels = new Map(timeline.entries.flatMap(entry => entry.kind === "work" ? [[entry.id, entry.label] as const] : []));
      // A provisional reply can become a question. Reapply the same visibility
      // rules as the live transcript after resolving the currently visible bodies.
      const loaded = new Map<string, ConversationItem>();
      for (;;) {
        const replacements = new Map<string, ConversationItem>();
        for (const entry of timeline.entries) {
          if (entry.kind === "item" && entry.item.deferred && !rendered.has(entry.id) && !loaded.has(entry.id)) {
            const full = await readCompleteItem(client, entry.item);
            loaded.set(entry.id, full);
            if (full.revision !== entry.item.revision) replacements.set(entry.id, full);
          }
        }
        if (!replacements.size) break;
        items = items.map(item => replacements.get(item.id) ?? item);
        timeline = project(items);
      }
      const nodes: ReactNode[] = [];
      for (const entry of timeline.entries) {
        if (entry.kind === "work" && headers.has(entry.id)) continue;
        if (entry.kind === "work") {
          if (!items.some((item) => itemTurn(item) === entry.id.slice(5))) continue;
          headers.add(entry.id);
        }
        const labelChanged = entry.kind === "work" && initialLabels.get(entry.id) !== entry.label;
        const text = labelChanged ? undefined : rendered.get(entry.id);
        if (text !== undefined || entry.kind === "work")
          nodes.push(<div key={entry.id}>{text ?? (entry.kind === "work" && entry.label)}</div>);
        else {
          nodes.push(
            <TimelineItem
              key={entry.id}
              item={loaded.get(entry.id) ?? entry.item}
              nested={entry.nested}
              blocked={entry.blocked}
              online={false}
              stopping={false}
            />,
          );
        }
      }
      flushSync(() => root.render(<AgentClientContext value={client}>{nodes}</AgentClientContext>));
      // Lazy Markdown may still be showing its plain-text fallback, which also
      // contains the complete message.
      if (host.innerText) parts.push(host.innerText, "\n");
    }
    return new Blob(parts, { type: "text/plain" });
  } finally {
    root.unmount();
    host.remove();
  }
}
