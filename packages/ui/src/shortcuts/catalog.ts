import bindings from "./bindings.json" with { type: "json" };
import { agentShortcutGroup } from "../windows/agent/shortcuts";

export const shortcutGroups = [{ label: "Global", commands: bindings }, agentShortcutGroup];
