import type { WindowConfiguration } from "./configuration";
import { agentWindow } from "./agent/AgentWindow";
import { createWindowRegistry } from "./registry";

const newAgent = () => agentWindow.create({ mode: "setup" });

export const appWindows: WindowConfiguration = {
  registry: createWindowRegistry(agentWindow),
  newWindow: newAgent,
  initialWindows: () => [{ record: newAgent() }],
};
