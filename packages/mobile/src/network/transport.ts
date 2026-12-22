import { MAX_OUTPUT_BUFFER_BYTES, messageFrames, PROTOCOL_VERSION, type PeerHost } from "@unimux/daemon-protocol";
import { AgentClient, chooseFiles, peerIssue, type AgentConnection, type AgentTransport } from "@unimux/ui/chat";
import { openLink, type NetworkView } from "../native";

function stream(socket: WebSocket): AgentConnection {
  let outbound = Promise.resolve();
  return {
    send(message) {
      outbound = outbound.then(async () => {
        for (const frame of messageFrames(message)) {
          while (socket.readyState === WebSocket.OPEN && socket.bufferedAmount > MAX_OUTPUT_BUFFER_BYTES) {
            await new Promise(resolve => setTimeout(resolve, 15));
          }
          if (socket.readyState !== WebSocket.OPEN) throw new Error("Host disconnected.");
          socket.send(frame);
        }
      }).catch(error => {
        // A partially sent message cannot be resumed on this stream.
        socket.close();
        throw error;
      });
      return outbound;
    },
    close: () => socket.close(),
  };
}

// The shared client owns retries, subscriptions and snapshot recovery. Its
// transport can refresh its loopback endpoint but never change its peer.
export class MobileHost implements AgentTransport {
  readonly client: AgentClient;
  private endpoint?: { port: number; token: string };
  private home: string;

  constructor(readonly id: string, home: string) {
    this.home = home;
    this.client = new AgentClient(this, id);
  }

  update(view: NetworkView | undefined, peer: PeerHost | undefined, visible: boolean) {
    const current = peer?.id === this.id ? peer : undefined;
    if (current) this.home = current.homeDirectory;
    const next = view?.state === "connected" && view.port && view.token
      ? { port: view.port, token: view.token } : undefined;
    if (this.endpoint && (this.endpoint.port !== next?.port || this.endpoint.token !== next?.token)) {
      this.client.setUnavailable("Reconnecting…");
    }
    this.endpoint = next;
    this.client.setUnavailable(!visible ? "Connection paused." : !next ? "Reconnecting…" : peerIssue(current));
  }

  homeDirectory = async () => this.home;
  chooseAttachments = chooseFiles;
  openExternalLink = openLink;
  openSignInPage = openLink;

  connect(receive: (frame: string) => void, closed: () => void, hostId?: string): Promise<AgentConnection> {
    return new Promise((resolve, reject) => {
      if (!this.endpoint || this.id !== hostId) throw new Error("Host is offline.");
      const { port, token } = this.endpoint;
      const socket = new WebSocket("ws://127.0.0.1:" + port + "/rpc/" + token + "/" + hostId);
      let ready = false;
      const timeout = setTimeout(() => fail("Timed out connecting to host."), 12_000);
      function fail(reason: string) {
        clearTimeout(timeout);
        reject(new Error(reason));
        socket.close();
      }
      socket.onclose = () => {
        clearTimeout(timeout);
        if (ready) closed();
        else reject(new Error("Cannot reach this host. Retrying…"));
      };
      socket.onopen = () => socket.send(JSON.stringify({
        jsonrpc: "2.0", id: 0, method: "hello", params: { version: PROTOCOL_VERSION, hostId, mediaPort: port },
      }));
      socket.onmessage = ({ data }) => {
        if (typeof data !== "string") return fail("Unexpected binary frame.");
        if (ready) return receive(data);
        try {
          const reply = JSON.parse(data);
          if (reply.jsonrpc === "2.0" && reply.id === 0 && reply.result?.hostId === hostId &&
              reply.result.version === PROTOCOL_VERSION && typeof reply.result.instanceId === "string" && reply.result.instanceId) {
            clearTimeout(timeout);
            ready = true;
            resolve(stream(socket));
            return;
          }
        } catch { /* Treat invalid replies as an unverified endpoint. */ }
        fail("Host is unavailable or its identity changed.");
      };
    });
  }
}
