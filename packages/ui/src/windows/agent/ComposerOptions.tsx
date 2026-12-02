import { Gauge, ShieldCheck, Waypoints } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ChatSettings } from "@unimux/agent-protocol";
import { Button } from "../../design/Button";
import { above, ChoicePicker, type Choice } from "../../design/ChoicePicker";
import type { PopupAnchor } from "../../design/PopupMenu";
import { ProviderIcon } from "../../providers/icons";
import { useAccounts } from "../../providers/Providers";
import { selectedChoice, type useAgentChat } from "./useAgentChat";

const controls = { Permissions: ShieldCheck, Speed: Gauge, Mode: Waypoints };
type Control = keyof typeof controls;
type Panel = { anchor: PopupAnchor } & (
  | { field: "Model"; candidate?: string }
  | { field: Control }
);
const effortLabel = (id: string) => id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1);
const modelKey = (provider: string, id: string) => JSON.stringify([provider, id]);

export function ComposerOptions({ chat, visible, focus }: { chat: ReturnType<typeof useAgentChat>; visible: boolean; focus(): void }) {
  const [open, setOpen] = useState<Panel>();
  const close = useCallback(() => setOpen(undefined), []);
  useEffect(() => { if (!visible) close(); }, [visible, close]);
  const accounts = useAccounts();
  const { settings, models, selectedProvider } = chat;
  const selectedModel = modelKey(chat.provider ?? "", settings.model ?? "");
  const choices = models.map(m => ({ id: modelKey(m.provider, m.id), name: m.name, group: m.group }));
  const currentName = choices.find(m => m.id === selectedModel)?.name ?? settings.model;
  const effort = settings.effort ?? "default";
  const modelLabel = currentName ? `${currentName} ${effortLabel(effort)}` : "Model";
  const candidate = open?.field === "Model" && open.candidate
    ? models.find(m => modelKey(m.provider, m.id) === open.candidate) : undefined;
  const recommended = candidate?.efforts.includes(effort) ? effort : candidate?.defaultEffort ?? "default";
  const efforts = candidate ? [...candidate.efforts] : [];
  if (!efforts.includes(recommended)) efforts.unshift(recommended);

  const permissionLabel = selectedProvider?.details?.modes.find(mode => mode.id === settings.agentMode)?.permissionLabel;
  const options: Record<Control, { key: keyof ChatSettings; choices: Choice[] }> = {
    Permissions: { key: "permissions", choices: chat.model?.permissions ?? [] },
    Speed: { key: "speed", choices: chat.model?.speeds ?? [] },
    Mode: { key: "agentMode", choices: selectedProvider?.details?.modes ?? [] },
  };

  function toggle(field: Control | "Model", element: HTMLElement) {
    setOpen(open?.field === field ? undefined : { field, anchor: above(element) });
  }
  function apply(patch: ChatSettings, provider = chat.provider) {
    void chat.configure(patch, provider);
    close();
    focus();
  }
  const activeOption = open && open.field !== "Model" ? options[open.field] : undefined;
  const disabled = !chat.ready || !!chat.operation || chat.attaching || !!chat.unconfirmed;
  return <div className="agent-context">
    <Button variant="ghost" className="agent-control" title={modelLabel} aria-label={`Model: ${modelLabel}`}
      aria-haspopup="dialog" aria-expanded={open?.field === "Model"} disabled={disabled}
      onClick={e => toggle("Model", e.currentTarget)}>
      <ProviderIcon provider={chat.provider} size={14} /><span className="agent-control-label">{modelLabel}</span>
    </Button>
    {(Object.keys(controls) as Control[]).map(field => {
      const Icon = controls[field];
      const option = options[field];
      const override = field === "Permissions" ? permissionLabel : undefined;
      const value = override ?? option.choices.find(c => c.id === settings[option.key])?.name ?? settings[option.key] ?? field;
      const label = `${field}: ${value}`;
      return <Button key={field} variant="ghost" className="agent-control" title={label} aria-label={label}
        aria-haspopup="dialog" aria-expanded={open?.field === field} disabled={disabled || !!override || !option.choices.length}
        onClick={e => toggle(field, e.currentTarget)}>
        <Icon size={14} aria-hidden="true" /><span className="agent-control-label">{value}</span>
      </Button>;
    })}
    {open?.field === "Model" && (candidate ?
      <ChoicePicker key="effort" title="Effort" anchor={open.anchor} selected={[recommended]}
        back={{ current: candidate.name, label: "Back to models", run: () => setOpen({ field: "Model", anchor: open.anchor }) }}
        choices={efforts.map(id => ({ id, name: effortLabel(id) }))} onClose={close}
        onPick={effort => apply({ model: candidate.id, effort,
          speed: selectedChoice(candidate.speeds, settings.speed),
          permissions: selectedChoice(candidate.permissions, candidate.provider === chat.provider ? settings.permissions : undefined),
          agentMode: selectedChoice(accounts.entries.find(p => p.id === candidate.provider)?.details?.modes, settings.agentMode),
        }, candidate.provider)} /> :
      <ChoicePicker key="model" title="Model" anchor={open.anchor} choices={choices} selected={[selectedModel]}
        searchable={choices.length > 0} onClose={close} onPick={candidate => setOpen({ ...open, candidate })}
        empty={chat.setup && !accounts.selected.length ? "No providers selected" : undefined} />)}
    {open && activeOption && !(open.field === "Permissions" && permissionLabel) && <ChoicePicker title={open.field} anchor={open.anchor} choices={activeOption.choices}
      selected={[settings[activeOption.key] ?? ""]} onPick={id => apply({ [activeOption.key]: id })} onClose={close} />}
  </div>;
}
