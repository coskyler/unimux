import type { AppCommand } from "@unimux/daemon-protocol";
import type { Provider, ProviderCommandAction } from "./types.js";

const actions = {
  model: { name: "model", description: "Choose a model and reasoning effort." },
  connections: { name: "connections", description: "Inspect apps and MCP servers." },
  freshChat: { name: "clear", description: "Start a fresh conversation in this tab." },
  login: { name: "login", description: "Sign in to the selected provider." },
} as const;

/** Shared action metadata; only the calling adapter decides what it replaces. */
export function commandAction(action: keyof typeof actions, ...replaces: string[]): ProviderCommandAction {
  return { kind: "action", id: `app:${action}`, action, ...actions[action], replaces };
}

export function advertisedCommandActions(provider: Provider): AppCommand[] {
  return (provider.commandActions ?? []).map(({ replaces: _, ...command }) => command);
}

export function isLocalCommand(provider: Provider, id: string): boolean {
  return provider.commandActions?.some(action => action.id === id || action.replaces?.includes(id)) ?? false;
}
