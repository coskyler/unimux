import { HostRegistry } from "../agentClient/hosts";
import { getAgentTransport } from "../agentClient/transport";

// Both settings panels share a local client. Only the visible panel subscribes.
export const clients = new HostRegistry(getAgentTransport());
