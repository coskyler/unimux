import { isDeepStrictEqual } from "node:util";
import { EventEmitter } from "node:events";
import type { ConnectionAction, ConnectionGroup, ProviderConnection } from "@unimux/daemon-protocol";
import { errorMessage } from "../../../../errors.js";
import type { ConnectionSource } from "../types.js";
import { codexPages } from "./pages.js";
import type { CodexRpc } from "./rpc.js";

interface Server {
  name: string;
  environmentId?: string;
  httpOrigin?: string;
  pluginId?: string;
  runtimeStatus?: string;
  authStatus?: string;
}
interface InstalledApp { id: string; runtimeName?: string; enabled: boolean; callable: boolean }
const serverId = (s: Server) => JSON.stringify(["server", s.name, s.environmentId ?? null, s.httpOrigin ?? null, s.pluginId ?? null]);

interface Config {
  mcp_servers?: Record<string, { enabled?: boolean }>;
  apps?: Record<string, unknown>;
  features?: { apps?: boolean };
}
const nativeStates: Record<string, ProviderConnection["status"]> = {
  disabled: "disabled", connected: "connected", authenticationRequired: "needs-auth",
  starting: "pending", notStarted: "configured", failed: "failed", cancelled: "failed",
};

export class CodexConnections implements ConnectionSource {
  private events = new EventEmitter();
  private logins = new Map<string, { name: string; loginId?: string; timer: NodeJS.Timeout }>();
  constructor(private rpc: CodexRpc, private cwd: string, private threadId?: string) {}

  get authenticating() { return this.logins.size > 0; }
  subscribe(listener: () => void) {
    this.events.on("change", listener);
    return () => { this.events.off("change", listener); };
  }
  notify(method: string, value: unknown) {
    const p = value as { threadId?: string; name?: string; loginId?: string };
    if (p?.threadId && p.threadId !== this.threadId) return;
    if (method === "mcpServer/oauthLogin/completed" && p) {
      const matches = [...this.logins].filter(([, login]) => login.loginId && p.loginId
        ? login.loginId === p.loginId : login.name === p.name);
      if (matches.length === 1) this.finish(matches[0]![0]);
    }
    if (["app/list/updated", "mcpServer/startupStatus/updated", "mcpServer/status/updated", "mcpServer/oauthLogin/completed"].includes(method))
      this.events.emit("change");
  }
  private finish(id: string) {
    clearTimeout(this.logins.get(id)?.timer);
    this.logins.delete(id);
    this.events.emit("change");
  }
  dispose() {
    for (const login of this.logins.values()) clearTimeout(login.timer);
    this.logins.clear();
    this.events.emit("change");
  }

  async read(refresh: boolean): Promise<ConnectionGroup[]> {
    const group = async (kind: ConnectionGroup["kind"], read: () => Promise<ProviderConnection[]>): Promise<ConnectionGroup> => {
      try { return { kind, discovery: "ready", rows: await read() }; }
      catch (error) { return { kind, discovery: "incomplete", rows: [], error: errorMessage(error) }; }
    };
    const config = this.draftConfig();
    return Promise.all([group("app", () => this.apps(config, refresh)), group("mcp", async () => (await this.servers(config)).map(s => s.row))]);
  }
  private async draftConfig() {
    if (this.threadId) return;
    const read = async (cwd?: string) => {
      const response = await this.rpc.request("config/read", { cwd, includeLayers: false }) as { config: Config };
      return response.config;
    };
    const [global, project] = await Promise.all([read(), read(this.cwd)]);
    return { global, project };
  }
  private async apps(config: ReturnType<CodexConnections["draftConfig"]>, refresh: boolean): Promise<ProviderConnection[]> {
    const { apps } = await this.rpc.request("app/installed", { threadId: this.threadId, forceRefresh: refresh }) as { apps: InstalledApp[] };
    const draft = await config;
    const samePolicy = !draft || (isDeepStrictEqual(draft.project.apps, draft.global.apps) &&
      draft.project.features?.apps === draft.global.features?.apps);
    const names = new Map<string, string>();
    for (let start = 0; start < apps.length; start += 100) {
      const appIds = apps.slice(start, start + 100).map(app => app.id);
      const meta = await this.rpc.request("app/read", { threadId: this.threadId, appIds }).catch(() => undefined) as
        { apps?: { id: string; name: string }[] } | undefined;
      for (const item of meta?.apps ?? []) names.set(item.id, item.name);
    }
    return apps.map(app => ({
      id: JSON.stringify(["app", app.id]), name: names.get(app.id) ?? app.runtimeName ?? app.id, source: "Codex Apps",
      status: !samePolicy ? "unknown" : app.callable ? "available" : app.enabled ? "configured" : "disabled",
    }));
  }
  private async servers(config = this.draftConfig()) {
    const draft = await config;
    const servers = new Map<string, Server>();
    for await (const page of codexPages<Server>(this.rpc, "mcpServerStatus/list", { threadId: this.threadId, detail: "toolsAndAuthOnly" }))
      for (const s of page) if (s.name) servers.set(serverId(s), s);
    if (draft) {
      // Threadless status is global. A project override with the same name has its own identity.
      for (const [id, server] of servers) {
        if (!isDeepStrictEqual(draft.global.mcp_servers?.[server.name], draft.project.mcp_servers?.[server.name])) servers.delete(id);
      }
      const listed = new Set([...servers.values()].map(s => s.name));
      for (const [name, settings] of Object.entries(draft.project.mcp_servers ?? {})) {
        if (!listed.has(name)) servers.set(serverId({ name }), { name, runtimeStatus: settings.enabled === false ? "disabled" : "notStarted" });
      }
    }
    const nameCounts = new Map<string, number>();
    for (const { name } of servers.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    const rows = [...servers].map(([id, s]) => {
      const status = this.logins.has(id) ? "pending" : nativeStates[s.runtimeStatus ?? ""] ?? (s.authStatus === "notLoggedIn" ? "needs-auth" : this.threadId ? "unknown" : "configured");
      const unique = nameCounts.get(s.name) === 1;
      const row: ProviderConnection = { id, name: s.name, source: s.name === "codex_apps" ? "Codex Apps transport" : "Direct MCP", status };
      if (unique && status === "needs-auth") row.actions = ["signIn"];
      return { row, server: s };
    });
    return rows;
  }
  async act(id: string, action: ConnectionAction, valid: () => boolean) {
    const entry = (await this.servers()).find(e => e.row.id === id);
    if (!valid() || !entry?.row.actions?.includes(action) || this.logins.has(id)) throw new Error("This connection action is unavailable");
    const { name } = entry.server;
    const timer = setTimeout(() => this.finish(id), 600_000);
    timer.unref();
    this.logins.set(id, { name, timer });
    try {
      const result = await this.rpc.request("mcpServer/oauth/login", { name, timeoutSecs: 600, threadId: this.threadId }) as { authorizationUrl?: string; loginId?: string };
      const login = this.logins.get(id);
      if (login) login.loginId = result.loginId;
      if (!result.authorizationUrl) { this.finish(id); return {}; }
      const url = new URL(result.authorizationUrl);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid authorization URL");
      this.events.emit("change");
      return { authorizationUrl: url.href };
    } catch (error) { this.finish(id); throw error; }
  }
}
