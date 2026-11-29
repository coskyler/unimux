import { CircleAlert } from "lucide-react";
import type { TranscriptRow } from "../../agentClient/session";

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

export function TurnFailure({ row }: { row: TranscriptRow }) {
  const detail = readableError(row.text.trim());
  const short = detail.split("\n")[0]?.slice(0, 160) ?? "";
  const summary = row.errorCode === "rate_limit" ? "The provider reached its rate limit." :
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
