import { createSourceWindow } from "./source/window";
import type { HostRegistry } from "../agentClient/hosts";
import type { WindowConfiguration } from "./configuration";
import { createAgentWindow } from "./agent/AgentWindow";
import { createWindowRegistry } from "./registry";

export function createAppWindows(hosts: HostRegistry): WindowConfiguration {
  const agentWindow = createAgentWindow(hosts);
  const sourceWindow = createSourceWindow(hosts.local);
  return {
    registry: createWindowRegistry(agentWindow, sourceWindow),
    createForLaunch: launch => sourceWindow.create(launch.options),
    newWindow: agentWindow.newWindow,
  };
}
