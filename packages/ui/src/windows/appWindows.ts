import { createSourceWindow } from "./source/window";
import type { AgentClient } from "../agentClient/client";
import type { WindowConfiguration } from "./configuration";
import { createAgentWindow } from "./agent/AgentWindow";
import { createWindowRegistry } from "./registry";

export function createAppWindows(homeDirectory: string, client: AgentClient): WindowConfiguration {
  const agentWindow = createAgentWindow(homeDirectory, client);
  const sourceWindow = createSourceWindow(client);
  return {
    registry: createWindowRegistry(agentWindow, sourceWindow),
    createForLaunch: launch => sourceWindow.create(launch.options),
    newWindow: () => agentWindow.create({ mode: "setup", cwd: homeDirectory }),
  };
}
