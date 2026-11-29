import { PROTOCOL_VERSION } from "@unimux/agent-protocol/constants";

export interface AgentConnection {
  send(frame: string): Promise<void>;
  close(): void;
}

export interface AgentTransport {
  connect(receive: (frame: string) => void, closed: () => void): Promise<AgentConnection>;
  chooseDirectory(current?: string): Promise<string | null>;
  openSignInPage(url: string): Promise<void>;
}

type AgentMessage = { type: "frame"; frame: string } | { type: "closed" };

interface AgentBridge {
  core?: {
    Channel?: new (receive: (message: AgentMessage) => void) => object;
    invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  };
}

export function getAgentTransport(): AgentTransport | undefined {
  const core = (window as Window & { __TAURI__?: AgentBridge }).__TAURI__?.core;
  const Channel = core?.Channel;
  if (!core || !Channel) return;

  return {
    chooseDirectory: (current) => core.invoke("agent_choose_directory", { current }),
    openSignInPage: (url) => core.invoke("agent_open_sign_in_page", { url }),
    async connect(receive, closed) {
      const messages = new Channel((message) => {
        if (message.type === "frame") receive(message.frame);
        else closed();
      });
      const { connectionId } = await core.invoke<{ connectionId: string }>("agent_connect", {
        version: PROTOCOL_VERSION, messages,
      });
      let outbound = Promise.resolve();
      return {
        send(frame) {
          const next = outbound.then(() => core.invoke<void>("agent_send", { connectionId, frame }));
          outbound = next.catch(() => {});
          return next;
        },
        close() {
          void core.invoke("agent_disconnect", { connectionId }).catch(() => {});
        },
      };
    },
  };
}
