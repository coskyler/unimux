import { MAX_OUTPUT_BUFFER_BYTES, messageFrames, PROTOCOL_VERSION, type PeerHost } from "@unimux/daemon-protocol";
import { AgentClient, chooseFiles, peerIssue, type AgentConnection, type AgentTransport } from "@unimux/ui/chat";
import { openLink, type NetworkView } from "../native";

export const unverifiedHost = "Host is unavailable or its identity changed.";
export const reconnecting = "Reconnecting…";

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
  private failures = 0;
  private cancelOpening?: () => void;

  constructor(readonly id: string, home: string, private recover: (failures: number) => void) {
    this.home = home;
    this.client = new AgentClient(this, id);
  }

  update(view: NetworkView | undefined, peer: PeerHost | undefined, visible: boolean) {
    const current = peer?.id === this.id ? peer : undefined;
    if (current) this.home = current.homeDirectory;
    const next = view?.state === "connected" && view.port && view.token
      ? { port: view.port, token: view.token } : undefined;
    // Only a live directory can say that the remote computer is offline.
    if (!visible || !next) return this.pause();
    const issue = current?.online ? peerIssue(current) : "Host is offline";
    if (issue) return this.pause(issue);
    if (this.endpoint && (this.endpoint.port !== next.port || this.endpoint.token !== next.token)) this.pause();
    this.endpoint = next;
    this.client.setUnavailable();
  }

  pause(reason = reconnecting) {
    this.client.setUnavailable(reason);
    this.cancelOpening?.();
    this.endpoint = undefined;
    this.failures = 0;
  }

  refresh() {
    // An explicit pull can supersede an unfinished handshake. A healthy
    // connection keeps its subscriptions and gets a native ping instead.
    if (this.cancelOpening) {
      this.client.setUnavailable(reconnecting);
      this.cancelOpening();
      this.client.setUnavailable();
    } else this.client.retry();
    return this.client.sessionList.refresh();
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
      const timeout = setTimeout(() => fail("Timed out connecting to host.", true), 12_000);
      const fail = (reason: string, unreachable = false) => {
        if (this.cancelOpening !== cancel) return;
        this.cancelOpening = undefined;
        clearTimeout(timeout);
        reject(new Error(reason));
        socket.close();
        if (unreachable) this.recover(++this.failures);
      };
      const cancel = () => fail("Connection paused.");
      this.cancelOpening = cancel;
      socket.onclose = () => fail("Cannot reach this host. Retrying…", true);
      socket.onopen = () => socket.send(JSON.stringify({
        jsonrpc: "2.0", id: 0, method: "hello", params: { version: PROTOCOL_VERSION, hostId, mediaPort: port },
      }));
      socket.onmessage = ({ data }) => {
        if (this.cancelOpening !== cancel) return;
        if (typeof data !== "string") return fail("Unexpected binary frame.");
        try {
          const reply = JSON.parse(data);
          if (reply.jsonrpc === "2.0" && reply.id === 0 && reply.result?.hostId === hostId &&
              reply.result.version === PROTOCOL_VERSION && typeof reply.result.instanceId === "string" && reply.result.instanceId) {
            clearTimeout(timeout);
            this.cancelOpening = undefined;
            this.failures = 0;
            socket.onclose = closed;
            socket.onmessage = ({ data }) => typeof data === "string" ? receive(data) : socket.close();
            resolve(stream(socket));
            return;
          }
        } catch { /* Treat invalid replies as an unverified endpoint. */ }
        fail(unverifiedHost);
      };
    });
  }
}
