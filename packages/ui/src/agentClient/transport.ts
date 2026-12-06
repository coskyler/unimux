import { messageFrames } from "@unimux/daemon-protocol";
import { PROTOCOL_VERSION } from "@unimux/daemon-protocol/constants";

export interface AgentConnection {
  send(frame: string): Promise<void>;
  close(): void;
}

export interface AgentTransport {
  connect(receive: (frame: string) => void, closed: () => void): Promise<AgentConnection>;
  homeDirectory(): Promise<string>;
  chooseDirectory(current: string): Promise<string | null>;
  chooseAttachments(): Promise<string[]>;
  openExternalLink(url: string): Promise<void>;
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
    chooseAttachments: () => core.invoke("agent_choose_attachments"),
    openExternalLink: (url) => core.invoke("agent_open_external_link", { url }),
    homeDirectory: () => core.invoke("agent_home_directory"),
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
          outbound = outbound.then(async () => {
            try {
              for (const part of messageFrames(frame)) await core.invoke<void>("agent_send", { connectionId, frame: part });
            } catch (error) {
              // A partial message cannot be resumed on the same ordered stream.
              closed();
              throw error;
            }
          });
          return outbound;
        },
        close() {
          void core.invoke("agent_disconnect", { connectionId }).catch(() => {});
        },
      };
    },
  };
}
