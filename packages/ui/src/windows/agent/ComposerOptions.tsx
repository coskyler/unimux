import { Gauge, ShieldAlert, ShieldCheck, Waypoints, Settings2 } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { modelOptions, type ChatSettings, type ProviderOption, type OptionSelections, type SessionTelemetry } from "@unimux/daemon-protocol";
import { Button } from "../../design/Button";
import { above, ChoicePicker } from "../../design/ChoicePicker";
import type { PopupAnchor } from "../../design/PopupMenu";
import { ProviderIcon } from "../../providers/icons";
import { type useAgentChat } from "./useAgentChat";

type Panel = { anchor: PopupAnchor } & ({ field: "model"; candidate?: string } | { field: "option"; id: string });
const icons = { permissions: ShieldCheck, speed: Gauge, mode: Waypoints, reasoning: Settings2 };
const modelKey = (provider: string, id: string) => JSON.stringify([provider, id]);
function optionLabel(option: ProviderOption, selections: OptionSelections) {
  const selected = selections[option.id] ?? option.defaultValue;
  return option.type === "toggle" ? `${option.name}: ${selected ? "On" : "Off"}` : option.choices.find(choice => choice.id === selected)?.name ?? (typeof selected === "string" ? selected + " (unavailable)" : option.name);
}
function choices(option: ProviderOption) {
  return option.type === "toggle" ? [{id:"true",name:"On"},{id:"false",name:"Off"}] : option.choices;
}
export function ComposerOptions({ chat, telemetry, visible, focus, children }: { chat: ReturnType<typeof useAgentChat>; telemetry?: SessionTelemetry; children?: ReactNode; visible: boolean; focus(): void }) {
  const [open, setOpen] = useState<Panel>();
  const close = useCallback(() => setOpen(undefined), []);
  useEffect(() => { if (!visible) close(); }, [visible, close]);
  const { settings, models } = chat;
  const options = settings.options ?? {};
  const selectedModel = modelKey(chat.provider ?? "", chat.model?.id ?? settings.model ?? "");
  const modelChoices = models.map(m => ({ id: modelKey(m.provider, m.id), name: m.name, group: m.group, description: m.description }));
  const reasoning = chat.model?.options.find(o => o.role === "reasoning");
  const currentName = modelChoices.find(m => m.id === selectedModel)?.name ?? settings.model;
  const modelLabel = currentName ? `${currentName}${reasoning ? " " + optionLabel(reasoning, options) : ""}` : "Model";
  const candidate = open?.field === "model" && open.candidate ? models.find(m => modelKey(m.provider, m.id) === open.candidate) : undefined;
  const candidateReasoning = candidate?.options.find(o => o.role === "reasoning" && (o.type === "toggle" || o.choices.length));
  const candidateOptions = modelOptions(candidate, candidate?.provider === chat.provider ? options : {});
  const activeOption = open?.field === "option" ? chat.model?.options.find(o => o.id === open.id) : undefined;
  const disabled = !chat.ready || !!chat.operation || chat.attaching || !!chat.unconfirmed;
  function apply(patch: ChatSettings, provider = chat.provider) {
    void chat.configure(patch, provider);
    close();
    focus();
  }
  function pickModel(id: string) {
    const next = models.find(m => modelKey(m.provider, m.id) === id);
    if (!next || open?.field !== "model") return;
    if (next.options.some(o => o.role === "reasoning" && (o.type === "toggle" || o.choices.length))) setOpen({ ...open, candidate: id });
    else apply({ model: next.id, options: modelOptions(next, next.provider === chat.provider ? options : {}) }, next.provider);
  }
  return <div className="agent-context">
    <Button variant="ghost" className="agent-control" title={modelLabel} aria-label={`Model: ${modelLabel}`}
      aria-haspopup="dialog" aria-expanded={open?.field === "model"} disabled={disabled}
      onClick={e => setOpen(open?.field === "model" ? undefined : {field:"model",anchor:above(e.currentTarget)})}>
      <ProviderIcon provider={chat.provider} size={14} /><span className="agent-control-label">{modelLabel}</span>
    </Button>
    {chat.model?.options.filter(o => o !== reasoning && (o.type === "toggle" || o.choices.length > 0)).map(option => {
      const selected = option.type === "select" ? option.choices.find(choice => choice.id === (options[option.id] ?? option.defaultValue)) : undefined;
      const overridden = option.overriddenBy && options[option.overriddenBy.id] === option.overriddenBy.value;
      const Icon = selected?.caution && !overridden && option.role === "permissions" ? ShieldAlert : option.role ? icons[option.role] : Settings2;
      const value = overridden ? option.overriddenBy!.label : optionLabel(option, options);
      const label = `${option.name}: ${value}`;
      const tooltip = [label, !overridden && selected?.description, option.description, option.role === "permissions" ? telemetry?.permissionSummary ?? chat.selectedProvider?.details?.permissionSummary : undefined,
        chat.busy && (!option.live || telemetry?.activeSettings && telemetry.activeSettings.options?.[option.id] !== options[option.id]) ? "Applies to the next turn" : undefined].filter(Boolean).join(" — ");
      return <Button key={option.id} variant="ghost" className="agent-control" title={tooltip} aria-label={label}
        aria-haspopup="dialog" aria-expanded={open?.field === "option" && open.id === option.id}
        disabled={disabled || !!overridden} onClick={e => setOpen(open?.field === "option" && open.id === option.id ? undefined : {field:"option",id:option.id,anchor:above(e.currentTarget)})}>
        <Icon size={14} aria-hidden="true"/><span className="agent-control-label">{value}</span>
      </Button>;
    })}
    {open?.field === "model" && (candidate && candidateReasoning ?
      <ChoicePicker key="reasoning" title={candidateReasoning.name} anchor={open.anchor}
        selected={[String(candidateOptions[candidateReasoning.id] ?? "")]}
        back={{current:candidate.name,label:"Back to models",run:()=>setOpen({field:"model",anchor:open.anchor})}}
        choices={choices(candidateReasoning)} onClose={close}
        onPick={value=>apply({model:candidate.id,options:{...candidateOptions,[candidateReasoning.id]:candidateReasoning.type==="toggle" ? value==="true" : value}},candidate.provider)}/> :
      <ChoicePicker key="model" title="Model" anchor={open.anchor} choices={modelChoices} selected={[selectedModel]}
        searchable={modelChoices.length > 0} onClose={close} onPick={pickModel} empty={chat.setup && !modelChoices.length ? (chat.notice?.startsWith("Select a provider") ? "No providers selected" : "No models available") : undefined}/>)}
    {open?.field === "option" && activeOption && <ChoicePicker title={activeOption.name} anchor={open.anchor} choices={choices(activeOption)}
      selected={[String(options[activeOption.id] ?? activeOption.defaultValue ?? "")]} onClose={close}
      onPick={id=>apply({options:{[activeOption.id]:activeOption.type==="toggle" ? id==="true" : id}})}/>}
    {children}
  </div>;
}
