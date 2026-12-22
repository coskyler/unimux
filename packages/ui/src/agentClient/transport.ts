import { LOCAL_HOST, messageFrames } from "@unimux/daemon-protocol";
import { PROTOCOL_VERSION } from "@unimux/daemon-protocol/constants";

export interface AgentConnection {
  send(frame: string): Promise<void>;
  close(): void;
}

export interface AgentTransport {
  connect(receive: (frame: string) => void, closed: () => void, hostId?: string): Promise<AgentConnection>;
  homeDirectory(): Promise<string>;
  chooseAttachments(hostId?: string): Promise<(File | string)[]>;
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

export function chooseFiles(): Promise<File[]> {
  return new Promise(resolve => {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.multiple = true;
    picker.hidden = true;
    const finish = () => {
      picker.remove();
      resolve(Array.from(picker.files ?? []));
    };
    picker.onchange = finish;
    picker.oncancel = finish;
    document.body.append(picker);
    picker.click();
  });
}

export function getAgentTransport(): AgentTransport | undefined {
  const core = (window as Window & { __TAURI__?: AgentBridge }).__TAURI__?.core;
  const Channel = core?.Channel;
  if (!core || !Channel) return;

  return {
    chooseAttachments: (hostId = LOCAL_HOST) => hostId === LOCAL_HOST ? core.invoke<string[]>("agent_choose_attachments") : chooseFiles(),
    openExternalLink: (url) => core.invoke("agent_open_external_link", { url }),
    homeDirectory: () => core.invoke("agent_home_directory"),
    openSignInPage: (url) => core.invoke("agent_open_sign_in_page", { url }),
    async connect(receive, closed, hostId = LOCAL_HOST) {
      const messages = new Channel((message) => {
        if (message.type === "frame") receive(message.frame);
        else closed();
      });
      const { connectionId } = await core.invoke<{ connectionId: string }>("agent_connect", {
        version: PROTOCOL_VERSION, messages, ...(hostId !== LOCAL_HOST && { hostId }),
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
