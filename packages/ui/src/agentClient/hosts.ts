import { hostIdentity, LOCAL_HOST, PROTOCOL_VERSION, type DesktopCommand, type DesktopReply, type HostCatalog, type MethodParameters, type PeerHost } from "@unimux/daemon-protocol";
import { AgentClient, errorText } from "./client";
import type { AgentTransport } from "./transport";

interface HostView {
  catalog?: HostCatalog;
  error?: string;
  sharingError?: string;
}

export function peerIssue(peer?: PeerHost) {
  if (!peer?.online) return "Host is offline. Waiting to reconnect…";
  if (peer.version !== PROTOCOL_VERSION) return "Different protocol version. Update Unimux on both devices.";
}

/** One registry per webview. A client never changes its target, even across disconnects. */
export class HostRegistry {
  readonly local: AgentClient;
  private readonly clients = new Map<string, AgentClient>();
  private readonly listeners = new Set<() => void>();
  private view: HostView = {};
  private registerDesktop?: (client: AgentClient) => void;
  private revision = 0;

  constructor(private readonly transport?: AgentTransport, private readonly localHome = "~") {
    this.local = new AgentClient(transport);
  }

  client(id: string) {
    if (id === LOCAL_HOST) return this.local;
    let client = this.clients.get(id);
    if (!client) {
      client = new AgentClient(this.transport, id);
      client.setUnavailable(peerIssue(this.peer(id)));
      this.clients.set(id, client);
      this.registerDesktop?.(client);
    }
    return client;
  }

  // Registration is passive. Only tabs and observers keep a peer connection open.
  serveDesktop(handle: (client: AgentClient, command: DesktopCommand) => Promise<DesktopReply>) {
    const stops: Array<() => void> = [];
    const register = (client: AgentClient) => {
      stops.push(client.serveDesktop(command => handle(client, command)));
    };
    this.registerDesktop = register;
    register(this.local);
    for (const client of this.clients.values()) register(client);
    return () => {
      this.registerDesktop = undefined;
      for (const stop of stops) stop();
    };
  }

  async openSource(hostId: string, file: MethodParameters<"git.export">) {
    if (hostId === LOCAL_HOST) return this.local.request("git.external", file);
    const { ticket } = await this.client(hostId).request("git.export", file);
    return this.local.request("git.external", { hostId, ticket, path: file.path });
  }

  peer(id: string) {
    return this.view.catalog?.peers.find(peer => peer.id === id);
  }

  home(id: string) {
    if (id === LOCAL_HOST) return this.view.catalog?.local.homeDirectory ?? this.localHome;
    return this.peer(id)?.homeDirectory;
  }

  getSnapshot = () => this.view;

  listen = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(view: HostView) {
    this.view = view;
    for (const [id, client] of this.clients) client.setUnavailable(peerIssue(this.peer(id)));
    for (const listener of this.listeners) listener();
  }

  private async read(method: "hosts.list" | "hosts.refresh" | "hosts.update", change?: MethodParameters<"hosts.update">) {
    const revision = ++this.revision;
    try {
      const catalog = await this.local.request(method, change ?? {});
      if (this.revision === revision) this.publish({ catalog });
    } catch (error) {
      if (this.revision !== revision) return;
      const catalog = this.view.catalog;
      if (change && "sharing" in change) this.publish({ catalog, sharingError: errorText(error) });
      else this.publish({ catalog, error: errorText(error) });
    }
  }

  refresh = () => this.read("hosts.refresh");
  setEnabled = (enabled: boolean) => this.read("hosts.update", { enabled });
  setSharing = (sharing: boolean) => this.read("hosts.update", { sharing });

  async signIn() {
    const { url } = await this.local.request("hosts.signIn", {});
    if (this.view.catalog?.connection === "signIn") await this.local.openExternalLink(url);
  }

  async signOut() {
    await this.local.request("hosts.signOut", {});
    await this.read("hosts.list");
  }

  start = () => {
    const sync = () => {
      const connection = this.local.getConnection();
      if (connection.phase === "ready") void this.read("hosts.list");
      else {
        this.revision++;
        this.publish({ catalog: this.view.catalog, error: connection.error });
      }
    };
    const release = this.local.retain();
    const stop = this.local.listen(sync);
    const unsubscribe = this.local.onHostsChanged(sync);
    sync();
    return () => {
      this.revision++;
      stop();
      unsubscribe();
      release();
    };
  };
}

export function hostRef(hostId: string) {
  return hostId === LOCAL_HOST ? {} : { hostId };
}

export function readHostId(value: unknown) {
  return value === undefined ? LOCAL_HOST : hostIdentity.shape.id.safeParse(value).data;
}

export function sessionKey(hostId: string, sessionId: string) {
  return JSON.stringify([hostId, sessionId]);
}
