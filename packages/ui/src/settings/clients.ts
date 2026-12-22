import { HostRegistry } from "../agentClient/hosts";
import { getAgentTransport } from "../agentClient/transport";

// The Settings webview shares one local client. Only mounted sections retain it.
export const clients = new HostRegistry(getAgentTransport());
