import { CircleAlert } from "lucide-react";
import type { ConversationItem } from "@unimux/daemon-protocol";

function readableError(text: string): string {
  if (!text.startsWith("{")) return text;
  try {
    const value = JSON.parse(text);
    const message = value?.error?.message ?? value?.message;
    return typeof message === "string" ? message : text;
  } catch {
    return text;
  }
}

export function TurnFailure({ item }: { item: Extract<ConversationItem, {type:"session.status"}> }) {
  const detail = readableError((item.error ?? "").trim());
  const short = detail.split("\n")[0]?.slice(0, 160) ?? "";
  const summary = item.errorCode === "rate_limit" ? "The provider reached its rate limit." :
    short || "The provider couldn’t finish this response.";
  return (
    <div className="agent-failure" role="group" aria-label="Response error">
      <CircleAlert size={15} aria-hidden="true" />
      <div>
        <p>{summary}</p>
        {detail && detail !== summary && (
          <details><summary>Details</summary><pre>{detail}</pre></details>
        )}
      </div>
    </div>
  );
}
