export type ConnectionAction = "signIn" | "reconnect";
export interface ProviderConnection {
  id: string;
  name: string;
  source: string;
  status: "available" | "connected" | "configured" | "failed" | "needs-auth" | "pending" | "disabled" | "unknown";
  actions?: ConnectionAction[];
}
export interface ConnectionGroup {
  kind: "app" | "mcp";
  discovery: "discovering" | "ready" | "incomplete";
  rows: ProviderConnection[];
  error?: string;
}
