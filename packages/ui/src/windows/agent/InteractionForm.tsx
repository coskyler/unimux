import { validForm, type ApprovalScope, type FormField, type FormValue, type PendingRequest, type Question } from "@unimux/agent-protocol";
import { useId, useState } from "react";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { Button } from "../../design/Button";
import { Input } from "../../design/Input";
import { useInteractionResponse } from "./useInteractionResponse";

export function InteractionForm({ sessionId, request, online }: {
  sessionId: string;
  request: Exclude<PendingRequest, { kind: "approval" }>;
  online: boolean;
}) {
  const client = useAgentClient();
  const [form, setForm] = useState<Record<string, FormValue>>(() => request.kind === "form" ? Object.fromEntries(request.fields.filter(field => field.default !== undefined).map(field => [field.id, field.default!])) : {});
  const [scope, setScope] = useState<ApprovalScope>();
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const { respond, enabled, error, setError } = useInteractionResponse(sessionId, request.id, online);

  return (
    <>
      {request.kind === "question" ? (
        <form className="agent-form" onSubmit={(event) => {
          event.preventDefault();
          if (enabled && request.questions.every(({ id }) => answers[id]?.length)) void respond({ answers });
        }}>
          {request.questions.map((question) => (
            <QuestionField key={question.id} question={question} disabled={!enabled}
              onChange={(values) => setAnswers((current) => ({ ...current, [question.id]: values }))} />
          ))}
          <div className="agent-actions">
            <Button disabled={!enabled} onClick={() => void respond({ cancel: true })}>{request.responseMode === "message" ? "Dismiss" : "Cancel request"}</Button>
            <Button type="submit" variant="primary" disabled={!enabled || !request.questions.every(({ id }) => answers[id]?.length)}>Submit answers</Button>
          </div>
        </form>
      ) : request.kind === "form" ? (
        <form className="agent-form" onSubmit={event => {
          event.preventDefault();
          if (enabled && validForm(request.fields, form)) void respond({ form, ...(scope && { scope }) });
        }}>
          <p>{request.description}</p>
          {request.fields.map(field => <McpField key={field.id} field={field} value={form[field.id]} disabled={!enabled}
            onChange={value => setForm(current => {
              const next = { ...current };
              if (value === undefined) delete next[field.id];
              else next[field.id] = value;
              return next;
            })} />)}
          {!!request.approvalScopes?.length && <label>Authorization scope
            <select value={scope ?? "once"} disabled={!enabled} onChange={event => setScope(event.target.value === "once" ? undefined : event.target.value as ApprovalScope)}>
              <option value="once">Allow once</option>
              {request.approvalScopes.map(value => <option key={value} value={value}>{value === "session" ? "Allow for this session" : "Always allow"}</option>)}
            </select>
          </label>}
          <div className="agent-actions">
            <Button disabled={!enabled} onClick={() => void respond({ cancel: true })}>Cancel request</Button>
            <Button disabled={!enabled} onClick={() => void respond({ choice: "decline" })}>Decline</Button>
            <Button type="submit" variant="primary" disabled={!enabled || !validForm(request.fields, form)}>Submit</Button>
          </div>
        </form>
      ) : (
        <>
          <p>{request.description}</p>
          <pre className="agent-work-block scroll-y" tabIndex={0}>{request.url}</pre>
          <div className="agent-actions">
            <Button disabled={!enabled} onClick={() => void client.openExternalLink(request.url).catch(failure => setError(errorText(failure)))}>Open in browser</Button>
            <Button disabled={!enabled} onClick={() => void respond({ cancel: true })}>Cancel request</Button>
            <Button disabled={!enabled} onClick={() => void respond({ choice: "decline" })}>Decline</Button>
            <Button variant="primary" disabled={!enabled} onClick={() => void respond({ choice: "accept" })}>Continue</Button>
          </div>
        </>
      )}
      {error && <p role="alert" className="agent-error">{error}</p>}
    </>
  );
}

function QuestionField({ question, disabled, onChange }: { question: Question; disabled: boolean; onChange(values: string[]): void }) {
  const name = useId();
  const [selected, setSelected] = useState<string[]>([]);
  const [freeText, setFreeText] = useState("");
  const options = question.options ?? [];

  function update(choices: string[], text: string) {
    setSelected(choices);
    setFreeText(text);
    const other = text.trim() ? [text] : [];
    onChange([...choices, ...other]);
  }

  return (
    <fieldset disabled={disabled}>
      <legend>{question.header ? `${question.header} · ${question.prompt}` : question.prompt}</legend>
      {options.map((option) => (
        <label key={option.id} className="agent-option">
          <input type={question.multiple ? "checkbox" : "radio"} name={name} checked={selected.includes(option.id)}
            onChange={(event) => {
              if (!question.multiple) update([option.id], "");
              else if (event.currentTarget.checked) update([...selected, option.id], freeText);
              else update(selected.filter((id) => id !== option.id), freeText);
            }} />
          <span>{option.label}{option.description && <small className="agent-muted">{option.description}</small>}</span>
        </label>
      ))}
      {(options.length === 0 || question.allowOther) && (
        <Input type={question.secret ? "password" : "text"} maxLength={4096} value={freeText}
          autoComplete="off" aria-label={options.length ? `Other answer for ${question.prompt}` : question.prompt}
          onChange={(event) => update(question.multiple ? selected : [], event.currentTarget.value)} />
      )}
    </fieldset>
  );
}

function McpField({ field, value, disabled, onChange }: { field: FormField; value?: FormValue; disabled: boolean; onChange(value?: FormValue): void }) {
  const id = useId();
  const values = Array.isArray(value) ? value : [];
  return <fieldset disabled={disabled}>
    <legend>{field.label}{field.required ? " (required)" : ""}</legend>
    {field.description && <small className="agent-muted">{field.description}</small>}
    {field.type === "boolean" ? <select aria-label={field.label} value={value === true ? "true" : value === false ? "false" : ""}
      onChange={event => onChange(event.target.value === "" ? undefined : event.target.value === "true")}>
      <option value="">Choose…</option><option value="true">Yes</option><option value="false">No</option>
    </select> : field.type === "strings" && field.options ? field.options.map(option =>
      <label className="agent-option" key={option}><input type="checkbox" checked={values.includes(option)}
        onChange={event => onChange(event.target.checked ? [...values, option] : values.filter(v => v !== option))} />{field.optionLabels?.[option] ?? option}</label>
    ) : field.type === "strings" ? <div className="agent-form">
      {values.map((item, index) => <div key={index} className="agent-actions">
        <Input aria-label={`${field.label} ${index + 1}`} value={item} maxLength={4096}
          onChange={event => onChange(values.with(index, event.target.value))} />
        <Button onClick={() => onChange(values.filter((_, i) => i !== index))}>Remove value</Button>
      </div>)}
      <Button disabled={values.length >= Math.min(field.maxItems ?? 32, 32)} onClick={() => onChange([...values, ""])}>Add {field.label}</Button>
    </div>
    : field.options ? <select aria-label={field.label} value={typeof value === "string" && field.options.includes(value) ? String(field.options.indexOf(value)) : ""}
      onChange={event => onChange(event.target.value === "" ? undefined : field.options![Number(event.target.value)])}>
      <option value="">Choose…</option>{field.options.map((option, index) => <option key={option} value={index}>{field.optionLabels?.[option] ?? (option || "Empty string")}</option>)}
    </select> : <Input id={id} aria-label={field.label} type={field.type === "number" || field.type === "integer" ? "number" : "text"}
      value={typeof value === "number" || typeof value === "string" ? value : ""} min={field.min} max={field.max}
      step={field.type === "integer" ? 1 : "any"} minLength={field.minLength} maxLength={Math.min(field.maxLength ?? 4096, 4096)} required={field.required}
      onChange={event => onChange(event.target.value === "" ? undefined : field.type === "number" || field.type === "integer" ? event.target.valueAsNumber : event.target.value)} />}
  </fieldset>;
}
