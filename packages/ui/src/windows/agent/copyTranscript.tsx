import type { ReactNode } from "react";
import type { ConversationItem } from "@unimux/daemon-protocol";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AgentClient } from "../../agentClient/client";
import { AgentClientContext } from "../../agentClient/context";
import { readCompleteItem } from "../../agentClient/content";
import type { SessionState } from "../../agentClient/session";
import { TranscriptCopyContext } from "./AssistantProse";
import { OpenWorkDetails } from "./WorkRow";
import { TimelineItem } from "./TimelineItem";
import { collectTurnFacts, itemTurn, projectTimeline } from "./timelineModel";
import type { TranscriptHistory } from "./transcriptHistory";

// Select All includes previously revealed pages even if their DOM has been recycled.
// Render a page at a time to reuse the transcript's Markdown, disclosures and labels.
export async function copyRevealedText(
  history: TranscriptHistory,
  client: AgentClient,
  data: SessionState,
  expanded: ReadonlySet<string>,
  rendered: ReadonlyMap<string, string>,
  openDetails: Set<string>,
) {
  const host = document.createElement("div");
  host.className = "agent-transcript-copy";
  host.inert = true;
  document.body.append(host);
  const root = createRoot(host);
  const parts: BlobPart[] = [];
  const headers = new Set<string>();
  try {
    const pages = history.revealedPages();
    const facts = collectTurnFacts([]);
    const changedHeaders = new Set<string>();
    // A streaming reply can settle as a question during copy. Resolve these
    // mutable rows before folding any page, including earlier commentary.
    const streams = new Map<string, { item: ConversationItem; text?: Blob }>();
    for await (const page of pages()) {
      const items = [...page];
      for (const [index, item] of page.entries()) {
        if (item.type === "message.assistant" && item.streaming && item.deferred && !rendered.has(item.id)) {
          const full = await readCompleteItem(client, item);
          if (full.revision !== item.revision) changedHeaders.add(`work:${item.turnId}`);
          const snapshot = full.type === "message.assistant" ? {item: {...full, text: ""}, text: new Blob([full.text])} : {item: full};
          streams.set(item.id, snapshot);
          items[index] = snapshot.item;
        }
      }
      collectTurnFacts(items, facts);
    }
    for await (const page of pages()) {
      const items = [...page];
      for (const [index, item] of page.entries()) {
        const stream = streams.get(item.id);
        if (!stream) continue;
        items[index] = stream.text && stream.item.type === "message.assistant"
          ? {...stream.item, text: await stream.text.text()} : stream.item;
        streams.delete(item.id);
      }
      const timeline = projectTimeline({ ...data, items }, expanded, { live: true, sending: false, stopping: false }, facts);
      const nodes: ReactNode[] = [];
      for (const entry of timeline.entries) {
        if (entry.kind === "work" && headers.has(entry.id)) continue;
        if (entry.kind === "work") {
          if (!items.some((item) => itemTurn(item) === entry.id.slice(5))) continue;
          headers.add(entry.id);
        }
        const labelChanged = changedHeaders.has(entry.id);
        const text = labelChanged ? undefined : rendered.get(entry.id);
        if (text !== undefined || entry.kind === "work")
          nodes.push(<div key={entry.id}>{text ?? (entry.kind === "work" && entry.label)}</div>);
        else {
          nodes.push(
            <TimelineItem
              key={entry.id}
              item={entry.item.deferred ? await readCompleteItem(client, entry.item) : entry.item}
              nested={entry.nested}
              blocked={entry.blocked}
              online={false}
              stopping={false}
            />,
          );
        }
      }
      flushSync(() => root.render(
        <AgentClientContext value={client}>
          <TranscriptCopyContext value><OpenWorkDetails value={openDetails}>{nodes}</OpenWorkDetails></TranscriptCopyContext>
        </AgentClientContext>,
      ));
      if (host.innerText) parts.push(new Blob([host.innerText, "\n"]));
    }
    return new Blob(parts, { type: "text/plain" });
  } finally {
    root.unmount();
    host.remove();
  }
}
