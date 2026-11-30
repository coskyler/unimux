import { homedir } from "node:os";
import type { ProviderAuthAction, ProviderAuthState, ProviderDetails, ProviderModel } from "@unimux/agent-protocol";
import { CodexRpc } from "./rpc.js";

type ModelRow = {
  model: string; displayName: string; hidden?: boolean; isDefault?: boolean;
  defaultReasoningEffort?: string; supportedReasoningEfforts?: { reasoningEffort: string }[];
  serviceTiers?: { id: string; name: string }[];
};
export function codexAccount(command: string, args: readonly string[], initialize: (rpc: CodexRpc) => Promise<string>) {
  let login: { rpc: CodexRpc; id?: string; url?: string; timeout: NodeJS.Timeout } | undefined;
  let failure: string | undefined;
  const connect = () => new CodexRpc(command, homedir(), args);
  async function read<T>(fn: (rpc: CodexRpc, userAgent: string) => Promise<T>) {
    const rpc = connect();
    try {
      return await fn(rpc, await initialize(rpc));
    } finally {
      await rpc.close();
    }
  }
  async function shutdown() {
    const current = login;
    login = undefined;
    if (current) {
      clearTimeout(current.timeout);
      await current.rpc.close();
    }
  }
  async function status(): Promise<ProviderAuthState> {
    if (login) return { status: "signing_in", browserUrl: login.url };
    const account = await read(async rpc => await rpc.request("account/read", {}) as { account: unknown; requiresOpenaiAuth: boolean });
    if (account.account || account.requiresOpenaiAuth === false) return { status: "signed_in" };
    return failure ? { status: "failed", message: failure } : { status: "signed_out" };
  }
  async function auth(input: ProviderAuthAction): Promise<ProviderAuthState> {
    if (input.action === "code") throw new Error("Codex sign-in completes in the browser.");
    if (input.action === "cancel") {
      if (login?.id) await login.rpc.request("account/login/cancel", { loginId: login.id }).catch(() => {});
      await shutdown();
      failure = undefined;
      return status();
    }
    if (input.action === "status" || login) return status();
    failure = undefined;
    const rpc = connect();
    const current = login = { rpc, timeout: setTimeout(() => void shutdown(), 300_000).unref() };
    try {
      rpc.onClose(() => {
        if (login !== current) return;
        failure = "Codex closed before sign-in finished.";
        void shutdown();
      });
      rpc.onNotification((method, params) => {
        if (login !== current || method !== "account/login/completed") return;
        if (!(params as { success?: boolean })?.success) failure = "Codex sign-in did not finish.";
        void shutdown();
      });
      await initialize(rpc);
      const result = await rpc.request("account/login/start", { type: "chatgpt" }) as { loginId: string; authUrl: string };
      if (login !== current) return status();
      login.id = result.loginId;
      login.url = result.authUrl;
      return { status: "signing_in", browserUrl: login.url, openBrowser: true };
    } catch {
      if (current === login) await shutdown();
      return { status: "failed", message: "Could not start Codex sign-in." };
    }
  }
  async function details(): Promise<ProviderDetails> {
    return read(async (rpc, userAgent) => {
      // The handshake reports the server version before the OS and client versions.
      const version = /^[^/]+\/(\d+)\.(\d+)\.\d+\b/.exec(userAgent);
      const atLeast = (minor: number) => !!version && (Number(version[1]) > 0 || Number(version[2]) >= minor);
      const permissions = [{ id: "default", name: "Default permissions" },
        { id: "askUntrusted", name: "Ask for untrusted commands" }];
      if (atLeast(115)) permissions.push({ id: "autoReview", name: "Auto-review" });
      const modes: ProviderDetails["modes"] = [];
      const collaboration = await rpc.request("collaborationMode/list", {}).catch((error: unknown) => {
        if ((error as { code?: number })?.code === -32601) return { data: [] };
        throw error;
      }) as { data: { mode: string }[] };
      if (collaboration.data.some(m => m.mode === "default")) modes.push({ id: "agent", name: "Agent" });
      if (collaboration.data.some(m => m.mode === "plan")) modes.push({ id: "plan", name: "Plan" });
      const models: ProviderModel[] = [];
      let cursor: string | null = null;
      do {
        const page = await rpc.request("model/list", { cursor, limit: 100 }) as { data: ModelRow[]; nextCursor: string | null };
        for (const model of page.data.filter(row => !row.hidden)) {
          const tiers = new Map((model.serviceTiers ?? []).map(tier => [tier.id, tier]));
          tiers.delete("default");
          tiers.delete("normal");
          // Like Paseo, include Flex from 0.156.0 when the runtime accepts it but model/list omits it.
          if (atLeast(156) && !tiers.has("flex")) tiers.set("flex", { id: "flex", name: "Flex" });
          models.push({ id: model.model, name: model.displayName, isDefault: model.isDefault, permissions,
            efforts: model.supportedReasoningEfforts?.map(e => e.reasoningEffort) ?? [],
            defaultEffort: model.defaultReasoningEffort, speeds: [{ id: "normal", name: "Normal" }, ...tiers.values()] });
        }
        cursor = page.nextCursor;
      } while (cursor && models.length < 500);
      return { models, modes };
    });
  }
  return { auth, details, shutdown };
}
