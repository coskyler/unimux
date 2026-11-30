import type { WindowConfiguration } from "./configuration";
import { agentWindow } from "./agent/AgentWindow";
import { createWindowRegistry } from "./registry";

export const appWindows: WindowConfiguration = {
  registry: createWindowRegistry(agentWindow),
  newWindow: () => agentWindow.create({ mode: "setup" }),
};
