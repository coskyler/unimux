import { optionSelectionsSchema } from "@unimux/daemon-protocol";
import { isObject, type JsonValue } from "../registry";
import { readQuestionDraft } from "./questionDraft";
import { readAttachments, readDraftIntent, readPending, readWithdrawal, type AgentState } from "./useAgentChat";

export function readAgentState(value: JsonValue): AgentState | undefined {
  if (!isObject(value)) return;
  const pending = readPending(value.pending);
  if (value.pending !== undefined && !pending) return;
  const questionDraft = readQuestionDraft(value.questionDraft);
  const withdrawal = readWithdrawal(value.withdrawal);
  if (value.withdrawal !== undefined && !withdrawal) return;
  const attachments = readAttachments(value.attachments);
  if (!attachments) return;
  const draft = value.draft;
  if (draft !== undefined && typeof draft !== "string") return;
  const draftIntent = readDraftIntent(value.draftIntent, draft ?? pending?.text ?? "");
  const composer = { ...(draft !== undefined && { draft }), ...(draftIntent && { draftIntent }), ...(attachments.length && { attachments }), ...(pending && { pending }) };
  if (value.mode === "session" && typeof value.sessionId === "string" &&
    value.sessionId.length > 0 && value.sessionId.length <= 128) {
    return { mode: "session", sessionId: value.sessionId, ...composer, ...(questionDraft && { questionDraft }), ...(withdrawal && { withdrawal }) };
  }
  if (value.mode === "setup" &&
    (value.loginId === undefined || (typeof value.loginId === "string" && !!value.loginId)) &&
    (value.cwd === undefined || (typeof value.cwd === "string" && value.cwd.length > 0 && value.cwd.length <= 32768))) {
    return {
      mode: "setup",
      ...composer,
      ...(typeof value.model === "string" && !!value.model ? { model: value.model } : {}),
      ...(value.optionsInherited === true && { optionsInherited: true }),
      ...(optionSelectionsSchema.safeParse(value.options).success ? { options: optionSelectionsSchema.parse(value.options) } : {}),
      ...(value.loginId !== undefined ? { loginId: value.loginId } : {}),
      ...(typeof value.cwd === "string" && { cwd: value.cwd }),
    };
  }
}
