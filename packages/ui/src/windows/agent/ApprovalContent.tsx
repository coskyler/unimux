import type { ApprovalChoice, ApprovalDetail, PendingRequest } from "@unimux/daemon-protocol";
import { Check, Square, X } from "lucide-react";
import { type ReactNode } from "react";
import { Button } from "../../design/Button";
import { useInteractionResponse } from "./useInteractionResponse";

type Approval = Extract<PendingRequest, { kind: "approval" }>;

function formattedJson(value: string) {
  try { return JSON.stringify(JSON.parse(value), null, 2); }
  catch { return value; }
}

function Value({ label, children }: { label: string; children: ReactNode }) {
  return <div className="agent-approval-value"><span className="agent-muted">{label}</span><span data-selectable>{children}</span></div>;
}

function Block({ label, text }: { label?: ReactNode; text: string }) {
  return <div className="agent-approval-block">
    {label && <div className="agent-muted">{label}</div>}
    <pre className="agent-work-block scroll-y" data-selectable tabIndex={0}>{text}</pre>
  </div>;
}

function ApprovalDetails({ detail }: { detail: ApprovalDetail }) {
  return <>
    {detail.kind === "command" && <>
      <Block text={detail.command} label={(detail.cwd || detail.environment) && <div className="agent-approval-command-context">
        {detail.cwd && <span data-selectable>{detail.cwd}</span>}
        {detail.environment && <span className="agent-approval-environment" data-selectable>{detail.environment}</span>}
      </div>} />
      {detail.toolInput && <Block label="Additional tool input" text={formattedJson(detail.toolInput)} />}
    </>}
    {detail.kind === "network" && <>
      <Value label="Destination">{detail.host}{detail.port !== undefined ? `:${detail.port}` : ""}</Value>
      <Value label="Protocol">{detail.protocol}</Value>
    </>}
    {detail.kind === "fileChange" && <>
      {detail.changes.map((change, index) => <div key={index} className="agent-approval-file">
        <Value label={change.operation === "add" ? "Add file" : change.operation === "delete" ? "Delete file" : "Change file"}>{change.path}</Value>
        {change.movePath && <Value label="Move to">{change.movePath}</Value>}
        {change.diff && <Block label="Proposed changes" text={change.diff} />}
      </div>)}
      {detail.grantRoot && <Value label="Requested write access root">{detail.grantRoot}</Value>}
    </>}
    {detail.kind === "permissions" && <Block label="Requested permissions" text={formattedJson(detail.permissions)} />}
    {detail.kind === "tool" && <>
      <Value label="Tool">{detail.tool}</Value>
      <Block label="Tool input" text={formattedJson(detail.input)} />
    </>}
    {(detail.kind === "command" || detail.kind === "network") && <>
      {detail.kind === "network" && detail.environment && <Value label="Environment">{detail.environment}</Value>}
      {detail.additionalPermissions && <Block label="Additional permissions" text={formattedJson(detail.additionalPermissions)} />}
    </>}
  </>;
}

export function ApprovalContext({request}: {request:Approval}) {
  return <>
    {request.description && <p data-selectable>{request.description}</p>}
    {request.reason && request.reason !== request.description && <p className="agent-muted" data-selectable>{request.reason}</p>}
    {request.blockedPath && <Value label="Requested path">{request.blockedPath}</Value>}
    {request.detail && <ApprovalDetails detail={request.detail}/>}
  </>;
}

/** The provider owns choices and scopes; an interrupt fallback is a distinct action. */
export function ApprovalActions({sessionId, request, online, stopping, stopTurn}: {
  sessionId:string; request:Approval; online:boolean; stopping:boolean; stopTurn?:()=>void;
}) {
  const {respond,enabled,responding,error} = useInteractionResponse(sessionId,request.id,online);
  const approve = request.choices.find(choice => choice.effect === "allow" && (choice.scope === "once" || choice.scope === "turn"));
  const choices = [...request.choices.filter(choice=>choice !== approve), ...(approve ? [approve] : [])];
  const disabled = !enabled || stopping;
  const fallbackStop = stopTurn && !choices.some(choice=>choice.effect === "stop");
  const selected = (choice: ApprovalChoice) => responding?.choice === choice.id;
  return <>
    <div className="agent-actions agent-approval-actions">
      {fallbackStop && <Button shape="pill" disabled={disabled} onClick={stopTurn}><Square size={14} aria-hidden="true"/>Stop working</Button>}
      {choices.map(choice => {
        const Icon = choice.effect === "allow" ? Check : choice.effect === "deny" ? X : Square;
        const progress = choice.effect === "allow" ? "Approving…" : choice.effect === "deny" ? "Denying…" : "Stopping…";
        return <Button key={choice.id} shape="pill" variant={choice === approve ? "primary" : "secondary"}
          title={choice.effect === "deny" ? "Reject this requested action" : undefined}
          disabled={disabled} onClick={()=>void respond({choice:choice.id})}>
          <Icon size={14} aria-hidden="true"/>{selected(choice) ? progress : choice.label}
        </Button>;
      })}
    </div>
    {(!online || responding || stopping) && <small role="status" className="agent-muted">{!online ? "Waiting for connection" : stopping ? "Stopping…" : "Waiting for provider…"}</small>}
    {error && <p role="alert" className="agent-error">{error}</p>}
  </>;
}
