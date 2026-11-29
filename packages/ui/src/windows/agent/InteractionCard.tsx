import type { InteractionResponse, PendingRequest, Question } from "@unimux/agent-protocol";
import { rpcError } from "@unimux/agent-protocol/constants";
import { useId, useState } from "react";
import { AgentRpcError, errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { Button } from "../../design/Button";
import { Input } from "../../design/Input";

export function InteractionCard({ sessionId, request, online }: {
  sessionId: string;
  request: PendingRequest;
  online: boolean;
}) {
  const client = useAgentClient();
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string>();
  const enabled = online && !responding;

  async function respond(response: InteractionResponse) {
    setResponding(true);
    setError(undefined);
    try {
      await client.request("session.respond", { sessionId, requestId: request.id, response });
    } catch (failure) {
      if (failure instanceof AgentRpcError && failure.code === rpcError.notFound) client.retrySession(sessionId);
      else setError(errorText(failure));
      setResponding(false);
    }
  }

  return (
    <section className="agent-interaction" aria-label={request.kind === "approval" ? "Approval request" : "Agent questions"}>
      {request.kind === "approval" ? (
        <>
          <h3>{request.title}</h3>
          {request.detail && <pre className="agent-approval-detail" tabIndex={0}>{request.detail}</pre>}
          <div className="agent-actions">
            {request.choices.map(({ id, label }) => (
              <Button key={id} disabled={!enabled} onClick={() => void respond({ choice: id })}>{label}</Button>
            ))}
            <Button disabled={!enabled} onClick={() => void respond({ cancel: true })}>Cancel request</Button>
          </div>
        </>
      ) : (
        <form className="agent-form" onSubmit={(event) => {
          event.preventDefault();
          if (enabled && request.questions.every(({ id }) => answers[id]?.length)) void respond({ answers });
        }}>
          {request.questions.map((question) => (
            <QuestionField key={question.id} question={question} disabled={!enabled}
              onChange={(values) => setAnswers((current) => ({ ...current, [question.id]: values }))} />
          ))}
          <div className="agent-actions">
            <Button disabled={!enabled} onClick={() => void respond({ cancel: true })}>Cancel request</Button>
            <Button type="submit" variant="primary" disabled={!enabled || !request.questions.every(({ id }) => answers[id]?.length)}>Submit answers</Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="agent-error">{error}</p>}
    </section>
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
