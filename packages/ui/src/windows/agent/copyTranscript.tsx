import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AgentClient } from "../../agentClient/client";
import { AgentClientContext } from "../../agentClient/context";
import { readItemFields } from "../../agentClient/content";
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
    for await (const items of history.revealedItems()) {
      const timeline = projectTimeline({ ...data, items }, expanded, {
        live: true,
        sending: false,
        stopping: false,
      });
      const nodes: ReactNode[] = [];
      for (const entry of timeline.entries) {
        if (entry.kind === "work" && headers.has(entry.id)) continue;
        if (entry.kind === "work") {
          if (!items.some((item) => itemTurn(item) === entry.id.slice(5))) continue;
          headers.add(entry.id);
        }
        const text = rendered.get(entry.id);
        if (text !== undefined || entry.kind === "work")
          nodes.push(<div key={entry.id}>{text ?? (entry.kind === "work" && entry.label)}</div>);
        else {
          const item = entry.item.deferred
            ? { ...entry.item, ...(await readItemFields(client, entry.item)), deferred: undefined }
            : entry.item;
          nodes.push(
            <TimelineItem
              key={entry.id}
              item={item}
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
