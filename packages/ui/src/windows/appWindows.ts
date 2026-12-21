import { createSourceWindow } from "./source/window";
import type { HostRegistry } from "../agentClient/hosts";
import type { WindowConfiguration } from "./configuration";
import { createAgentWindow } from "./agent/AgentWindow";
import { createWindowRegistry } from "./registry";

export function createAppWindows(hosts: HostRegistry): WindowConfiguration {
  const agentWindow = createAgentWindow(hosts);
  const sourceWindow = createSourceWindow(hosts);
  return {
    registry: createWindowRegistry(agentWindow, sourceWindow),
    createForLaunch: (launch, hostId) => sourceWindow.create(launch.options, hostId),
    newWindow: source => agentWindow.newWindow(source, sourceWindow.read(source)?.hostId),
  };
}
