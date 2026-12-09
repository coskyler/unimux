import { createSourceWindow } from "./source/window";
import type { AgentClient } from "../agentClient/client";
import type { WindowConfiguration } from "./configuration";
import { createAgentWindow } from "./agent/AgentWindow";
import { createWindowRegistry } from "./registry";

export function createAppWindows(homeDirectory: string, client: AgentClient): WindowConfiguration {
  const agentWindow = createAgentWindow(homeDirectory, client);
  return {
    registry: createWindowRegistry(agentWindow, createSourceWindow(client)),
    newWindow: () => agentWindow.create({ mode: "setup", cwd: homeDirectory }),
  };
}
