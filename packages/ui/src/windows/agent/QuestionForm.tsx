import { AttachmentStrip } from "./AttachmentPreview";
import { ChevronLeft, ChevronRight, MessageSquare, Paperclip, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { attachmentKey, acceptsFileType, type FileTypeFilter, type Attachment, type PendingRequest, type Question } from "@unimux/daemon-protocol";
import { useAgentClient } from "../../agentClient/context";
import { errorText } from "../../agentClient/client";
import { stageAttachments } from "../../agentClient/upload";
import type { WindowProps } from "../registry";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { persistedAnswers, type SavedQuestionDraft, type QuestionDraft } from "./questionDraft";
import { IconButton } from "../../design/Button";
import { Input } from "../../design/Input";
import { useInteractionResponse } from "./useInteractionResponse";

type QuestionRequest = Extract<PendingRequest, { kind: "question" }>;
const EMPTY_DRAFT: QuestionDraft = { selected: [] };

function answerValues(draft: QuestionDraft) {
  // Selecting Other starts a draft, not an answer, until it contains text.
  return draft.other === undefined ? draft.selected :
    draft.other.trim() ? [...draft.selected, draft.other] : [];
}

function questionAnswers(questions: Question[], drafts: ReadonlyMap<string, QuestionDraft>) {
  return Object.fromEntries(questions.map(q => [q.id, answerValues(drafts.get(q.id) ?? EMPTY_DRAFT)]));
}

// Only the oldest unresolved question request owns the composer panel. Its
// identity, not transcript updates or disclosure state, owns the local drafts.
export function PendingQuestions({ sessionId, requests, online, active, saved, onSave, attachmentTypes, attachmentsReady, runTask }: {
  sessionId: string;
  requests: readonly QuestionRequest[];
  online: boolean;
  active: boolean;
  saved?: SavedQuestionDraft;
  attachmentTypes: FileTypeFilter;
  attachmentsReady: boolean;
  runTask: WindowProps<never>["runTask"];
  onSave(draft?: SavedQuestionDraft): void;
}) {
  const request = requests[0];
  useEffect(() => { if (online && saved && !requests.some(item => item.id === saved.requestId)) onSave(); }, [online, saved, requests, onSave]);
  if (!request) return null;
  return <QuestionForm key={JSON.stringify([sessionId, request.id])} sessionId={sessionId}
    request={request} online={online} active={active} pendingCount={requests.length} attachmentTypes={request.responseMode === "message" ? attachmentTypes : []} attachmentsReady={attachmentsReady} runTask={runTask} saved={saved?.requestId === request.id ? saved : undefined} onSave={onSave}/>;
}

const CHOICE_INPUT = 'fieldset input:is([type="radio"], [type="checkbox"])';

function focusQuestionField(form: HTMLFormElement | null) {
  const field = form?.querySelector<HTMLInputElement>(`${CHOICE_INPUT}:checked`) ??
    form?.querySelector<HTMLInputElement>("fieldset input:not(:disabled)");
  field?.focus();
}

function QuestionForm({ sessionId, request, online, active, pendingCount, saved, onSave, attachmentTypes, attachmentsReady, runTask }: {
  sessionId: string;
  request: QuestionRequest;
  online: boolean;
  active: boolean;
  pendingCount: number;
  attachmentTypes: FileTypeFilter;
  attachmentsReady: boolean;
  runTask: WindowProps<never>["runTask"];
  saved?: SavedQuestionDraft;
  onSave(draft: SavedQuestionDraft): void;
}) {
  const [index, setIndex] = useState(saved?.index ?? 0);
  const [drafts, setDrafts] = useState<Map<string, QuestionDraft>>(() => new Map(Object.entries(saved?.answers ?? {}).filter(([id]) => request.questions.some(q => q.id === id && !q.secret))));
  const client = useAgentClient();
  const [attachments, setAttachments] = useState<Attachment[]>(() => request.responseMode === "message" ? saved?.attachments ?? [] : []);
  const [attaching, setAttaching] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string>();
  const [deferredAnswers, setDeferredAnswers] = useState<Record<string,string[]>>();
  const response = useInteractionResponse(sessionId, request.id, online);
  const { responding, error, respond } = response;
  const enabled = response.enabled && !attaching;
  useEffect(() => {
    if (!deferredAnswers || !attachmentsReady || !enabled) return;
    setDeferredAnswers(undefined);
    if (attachments.some(file => !acceptsFileType(attachmentTypes,file.mimeType))) { setAttachmentError("These attachments are not supported by the current provider."); return; }
    void respond({ answers: deferredAnswers, attachments });
  }, [deferredAnswers,attachmentsReady,enabled,attachments,attachmentTypes,respond]);
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const form = useRef<HTMLFormElement>(null);
  const focusNext = useRef(true);
  const questions = request.questions;
  const activeIndex = Math.min(index, questions.length - 1);
  const question = questions[activeIndex];

  useLayoutEffect(() => {
    if (!active || !enabled || !focusNext.current || !form.current) return;
    focusNext.current = false;
    const current = document.activeElement;
    // Do not take a caret away from a normal message or a popup.
    if (current instanceof HTMLElement && !form.current.contains(current) &&
      (current.closest('[role="dialog"], [role="menu"], [role="combobox"]') ||
        current instanceof HTMLTextAreaElement && current.value.length ||
        current instanceof HTMLInputElement && current.matches(':not([type="radio"], [type="checkbox"])'))) return;
    focusQuestionField(form.current);
  }, [activeIndex, active, enabled]);

  if (!question) return null;
  const activeQuestion = question;
  const draft = drafts.get(question.id) ?? EMPTY_DRAFT;
  const answers = questionAnswers(questions, drafts);
  const allAnswered = questions.every(q => answers[q.id]!.length > 0);
  const canAdvance = activeIndex < questions.length - 1 || allAnswered;
  const dismissLabel = request.responseMode === "message" ? "Dismiss" : "Cancel request";
  const hasNavigation = questions.length > 1;
  const needsConfirmation = question.multiple && !!question.options?.length;

  function save(nextIndex: number, nextDrafts: ReadonlyMap<string, QuestionDraft>, files = attachments) {
    const state = { requestId: request.id, index: nextIndex, answers: persistedAnswers(questions, nextDrafts), ...(files.length && { attachments: files }) };
    onSave(state);
  }

  function goToStep(next: number, nextDrafts = drafts) {
    if (!enabled || next < 0 || next >= questions.length) return;
    if (next === activeIndex) {
      focusQuestionField(form.current);
      return;
    }
    focusNext.current = true;
    setIndex(next);
    save(next, nextDrafts);
  }

  function advance(nextDrafts: ReadonlyMap<string, QuestionDraft>) {
    if (!enabled) return;
    const nextAnswers = questionAnswers(questions, nextDrafts);
    if (questions.every(q => nextAnswers[q.id]!.length > 0)) {
      if (attachments.length && !attachmentsReady) { setDeferredAnswers(nextAnswers); return; }
      if (attachments.some(file => !acceptsFileType(attachmentTypes,file.mimeType))) { setAttachmentError("These attachments are not supported by the current provider."); return; }
      void respond({ answers: nextAnswers, ...(attachments.length && { attachments }) });
      return;
    }
    goToStep(activeIndex + 1, new Map(nextDrafts));
  }

  function update(draft: QuestionDraft, complete = false) {
    setDeferredAnswers(undefined);
    const next = new Map(drafts).set(activeQuestion.id, draft);
    setDrafts(next);
    save(activeIndex, next);
    if (complete) advance(next);
  }

  async function attachFiles() {
    if (!enabled || !attachmentTypes.length) return;
    setDeferredAnswers(undefined);
    setAttaching(true);
    setAttachmentError(undefined);
    try {
      await runTask(async () => {
        const paths = await client.chooseAttachments() ?? [];
        if (!mounted.current) return;
        const files = [...attachments];
        await stageAttachments(client, paths, files, attachmentTypes, file => {
          if (!mounted.current) return;
          files.push(file);
          setAttachments([...files]);
          save(activeIndex, drafts, [...files]);
        });
      });
    } catch (error) { setAttachmentError(errorText(error)); }
    finally { setAttaching(false); }
  }
  function removeFile(key: string) {
    setDeferredAnswers(undefined);
    const files = attachments.filter(file => attachmentKey(file) !== key);
    setAttachments(files);
    save(activeIndex,drafts,files);
  }

  function onKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (!enabled || !active || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    // Keep native caret movement and text entry, including in the Other row.
    if (target.matches('input:not([type="radio"], [type="checkbox"]), textarea, select') || target.isContentEditable) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      goToStep(activeIndex + (event.key === "ArrowLeft" ? -1 : 1));
      return;
    }
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLInputElement>(CHOICE_INPUT));
    const focused = options.findIndex(option => option === target);
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      if (!options.length) return;
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const next = (focused < 0 ? direction === 1 ? 0 : options.length - 1 :
        (focused + direction + options.length) % options.length);
      options[next]!.focus();
      return;
    }
    if (event.key !== "Enter" || focused < 0) return;
    event.preventDefault();
    if (event.repeat) return;
    const option = options[focused]!;
    if (option.hasAttribute("data-other")) {
      if (!option.checked) option.click();
      else event.currentTarget.querySelector<HTMLInputElement>(".agent-question-other .input")?.focus();
    } else if (!activeQuestion.multiple) option.click();
    else if (answers[activeQuestion.id]!.length) advance(drafts);
  }

  return <section aria-label="Agent questions" className="agent-question-card" data-file-intake="ignore">
    <form ref={form} aria-busy={!!responding} className="agent-form agent-question-form" onKeyDown={onKeyDown} onSubmit={event => {
      event.preventDefault();
      if (answers[activeQuestion.id]!.length) advance(drafts);
    }}>
      <header className="agent-question-header">
        <span>{questions.length === 1 ? "Agent question" : "Agent questions"}</span>
        {pendingCount > 1 && <span aria-live="polite">{pendingCount} pending</span>}
        {!!attachmentTypes.length && <IconButton aria-label="Attach to answers" disabled={!enabled} onClick={()=>void attachFiles()}><Paperclip size={14}/></IconButton>}
        <IconButton aria-label={dismissLabel} disabled={!enabled}
          onClick={() => {
            setDeferredAnswers(undefined);
            void respond({ cancel: true });
          }}><X size={14} aria-hidden="true"/></IconButton>
      </header>
      <div className="agent-question-body scroll-y scroll-isolated" key={question.id}>
        <QuestionField question={question} draft={draft} disabled={!enabled} onChange={update}/>
      </div>
      <AttachmentStrip files={attachments} online={online} disabled={!enabled} removeSuffix=" from answers" onRemove={removeFile}/>

      {deferredAnswers && <small className="agent-muted agent-question-attachment-status">Checking attachment support…</small>}
      {attachmentError && <p className="agent-error" role="alert">{attachmentError}</p>}
      {(hasNavigation || needsConfirmation) && <div className="agent-question-footer">
        {hasNavigation ? <QuestionNavigation questions={questions} answers={answers} index={activeIndex}
          disabled={!enabled} onSelect={goToStep} canAdvance={canAdvance} onAdvance={()=>advance(drafts)}/> :
          <IconButton className="agent-question-confirm"
            aria-label="Confirm selections" disabled={!enabled || !allAnswered}
            onClick={()=>advance(drafts)}><ChevronRight size={16} aria-hidden="true"/></IconButton>}
      </div>}
      {error && <p role="alert" className="agent-error">{error}</p>}
    </form>
  </section>;
}

function QuestionNavigation({ questions, answers, index, disabled, onSelect, canAdvance, onAdvance }: {
  questions: Question[];
  answers: Record<string, string[]>;
  index: number;
  disabled: boolean;
  onSelect(index: number): void;
  canAdvance: boolean;
  onAdvance(): void;
}) {
  const forwardLabel=questions.every(q=>answers[q.id]!.length) ? "Finish questions" : "Next question";
  return <div className="agent-question-progress" role="group" aria-label="Question navigation">
    <IconButton aria-label="Previous question" aria-keyshortcuts="ArrowLeft" disabled={disabled || index === 0}
      onClick={() => onSelect(index - 1)}><ChevronLeft size={16} aria-hidden="true"/></IconButton>
    <div className="agent-question-dots">
      {questions.map((q,i)=>{
        const answered=answers[q.id]!.length > 0;
        return <IconButton key={q.id} className="agent-question-dot"
          aria-label={`Question ${i + 1} of ${questions.length}${answered ? ", answered" : ""}`}
          aria-current={i === index ? "step" : undefined} data-answered={answered || undefined}
          disabled={disabled} onClick={() => onSelect(i)}/>;
      })}
    </div>
    <span className="agent-question-count" aria-live="polite"
      style={{ minWidth: `${String(questions.length).length * 2 + 1}ch` }}>{index + 1}/{questions.length}</span>
    <IconButton aria-label={forwardLabel} aria-keyshortcuts={forwardLabel === "Next question" ? "ArrowRight" : "Enter"}
      disabled={disabled || !canAdvance} onClick={onAdvance}><ChevronRight size={16} aria-hidden="true"/></IconButton>
  </div>;
}

export function QuestionPrompt({ question }: { question: Question }) {
  return <span className="agent-question-prompt">
    {question.header && question.header.trim() !== question.prompt.trim() &&
      <small className="agent-question-topic agent-muted">{question.header}</small>}
    <MessageSquare size={15} className="agent-question-icon" aria-hidden="true"/>
    <QuestionMarkdown text={question.prompt}/>
  </span>;
}

function QuestionField({ question, draft, disabled, onChange }: {
  question: Question;
  draft: QuestionDraft;
  disabled: boolean;
  onChange(draft: QuestionDraft, complete?: boolean): void;
}) {
  const name = useId();
  const otherInput = useRef<HTMLInputElement>(null);
  const options = question.options ?? [];
  const hasOptions = options.length > 0;
  const type = question.multiple ? "checkbox" : "radio";

  function chooseOption(id: string, checked: boolean) {
    if (question.multiple) onChange({ ...draft, selected: checked ?
      [...draft.selected,id] : draft.selected.filter(value=>value !== id) });
    else onChange({ selected: [id] }, true);
  }

  function selectOther() {
    onChange({ selected: question.multiple ? draft.selected : [], other: draft.other ?? "" });
  }

  const other = <Input ref={otherInput} variant={hasOptions ? "inline" : "default"} type={question.secret ? "password" : "text"}
    placeholder={hasOptions ? "Other" : "Your answer"} value={draft.other ?? ""}
    autoComplete="off" aria-label={hasOptions ? `Other answer for ${question.prompt}` : question.prompt}
    onFocus={()=>{ if (hasOptions && draft.other === undefined) selectOther(); }}
    onChange={event=>onChange({ selected: question.multiple ? draft.selected : [], other: event.currentTarget.value })}
    onKeyDown={event=>{
      if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
      event.preventDefault();
      if (!event.repeat && draft.other?.trim()) onChange(draft,true);
    }}/>;

  return <fieldset disabled={disabled}>
    <legend><QuestionPrompt question={question}/></legend>
    <div className="agent-question-options">
      {options.map(option => <label key={option.id} className="agent-option">
        <input type={type} name={name} value={option.id} checked={draft.selected.includes(option.id)}
          onChange={event=>chooseOption(option.id,event.currentTarget.checked)}
          onClick={()=>{ if (!question.multiple && draft.selected.includes(option.id)) chooseOption(option.id,true); }}/>
        <span><QuestionMarkdown text={option.label}/>{option.description && option.description !== option.label && <small className="agent-muted"><QuestionMarkdown text={option.description}/></small>}{option.preview && <span className="agent-question-preview">{option.preview}</span>}</span>
      </label>)}
      {hasOptions ? question.allowOther && <div className="agent-option agent-question-other" onClick={event=>{
        if (event.target !== event.currentTarget) return;
        selectOther();
        otherInput.current?.focus({preventScroll:true});
      }}>
        <input type={type} name={name} data-other aria-label="Other" checked={draft.other !== undefined}
          onChange={event=>{
            if (event.currentTarget.checked) {
              selectOther();
              otherInput.current?.focus({preventScroll:true});
            } else onChange({...draft,other:undefined});
          }}
          onClick={()=>{ if (!question.multiple && draft.other !== undefined) otherInput.current?.focus({preventScroll:true}); }}/>
        {other}
      </div> : other}
    </div>
  </fieldset>;
}

// Stable component types keep the label under the pointer during catalog updates.
const questionComponents: Components = {
  p: ({ children }) => <span>{children}</span>,
  a: ({ children }) => <span>{children}</span>,
  ul: ({ children }) => <span className="agent-question-markdown-list" role="list">{children}</span>,
  ol: ({ children }) => <span className="agent-question-markdown-list ordered" role="list">{children}</span>,
  li: ({ children }) => <span role="listitem">{children}</span>,
};

function QuestionMarkdown({ text }: { text: string }) {
  return <span className="agent-question-markdown"><Markdown skipHtml remarkPlugins={[remarkGfm]}
    allowedElements={["p","strong","em","code","del","br","a","ul","ol","li"]} unwrapDisallowed
    components={questionComponents}>{text}</Markdown></span>;
}
