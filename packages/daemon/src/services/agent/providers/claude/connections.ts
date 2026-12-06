import { EventEmitter } from "node:events";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import type { ConnectionAction, ConnectionGroup, ProviderConnection } from "@unimux/daemon-protocol";
import type { ConnectionSource } from "../types.js";

type QueryControls = Partial<Pick<Query, "mcpServerStatus" | "reconnectMcpServer">>;

export class ClaudeConnections implements ConnectionSource {
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly events = new EventEmitter();
  constructor(private query: QueryControls) {}

  get authenticating() { return this.pending.size > 0; }
  subscribe(listener: () => void) {
    this.events.on("change", listener);
    return () => { this.events.off("change", listener); };
  }
  changed() { this.events.emit("change"); }
  private finish(id: string) {
    clearTimeout(this.pending.get(id));
    if (this.pending.delete(id)) this.changed();
  }
  dispose() {
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    this.changed();
  }

  private async entries() {
    if (!this.query.mcpServerStatus) throw new Error("Claude cannot report connection status");
    const servers = await this.query.mcpServerStatus();
    return servers.map(server => {
      const origin = server.source ?? server.scope;
      const hosted = origin === "claudeai" || server.config?.type === "claudeai-proxy";
      const id = JSON.stringify([origin, server.name]);
      if (server.status === "connected") this.finish(id);
      const row: ProviderConnection = {
        id, name: server.name, status: this.pending.has(id) ? "pending" : server.status,
        source: hosted ? "Claude Apps" : origin ? `MCP · ${origin}` : "MCP",
      };
      if (servers.filter(s => s.name === server.name).length === 1) {
        if (row.status === "failed" && this.query.reconnectMcpServer) row.actions = ["reconnect"];
        if (row.status === "needs-auth" && typeof Reflect.get(this.query, "request") === "function") row.actions = ["signIn"];
      }
      return { row, hosted };
    });
  }
  async read(): Promise<ConnectionGroup[]> {
    const rows = await this.entries();
    // mcpServerStatus is a live snapshot. The SDK gives no completion signal for cloud discovery.
    return [
      { kind: "mcp", discovery: "discovering", rows: rows.filter(s => !s.hosted).map(s => s.row) },
      { kind: "app", discovery: "discovering", rows: rows.filter(s => s.hosted).map(s => s.row) },
    ];
  }
  async act(id: string, action: ConnectionAction, valid: () => boolean) {
    const entry = (await this.entries()).find(s => s.row.id === id);
    if (!valid() || !entry?.row.actions?.includes(action) || this.pending.has(id)) throw new Error("This connection action is unavailable");
    if (action === "reconnect") {
      await this.query.reconnectMcpServer!(entry.row.name);
      this.changed();
      return {};
    }
    // Claude exposes this native control through Query.request, as used by T3.
    const timer = setTimeout(() => this.finish(id), 600_000);
    timer.unref();
    this.pending.set(id, timer);
    try {
      const reply = await Reflect.apply(Reflect.get(this.query, "request"), this.query,
        [{ subtype: "mcp_authenticate", serverName: entry.row.name }]) as {response?: {requiresUserAction?: boolean; authUrl?: string}};
      if (!reply.response) throw new Error("Claude did not return an authentication response");
      if (!reply.response.requiresUserAction) { this.finish(id); return {}; }
      const url = new URL(reply.response.authUrl ?? "");
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid authorization URL");
      this.changed();
      return { authorizationUrl: url.href };
    } catch (error) { this.finish(id); throw error; }
  }
}
