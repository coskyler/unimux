import type {
  DirectoryListing, HostResults, DesktopResults, DesktopRequest, DesktopReply, GitResults, Attachment, ConnectionGroup, SessionTelemetry, ProviderDetails, TitleModelSettings, UsageReport, ResetOutcome, MethodParameters, ProviderAuthState, ProviderCommand, LoginStatus, SessionEvent, SessionSnapshot, SessionSummary, SessionListEntry,
} from "@unimux/daemon-protocol";
import { LOCAL_HOST, MessageFrames } from "@unimux/daemon-protocol";
import { rpcError } from "@unimux/daemon-protocol/constants";
import { fromSnapshot, withEvent, type HistoryPage, type SessionState } from "./session";
import { SessionList } from "./sessionList";
import type { AgentConnection, AgentTransport } from "./transport";

interface Results extends GitResults, DesktopResults, HostResults {
  "directory.list": DirectoryListing;
  "logins.list": LoginStatus[];
  "logins.create": string;
  "logins.update": null;
  "logins.remove": null;
  "logins.signOut": null;
  "providers.update": null;
  "login.titleModel": TitleModelSettings;
  "login.details": ProviderDetails;
  "login.usage.watch": null;
  "login.usage.refresh": null;
  "login.usage.reset": ResetOutcome;
  "session.telemetry.watch": SessionTelemetry | null;
  "session.background.stop": null;
  "connections.open": {handle: string};
  "connections.read": ConnectionGroup[];
  "connections.close": null;
  "connections.action": { authorizationUrl?: string };
  "session.configure": SessionSummary;
  "login.auth": ProviderAuthState;
  "login.commands": ProviderCommand[];
  "sessions.list": SessionListEntry[];
  "sessions.watch": null;
  "session.markRead": null;
  "session.create": SessionSummary;
  "session.subscribe": SessionSnapshot;
  "session.unsubscribe": null;
  "session.history": HistoryPage;
  "attachment.url": {url:string};
  "html.preview.url": { url: string };
  "session.file.url": { url: string; mimeType: string };
  "session.item.text": { text: string; length: number };
  "session.item.read": {size:number;data:string};
  "attachment.stage": Attachment;
  "attachment.upload.abort": null;
  "attachment.upload": Attachment | null;
  "session.queue.start": null;
  "session.queue.withdraw": null;
  "session.queue.steer": { turnId: string };
  "session.queue.remove": null;
  "session.send": { turnId: string };
  "session.command": { turnId: string };
  "session.interrupt": { accepted: boolean };
  "session.respond": null;
  "session.reopen": SessionSummary;
}

type Method = keyof Results;
type Listener = () => void;
type Phase = "offline" | "connecting" | "ready" | "unavailable";
interface ConnectionView { phase: Phase; error?: string }
interface SessionView {
  phase: "syncing" | "ready" | "error" | "missing";
  data?: SessionState;
  error?: string;
}
interface SessionEntry {
  id: string;
  listeners: Set<Listener>;
  view: SessionView;
  attaching?: { events: SessionEvent[] };
  refresh: number;
  remote: boolean;
}
interface Pending {
  finish(value: unknown): void;
  fail(error: Error): void;
  receiving?(partial: boolean): void;
}

const SYNCING: SessionView = { phase: "syncing" };

export class AgentRpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

export class AgentConnectionError extends Error {}

export class AgentClient {
  readonly sessionList = new SessionList(this);
  private connection?: AgentConnection;
  private readonly frames = new MessageFrames();
  private receiving = false;
  private status: ConnectionView;
  private listeners = new Set<Listener>();
  private sessions = new Map<string, SessionEntry>();
  private pending = new Map<number, Pending>();
  private generation = 0;
  private nextId = 0;
  private demand = 0;
  private attempts = 0;
  private reconnect?: ReturnType<typeof setTimeout>;
  private handleChanges = new Map<string, Listener>();
  onHandleChanged(method: "git.changed" | "connections.changed", handle: string, listener: Listener) {
    const key = method + "/" + handle;
    this.handleChanges.set(key, listener);
    return () => { this.handleChanges.delete(key); };
  }

  onConnectionsChanged(handle: string, listener: Listener) {
    return this.onHandleChanged("connections.changed", handle, listener);
  }

  private readonly hostListeners = new Set<Listener>();
  onHostsChanged(listener: Listener) {
    this.hostListeners.add(listener);
    return () => { this.hostListeners.delete(listener); };
  }

  private authListeners = new Set<(id: string, state: ProviderAuthState) => void>();
  onAuth(listener: (id: string, state: ProviderAuthState) => void) {
    this.authListeners.add(listener);
    return () => { this.authListeners.delete(listener); };
  }

  private desktopHandler?: (command: DesktopRequest["command"]) => Promise<DesktopReply>;

  serveDesktop(handler: NonNullable<AgentClient["desktopHandler"]>) {
    this.desktopHandler = handler;
    const register = () => {
      if (this.status.phase === "ready") void this.request("desktop.host", { enabled: true }).catch(error => console.warn("Desktop registration failed", error));
    };
    const stop = this.listen(register);
    register();
    return () => {
      stop();
      this.desktopHandler = undefined;
      if (this.status.phase === "ready") void this.request("desktop.host", { enabled: false }).catch(() => {});
    };
  }

  private loginListeners = new Set<() => void>();
  private quotaWatches = new Map<string, { listeners: Set<(report: UsageReport) => void>; report?: UsageReport }>();
  private telemetryWatches = new Map<string, {
    listeners: Set<Listener>; state?: SessionTelemetry; attempt?: object; remote: boolean;
  }>();
  private commandLists = new Map<string, { expires: number; result: Promise<ProviderCommand[]> }>();

  private unavailable?: string;

  constructor(private readonly transport?: AgentTransport, readonly hostId: string = LOCAL_HOST) {
    this.status = transport ? { phase: "offline" } : {
      phase: "unavailable", error: "Open the unimux desktop app to connect to the daemon.",
    };
  }

  setUnavailable(reason?: string) {
    if (this.unavailable === reason || !this.transport) return;
    this.unavailable = reason;
    this.reset();
    this.setConnection(reason ? { phase: "unavailable", error: reason } : { phase: "offline" });
    if (!reason) this.retry();
  }

  getConnection = () => this.status;

  listen = (listener: Listener) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  retain() {
    ++this.demand;
    if (this.demand === 1) this.retry();
    return () => {
      if (--this.demand === 0) {
        queueMicrotask(() => {
          if (!this.demand && this.transport && !this.unavailable) {
            this.reset();
            this.attempts = 0;
            this.setConnection({ phase: "offline" });
          }
        });
      }
    };
  }

  retry = () => {
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    if (!this.transport || this.unavailable || !this.demand || this.connection || this.status.phase === "connecting") return;
    this.setConnection({ phase: "connecting", error: this.status.error });
    const generation = ++this.generation;
    void this.transport.connect(
      (frame) => { if (generation === this.generation) this.receive(frame); },
      () => { if (generation === this.generation) this.lost("Lost connection to the daemon."); },
      this.hostId,
    ).then((connection) => {
      if (generation !== this.generation || !this.demand) {
        connection.close();
        return;
      }
      this.connection = connection;
      this.attempts = 0;
      this.setConnection({ phase: "ready" });
      for (const entry of this.sessions.values()) void this.attach(entry);
      this.refreshLogins();
      for (const sessionId of this.telemetryWatches.keys()) this.attachTelemetry(sessionId);
    }, (error: unknown) => {
      if (generation === this.generation) this.lost(errorText(error));
    });
  };

  chooseAttachments() {
    return this.transport?.chooseAttachments(this.hostId);
  }

  async openExternalLink(url: string) {
    if (!this.transport) throw new AgentConnectionError("Open the desktop app to launch the browser.");
    await this.transport.openExternalLink(url);
  }

  async openSignInPage(url: string) {
    if (!this.transport) throw new AgentConnectionError("Open the desktop app to launch the sign-in page.");
    await this.transport.openSignInPage(url);
  }

  private loginCatalog: { entries?: LoginStatus[]; error?: string } = {};
  private catalogRequest?: Promise<LoginStatus[]>;
  getLogins = () => this.loginCatalog;

  get enabledLogins() {
    return this.loginCatalog.entries?.filter(p => p.enabled && p.providerEnabled && !p.retired).map(p => p.id);
  }

  followLogins = (listener: Listener) => {
    this.loginListeners.add(listener);
    if (this.loginListeners.size === 1) this.refreshLogins();
    return () => { this.loginListeners.delete(listener); };
  };

  private refreshLogins() {
    if (!this.loginListeners.size || this.status.phase !== "ready") return;
    const request = this.catalogRequest = this.request("logins.list", {});
    const publish = (snapshot: typeof this.loginCatalog) => {
      if (this.catalogRequest !== request) return;
      this.loginCatalog = snapshot;
      for (const listener of this.loginListeners) listener();
    };
    void request.then(entries => publish({ entries }), error => publish({ ...this.loginCatalog, error:errorText(error) }));
  }

  watchUsage(loginId: string, listener: (report: UsageReport) => void) {
    let watch = this.quotaWatches.get(loginId);
    if (!watch) {
      watch = { listeners: new Set() };
      this.quotaWatches.set(loginId, watch);
      void this.request("login.usage.watch", { loginId, enabled: true }).catch(() => {
        if (this.quotaWatches.get(loginId) === watch) this.usageChanged(loginId, {windows:[],issue:"unavailable"});
      });
    }
    const current = watch;
    current.listeners.add(listener);
    if (current.report) listener(current.report);
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size || this.quotaWatches.get(loginId) !== current) return;
      this.quotaWatches.delete(loginId);
      void this.request("login.usage.watch", { loginId, enabled: false }).catch(() => {});
    };
  }

  getTelemetry = (sessionId: string) => this.telemetryWatches.get(sessionId)?.state;

  watchTelemetry(sessionId: string, listener: Listener) {
    let entry = this.telemetryWatches.get(sessionId);
    if (!entry) {
      entry = { listeners: new Set(), remote: false };
      this.telemetryWatches.set(sessionId, entry);
    }
    entry.listeners.add(listener);
    this.attachTelemetry(sessionId);
    const current = entry;
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size || this.telemetryWatches.get(sessionId) !== current) return;
      // Keep the observation while the conversation is followed; pausing observation is not data loss.
      current.attempt = undefined;
      if (current.remote && this.connection) void this.request("session.telemetry.watch", { sessionId, enabled: false }).catch(() => {});
      current.remote = false;
      if (!this.sessions.has(sessionId)) this.telemetryWatches.delete(sessionId);
    };
  }

  private attachTelemetry(sessionId: string) {
    const entry = this.telemetryWatches.get(sessionId);
    if (!this.connection || !entry?.listeners.size || entry.remote || entry.attempt) return;
    const attempt = entry.attempt = {};
    entry.remote = true;
    void this.request("session.telemetry.watch", { sessionId, enabled: true }).then(state => {
      if (entry.attempt === attempt && state) this.telemetryChanged(sessionId, state);
    }, () => {
      if (entry.attempt !== attempt) return;
      entry.remote = false;
    }).finally(() => { if (entry.attempt === attempt) entry.attempt = undefined; });
  }

  private telemetryChanged(sessionId: string, state: SessionTelemetry) {
    const entry = this.telemetryWatches.get(sessionId);
    if (!entry?.remote || entry.state && state.revision <= entry.state.revision) return;
    entry.state = state;
    for (const listener of entry.listeners) listener();
  }

  private usageChanged(loginId: string, report: UsageReport) {
    const watch = this.quotaWatches.get(loginId);
    if (!watch) return;
    watch.report = report;
    for (const listener of watch.listeners) listener(report);
  }

  commands(scope: MethodParameters<"login.commands">) {
    const key = JSON.stringify(scope);
    const cached = this.commandLists.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    this.commandLists.delete(key);
    if (this.commandLists.size >= 32) this.commandLists.delete(this.commandLists.keys().next().value!);
    const result = this.request("login.commands", scope);
    const entry = { result, expires: Date.now() + 20_000 };
    this.commandLists.set(key, entry);
    void result.catch(() => {
      if (this.commandLists.get(key) === entry) this.commandLists.delete(key);
    });
    return result;
  }

  getSession(id: string): SessionView {
    return this.sessions.get(id)?.view ?? SYNCING;
  }

  follow(id: string, listener: Listener) {
    let entry = this.sessions.get(id);
    if (!entry) {
      entry = { id, listeners: new Set(), view: SYNCING, refresh: 0, remote: false };
      this.sessions.set(id, entry);
    }
    entry.listeners.add(listener);
    if (entry.view === SYNCING) void this.attach(entry);
    const followed = entry;
    return () => {
      followed.listeners.delete(listener);
      // React may replace a subscriber in the same commit.
      queueMicrotask(() => this.release(followed));
    };
  }

  retrySession(id: string) {
    const entry = this.sessions.get(id);
    if (entry) void this.attach(entry);
  }

  async waitUntilSubscribed(id: string) {
    let release: (() => void) | undefined;
    let unlisten: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        function failed(message: string) {
          reject(new AgentConnectionError(message));
        }
        const check = () => {
          const view = this.getSession(id);
          if (view.phase === "ready") resolve();
          else if (view.phase === "error" || view.phase === "missing") failed(view.error ?? "Unable to open the session.");
          else if (!this.connection) failed("Lost connection while opening the session.");
        };
        unlisten = this.listen(check);
        release = this.follow(id, check);
        check();
      });
      return () => release?.();
    } catch (error) {
      release?.();
      throw error;
    } finally {
      unlisten?.();
    }
  }

  request<M extends Method>(method: M, params: MethodParameters<M>): Promise<Results[M]> {
    const connection = this.connection;
    if (!connection) return Promise.reject(new AgentConnectionError("Daemon is disconnected."));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const complete = () => {
        clearTimeout(timeout);
        this.pending.delete(id);
      };
      const request: Pending = {
        finish: (value) => { complete(); resolve(value as Results[M]); },
        fail: (error) => { complete(); reject(error); },
      };
      this.pending.set(id, request);
      void connection.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })).then(() => {
        // Transmission time is not provider/daemon response time. Disk-backed
        // media acquisition can run as long as needed; disconnect still fails it.
        if (!this.pending.has(id) || method.startsWith("git.") || method === "connections.open" || method === "attachment.stage") return;
        const limit = method === "connections.read" ? 35_000 : 15_000;
        let remaining = limit;
        let started: number | undefined;
        request.receiving = partial => {
          // An in-flight message blocks all replies. Pause each request's own
          // budget only for that transfer, and still time out a stalled stream.
          const now = performance.now();
          if (started !== undefined) remaining -= now - started;
          started = partial ? undefined : now;
          clearTimeout(timeout);
          timeout = setTimeout(() => request.fail(new AgentConnectionError("The daemon did not reply.")),
            partial ? limit : remaining);
        };
        request.receiving(this.receiving);
      }, (error: unknown) => {
        this.pending.get(id)?.fail(new AgentConnectionError(errorText(error)));
      });
    });
  }

  private async attach(entry: SessionEntry) {
    if (!this.connection || entry.attaching || !entry.listeners.size) return;
    const attempt = { events: [] as SessionEvent[] };
    entry.attaching = attempt;
    entry.remote = true;
    ++entry.refresh;
    this.setSession(entry, { phase: "syncing", data: entry.view.data });
    try {
      const snapshot = await this.request("session.subscribe", { sessionId: entry.id });
      if (entry.attaching !== attempt) return;
      let data = fromSnapshot(snapshot);
      for (const event of attempt.events) {
        if (event.sequence <= data.sequence) continue;
        if (event.sequence !== data.sequence + 1) {
          this.lost("Session updates arrived out of order. Reconnecting.");
          return;
        }
        data = withEvent(data, event);
      }
      this.setSession(entry, { phase: "ready", data });
    } catch (error) {
      if (entry.attaching !== attempt) return;
      const missing = error instanceof AgentRpcError && error.code === rpcError.notFound;
      this.setSession(entry, { phase: missing ? "missing" : "error", error: errorText(error), data: entry.view.data });
    } finally {
      if (entry.attaching === attempt) entry.attaching = undefined;
      this.release(entry);
    }
  }

  private release(entry: SessionEntry) {
    if (entry.listeners.size || entry.attaching || this.sessions.get(entry.id) !== entry) return;
    this.sessions.delete(entry.id);
    if (!this.telemetryWatches.get(entry.id)?.listeners.size) this.telemetryWatches.delete(entry.id);
    if (entry.remote && this.connection) {
      void this.request("session.unsubscribe", { sessionId: entry.id }).catch(() => {});
    }
  }

  private receive(frame: string) {
    let packet: unknown;
    try {
      packet = this.frames.accept(frame);
      if (packet === undefined || this.receiving) {
        this.receiving = packet === undefined;
        for (const request of this.pending.values()) request.receiving?.(this.receiving);
        if (this.receiving) return;
      }
    } catch {
      this.lost("The daemon sent an unreadable message.");
      return;
    }
    if (!packet || typeof packet !== "object" || !("jsonrpc" in packet) || packet.jsonrpc !== "2.0") return;
    if ("id" in packet && typeof packet.id === "number") {
      const request = this.pending.get(packet.id);
      if ("error" in packet) {
        const error = packet.error as { code: number; message: string };
        request?.fail(new AgentRpcError(error.code, error.message));
      } else {
        request?.finish("result" in packet ? packet.result : undefined);
      }
    } else if ("method" in packet && packet.method === "desktop.request" && "params" in packet) {
      const { id, command } = packet.params as DesktopRequest;
      const generation = this.generation;
      void this.desktopHandler?.(command).catch(error => ({ error: errorText(error) })).then(result => {
        if (generation === this.generation) return this.request("desktop.reply", { id, result });
      }).catch(error => console.warn("Desktop reply failed", error));
    } else if ("method" in packet && packet.method === "session.event" && "params" in packet) {
      this.event(packet.params as SessionEvent);
    } else if ("method" in packet && packet.method === "sessions.changed" && "params" in packet) {
      this.sessionList.changed(packet.params as SessionListEntry);
    } else if ("method" in packet && (packet.method === "connections.changed" || packet.method === "git.changed") && "params" in packet) {
      const { handle } = packet.params as { handle: string };
      this.handleChanges.get(packet.method + "/" + handle)?.();
    } else if ("method" in packet && packet.method === "session.telemetry.changed" && "params" in packet) {
      const { sessionId, state } = packet.params as { sessionId: string; state: SessionTelemetry };
      this.telemetryChanged(sessionId, state);
    } else if ("method" in packet && packet.method === "hosts.changed") {
      for (const listener of this.hostListeners) listener();
    } else if ("method" in packet && packet.method === "logins.changed") {
      this.commandLists.clear();
      this.refreshLogins();
    } else if ("method" in packet && packet.method === "login.auth.changed" && "params" in packet) {
      const { loginId, state } = packet.params as { loginId: string; state: ProviderAuthState };
      this.commandLists.clear();
      for (const listener of this.authListeners) listener(loginId, state);
    } else if ("method" in packet && packet.method === "login.usage.changed" && "params" in packet) {
      const report = packet.params as UsageReport & { loginId: string };
      this.usageChanged(report.loginId, report);
    }
  }

  private event(event: SessionEvent) {
    const entry = this.sessions.get(event.sessionId);
    if (!entry) return;
    if (entry.attaching) {
      if (entry.attaching.events.length >= 2048) {
        this.lost("The session sent updates faster than it could synchronize. Reconnecting.");
      } else {
        entry.attaching.events.push(event);
      }
      return;
    }
    const data = entry.view.data;
    if (entry.view.phase !== "ready" || !data || event.sequence <= data.sequence) return;
    if (event.sequence !== data.sequence + 1) {
      void this.attach(entry);
      return;
    }
    this.setSession(entry, { phase: "ready", data: withEvent(data, event) });
  }

  private reset() {
    this.sessionList.disconnected();
    this.frames.reset();
    this.receiving = false;
    ++this.generation;
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.connection?.close();
    this.connection = undefined;
    this.catalogRequest = undefined;
    this.commandLists.clear();
    this.quotaWatches.clear();
    for (const entry of this.telemetryWatches.values()) {
      entry.attempt = undefined;
      entry.remote = false;
      if (entry.state) {
        entry.state = { ...entry.state, revision: -1,
          context: { ...entry.state.context, status: entry.state.context.value ? "stale" : "unavailable" } };
      }
      for (const listener of entry.listeners) listener();
    }
    for (const entry of this.sessions.values()) {
      entry.attaching = undefined;
      entry.remote = false;
      ++entry.refresh;
      this.setSession(entry, { phase: "syncing", data: entry.view.data });
      this.release(entry);
    }
    for (const request of this.pending.values()) request.fail(new AgentConnectionError("Daemon disconnected."));
  }

  private lost(error: string) {
    this.reset();
    this.setConnection({ phase: "offline", error });
    if (this.demand) this.reconnect = setTimeout(this.retry, Math.min(500 * 2 ** this.attempts++, 8000));
  }

  private setConnection(status: ConnectionView) {
    this.status = status;
    if (status.phase === "ready") void this.sessionList.refresh();
    for (const listener of this.listeners) listener();
  }

  private setSession(entry: SessionEntry, view: SessionView) {
    entry.view = view;
    for (const listener of entry.listeners) listener();
  }
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
