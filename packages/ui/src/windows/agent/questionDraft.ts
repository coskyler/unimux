import { isObject, type JsonValue } from "../registry";
import { attachmentSchema, type Attachment, type Question } from "@unimux/daemon-protocol";

export type QuestionDraft = { selected: string[]; other?: string };
export type SavedQuestionDraft = { requestId: string; index: number; answers: Record<string, QuestionDraft>; attachments?: Attachment[] };

export function readQuestionDraft(value: JsonValue | undefined): SavedQuestionDraft | undefined {
  if (!isObject(value) || typeof value.requestId !== "string" || !value.requestId ||
      typeof value.index !== "number" || !Number.isSafeInteger(value.index) || value.index < 0 || !isObject(value.answers)) return;
  const answers = Object.entries(value.answers).flatMap(([id, draft]) => {
    if (!isObject(draft) || !Array.isArray(draft.selected) ||
        !draft.selected.every(v => typeof v === "string") ||
        (draft.other !== undefined && (typeof draft.other !== "string"))) return [];
    return [[id, { selected: draft.selected as string[], ...(typeof draft.other === "string" && { other: draft.other }) }] as const];
  });
  const attachments = attachmentSchema.array().safeParse(value.attachments);
  return { requestId: value.requestId, index: value.index, answers: Object.fromEntries(answers), ...(attachments.success && attachments.data.length && { attachments: attachments.data }) };
}

export function persistedAnswers(questions: Question[], drafts: ReadonlyMap<string, QuestionDraft>) {
  return Object.fromEntries(questions.flatMap(q => {
    const draft = drafts.get(q.id);
    return !q.secret && draft ? [[q.id, { selected: draft.selected, ...(draft.other !== undefined && { other: draft.other }) }]] : [];
  }));
}
