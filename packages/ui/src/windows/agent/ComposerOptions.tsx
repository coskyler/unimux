import { optionsForModel } from "../../providers/preferences";
import { Tooltip } from "../../design/Tooltip";
import { Ban, Clock, CodeXml, Ellipsis, FastForward, Gauge, ListChecks, LockKeyhole, PenLine, Settings2, Shield, ShieldAlert, ShieldCheck, Waypoints, Zap, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type ChatSettings, type ProviderOption, type OptionSelections, type SettingIcon, type OptionValue } from "@unimux/daemon-protocol";
import { Button, IconButton } from "../../design/Button";
import type { LocalCommand } from "./commandCatalog";
import { Connections } from "./Connections";
import { ChoicePicker } from "../../design/ChoicePicker";
import { above, type PopupAnchor } from "../../design/PopupMenu";
import { ProviderIcon } from "../../providers/icons";
import { type useAgentChat } from "./useAgentChat";

type Panel = { anchor: PopupAnchor } & (
  | { field: "model"; candidate?: string }
  | { field: "option"; id: string; fromMore: boolean }
  | { field: "connections" | "more" }
);
const settingIcons = {
  shield: Shield, "shield-alert": ShieldAlert, "shield-check": ShieldCheck, "pen-line": PenLine, ban: Ban,
  "lock-keyhole": LockKeyhole, gauge: Gauge, zap: Zap, clock: Clock, "fast-forward": FastForward,
  "list-checks": ListChecks, "code-xml": CodeXml,
} satisfies Record<SettingIcon, LucideIcon>;
const roleIcons = { permissions: Shield, speed: Gauge, mode: Waypoints, reasoning: Settings2 };
const modelKey = (loginId: string, id: string) => JSON.stringify([loginId, id]);
const selectedIds = (value: OptionValue | undefined) => value === undefined ? [] : [String(value)];
function optionLabel(option: ProviderOption, selections: OptionSelections) {
  const selected = selections[option.id] ?? option.defaultValue;
  if (selected === undefined && option.role === "reasoning") return;
  return option.type === "toggle" ? (selected ? "On" : "Off") : option.choices.find(choice => choice.id === selected)?.name ?? (typeof selected === "string" ? selected + " (unavailable)" : option.name);
}
function choices(option: ProviderOption) {
  if (option.type === "toggle") return [{id:"true",name:"On"},{id:"false",name:"Off"}];
  return option.choices.filter(choice => !choice.hiddenFromPicker).map(choice => {
    const Icon = choice.icon && settingIcons[choice.icon];
    return { ...choice, leading: Icon && <Icon size={14} aria-hidden="true" /> };
  });
}

function toggleState(option: ProviderOption, value: OptionValue | undefined) {
  if (option.type === "toggle") return { pressed: value === true, next: !value, icon: option.icon };
  if (!option.toggleChoice || option.choices.length > 2) return;
  const on = option.choices.find(choice => choice.id === option.toggleChoice);
  const off = option.choices.find(choice => choice.id !== option.toggleChoice);
  if (on) return { pressed: value === on.id, next: value === on.id ? off?.id : on.id, icon: on.icon };
}
type Chat = ReturnType<typeof useAgentChat>;

export function useComposerOptions(chat: Chat, visible: boolean, focus?: () => void) {
  const [open, setOpen] = useState<Panel>();
  const close = useCallback(() => setOpen(undefined), []);
  useEffect(() => { if (!visible) close(); }, [visible, close]);
  const disabled = !chat.ready || !!chat.operation || chat.attaching || !!chat.unconfirmed;
  function apply(patch: ChatSettings, loginId = chat.loginId) {
    void chat.configure(patch, loginId);
    close();
    focus?.();
  }
  function model(element: HTMLElement) {
    setOpen(open?.field === "model" ? undefined : { field: "model", anchor: above(element) });
  }
  function connections(element: HTMLElement) {
    setOpen(open?.field === "connections" ? undefined : { field: "connections", anchor: above(element) });
  }
  const options = chat.settings.options ?? {};
  const descriptors = chat.model?.options;
  const providerActions = chat.selectedProvider?.commandActions;
  const commands = useMemo(() => [
    ...providerActions ?? [],
    ...(descriptors ?? []).flatMap<LocalCommand>(option => option.command ? [{
      kind: "action", id: `option:${option.id}`, action: "option", optionId: option.id,
      name: option.command, description: option.description ?? `${toggleState(option, undefined) ? "Toggle" : "Choose"} ${option.name}.`,
    }] : []),
  ], [providerActions, descriptors]);
  const controls = (descriptors ?? []).filter(option => {
    if (option.type === "toggle") return true;
    if (option.toggleChoice && option.choices.length === 1) return option.choices[0]?.id === option.toggleChoice;
    return option.choices.length > 0;
  }).map(option => {
    const current = options[option.id] ?? option.defaultValue;
    const toggle = toggleState(option, current);
    const overridden = option.overriddenBy && options[option.overriddenBy.id] === option.overriddenBy.value;
    const unavailable = !!overridden || (!!toggle && toggle.next === undefined);
    const expanded = open?.field === "option" && open.id === option.id;
    function activate(element: HTMLElement) {
      if (disabled || unavailable) return;
      if (toggle) {
        if (toggle.next !== undefined) apply({ options: { [option.id]: toggle.next } });
      } else setOpen(expanded ? undefined : {
        field: "option", id: option.id, anchor: above(element), fromMore: open?.field === "more",
      });
    }
    return { option, current, toggle, overridden, unavailable, expanded, activate };
  });
  return { open, setOpen, close, apply, model, connections, controls, commands, disabled };
}

export function ComposerOptions({ chat, controller, visible, slots }: {
  chat: Chat; controller: ReturnType<typeof useComposerOptions>; visible: boolean; slots?: number;
}) {
  const { open, setOpen, close, apply, controls, disabled } = controller;
  const { settings, models } = chat;
  const options = settings.options ?? {};
  const selectedModel = modelKey(chat.loginId ?? "", chat.model?.id ?? settings.model ?? "");
  const modelChoices = models.map(m => ({ id: modelKey(m.loginId, m.id), name: m.name, group: m.group, groupId: m.loginId, groupIcon: <ProviderIcon loginId={m.loginId} size={13}/>, description: m.description }));
  const reasoning = chat.model?.options.find(o => o.role === "reasoning");
  const buttons = controls.filter(control => control.option !== reasoning);
  const direct = slots !== undefined && buttons.length > slots ? buttons.slice(0, slots - 1) : buttons;
  const more = buttons.slice(direct.length).filter(control => !control.unavailable);
  const currentName = modelChoices.find(m => m.id === selectedModel)?.name ?? settings.model;
  const effort = reasoning && optionLabel(reasoning, options);
  const modelLabel = currentName ? `${currentName}${effort ? " " + effort : ""}` : "Model";
  const candidate = open?.field === "model" && open.candidate ? models.find(m => modelKey(m.loginId, m.id) === open.candidate) : undefined;
  const candidateReasoning = candidate?.options.find(o => o.role === "reasoning" && (o.type === "toggle" || o.choices.length));
  const candidateOptions = candidate ? optionsForModel(chat.hostId, candidate, chat.model, options) : {};
  const activeOption = controls.find(control => control.expanded && !control.unavailable)?.option;
  function pickModel(id: string) {
    const next = models.find(m => modelKey(m.loginId, m.id) === id);
    if (!next || open?.field !== "model") return;
    if (next.options.some(o => o.role === "reasoning" && (o.type === "toggle" || o.choices.length))) setOpen({ ...open, candidate: id });
    else apply({ model: next.id, options: optionsForModel(chat.hostId, next, chat.model, options) }, next.loginId);
  }
  return <div className="agent-context">
    <Tooltip touchContent={modelLabel}>
      <Button variant="ghost" size="compact" className="agent-control" aria-label={`Model: ${modelLabel}`}
        aria-haspopup="dialog" aria-expanded={open?.field === "model"} disabled={disabled}
        onClick={e => controller.model(e.currentTarget)}>
        <ProviderIcon loginId={chat.loginId} size={slots === undefined ? 12 : 16} />
        <span className="agent-control-label">{slots === undefined ? modelLabel : <>
          <span>{currentName || "Model"}</span>{currentName && effort && <span>{effort}</span>}
        </>}</span>
      </Button>
    </Tooltip>
    {direct.map(({ option, current, toggle, overridden, unavailable, expanded, activate }) => {
      const selected = option.type === "select" ? option.choices.find(choice => choice.id === current) : undefined;
      const icon = !overridden && (toggle?.icon ?? selected?.icon);
      const Icon = icon ? settingIcons[icon] : option.role ? roleIcons[option.role] : Settings2;
      const value = overridden ? option.overriddenBy!.label : optionLabel(option, options);
      if (toggle) return <Tooltip key={option.id} content={`${option.name}: ${toggle.pressed ? "On" : "Off"}`}>
        <IconButton size="compact" className="agent-control" aria-label={option.name}
          aria-pressed={toggle.pressed} disabled={disabled || unavailable} data-unavailable={unavailable || undefined}
          onClick={event => activate(event.currentTarget)}>
          <Icon size={14} aria-hidden="true" />
        </IconButton>
      </Tooltip>;
      const compact = slots !== undefined || option.role === "permissions" || option.role === "speed";
      const Trigger = compact ? IconButton : Button;
      const label = `${option.name}: ${value}`;
      return <Tooltip key={option.id} content={label}>
        <Trigger variant="ghost" size="compact" className="agent-control" aria-label={label}
          aria-haspopup="dialog" aria-expanded={expanded}
          disabled={disabled || unavailable} data-unavailable={unavailable || undefined}
          onClick={event => activate(event.currentTarget)}>
          <Icon size={14} aria-hidden="true"/>{!compact && <span className="agent-control-label">{value}</span>}
        </Trigger>
      </Tooltip>;
    })}
    {more.length > 0 && <Tooltip touchContent="More model settings">
      <IconButton size="compact" className="agent-control" aria-label="More model settings"
        aria-haspopup="dialog" aria-expanded={open?.field === "more"} disabled={disabled}
        onClick={e => setOpen(open?.field === "more" ? undefined : { field: "more", anchor: above(e.currentTarget) })}>
        <Ellipsis size={14} aria-hidden="true"/>
      </IconButton>
    </Tooltip>}
    {open?.field === "more" && <ChoicePicker title="More model settings" anchor={open.anchor} onClose={close}
      choices={more.map(({ option }) => ({ id: option.id, name: option.name + ": " + optionLabel(option, options) }))}
      onPick={id => more.find(c => c.option.id === id)?.activate(open.anchor.element)}/>}
    {open?.field === "model" && (candidate && candidateReasoning ?
      <ChoicePicker key="reasoning" title={candidateReasoning.name} anchor={open.anchor}
        selected={selectedIds(candidateOptions[candidateReasoning.id])}
        back={{current:candidate.name,label:"Back to models",run:()=>setOpen({field:"model",anchor:open.anchor})}}
        choices={choices(candidateReasoning)} onClose={close}
        onPick={value=>apply({model:candidate.id,options:{...candidateOptions,[candidateReasoning.id]:candidateReasoning.type==="toggle" ? value==="true" : value}},candidate.loginId)}/> :
      <ChoicePicker key="model" title="Model" anchor={open.anchor} choices={modelChoices} selected={[selectedModel]}
        onClose={close} onPick={pickModel} empty={chat.setup && !modelChoices.length ? (chat.notice?.startsWith("Select a provider") ? "No providers selected" : "No models available") : undefined}/>)}
    {open?.field === "option" && activeOption && <ChoicePicker title={activeOption.name} anchor={open.anchor} choices={choices(activeOption)}
      back={open.fromMore ? { current: activeOption.name, label: "Back to model settings",
        run: () => setOpen({ field: "more", anchor: open.anchor }) } : undefined}
      selected={selectedIds(options[activeOption.id] ?? activeOption.defaultValue)} onClose={close}
      onPick={id=>apply({options:{[activeOption.id]:activeOption.type==="toggle" ? id==="true" : id}})}/>}
    {(chat.model || settings.model) && <Connections key={JSON.stringify([chat.loginId, chat.cwd, chat.id])}
      loginId={chat.loginId} cwd={chat.cwd} sessionId={chat.id} ready={chat.ready}
      anchor={visible && open?.field === "connections" ? open.anchor : undefined}
      onActivate={controller.connections} onClose={close}/>}
  </div>;
}
