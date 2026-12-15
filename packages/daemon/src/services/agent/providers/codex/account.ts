import { fields } from "../quota-http.js";
import { codexResetCredits, codexUsageSnapshot, readCodexUsage } from "./usage.js";
import type { LoginContext, ResetOffer, UsageRead } from "../types.js";
import { homedir } from "node:os";
import type { ProviderAuthAction, ProviderAuthState, ProviderDetails, ProviderModel, ProviderOption, SettingIcon, SettingChoice } from "@unimux/daemon-protocol";
import { codexPages } from "./pages.js";
import type { CodexRpc } from "./rpc.js";
import { codexPermissionChoices, readCodexPermissionRequirements } from "./permissions.js";

const speedIcons = new Map<string, SettingIcon>([
  ["priority", "zap"], ["fast", "zap"], ["flex", "clock"], ["ultrafast", "fast-forward"],
]);

type ModelRow = {
  model: string; displayName: string; description?: string; defaultServiceTier?: string; hidden?: boolean; isDefault?: boolean;
  defaultReasoningEffort?: string; supportedReasoningEfforts?: { reasoningEffort: string }[];
  serviceTiers?: { id: string; name: string; description?: string }[]; additionalSpeedTiers?: string[];
};
export function codexAccount(connect: (cwd: string) => CodexRpc, initialize: (rpc: CodexRpc) => Promise<string>,
  env: NodeJS.ProcessEnv, context?: LoginContext) {
  let login: { rpc: CodexRpc; id?: string; url?: string; timeout: NodeJS.Timeout } | undefined;
  let failure: string | undefined;
  async function read<T>(fn: (rpc: CodexRpc, userAgent: string) => Promise<T>, cwd?: string) {
    const rpc = connect(cwd ?? homedir());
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
    if (account.account || account.requiresOpenaiAuth === false) {
      try { verifyAccount(context, account.account); }
      catch { return {status:"failed", message:"Sign in with the original Codex account."}; }
      return { status: "signed_in" };
    }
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
    const rpc = connect(homedir());
    const current = login = { rpc, timeout: setTimeout(() => void shutdown(), 300_000).unref() };
    try {
      rpc.onClose(() => {
        if (login !== current) return;
        failure = "Codex closed before sign-in finished.";
        void shutdown();
      });
      rpc.onNotification((method, params) => {
        if (login !== current || method !== "account/login/completed") return;
        const id = fields(params).loginId;
        if (login.id && id && id !== login.id) return;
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
  async function details(cwd?: string): Promise<ProviderDetails> {
    return read(async (rpc, userAgent) => {
      // The handshake reports the server version before the OS and client versions.
      const version = /^[^/]+\/(\d+)\.(\d+)\.\d+\b/.exec(userAgent);
      const atLeast = (minor: number) => !!version && (Number(version[1]) > 0 || Number(version[2]) >= minor);
      const modes: SettingChoice[] = [];
      const [requirements, configResponse] = await Promise.all([
        readCodexPermissionRequirements(rpc),
        rpc.request("config/read", { includeLayers: false, ...(cwd && { cwd }) }).catch(() => undefined) as Promise<{ config?: Record<string, unknown> } | undefined>,
      ]);
      const config = configResponse?.config ?? {};
      const permissions = codexPermissionChoices(requirements, atLeast(115), config.default_permissions);
      const collaboration = await rpc.request("collaborationMode/list", {}).catch((error: unknown) => {
        if ((error as { code?: number })?.code === -32601) return { data: [] };
        throw error;
      }) as { data: { mode: string }[] };
      if (collaboration.data.some(m => m.mode === "default")) modes.push({ id: "agent", name: "Agent" });
      if (collaboration.data.some(m => m.mode === "plan")) modes.push({ id: "plan", name: "Plan", icon: "list-checks" });
      const models: ProviderModel[] = [];
      for await (const page of codexPages<ModelRow>(rpc,"model/list",{},100)) {
        for (const model of page.filter(row => !row.hidden)) {
          const tiers = new Map((model.serviceTiers?.length ? model.serviceTiers : (model.additionalSpeedTiers ?? []).map(id => ({ id, name: id === "priority" ? "Fast" : effortName(id) }))).map(tier => [tier.id, tier]));
          tiers.delete("default");
          tiers.delete("normal");
          // Like Paseo, include Flex from 0.156.0 when the runtime accepts it but model/list omits it.
          if (atLeast(156) && !tiers.has("flex")) tiers.set("flex", { id: "flex", name: "Flex" });
          const efforts = model.supportedReasoningEfforts?.map(e => ({ id: e.reasoningEffort, name: effortName(e.reasoningEffort) })) ?? [];
          const speeds: SettingChoice[] = [{ id: "normal", name: "Normal", icon: "gauge" },
            ...Array.from(tiers.values(), (tier): SettingChoice => ({ ...tier, icon: speedIcons.get(tier.id) ?? "gauge" }))];
          const configuredEffort = config.model_reasoning_effort;
          const configuredTier = config.service_tier === "default" ? "normal" : config.service_tier;
          const defaultTier = model.defaultServiceTier === "default" ? "normal" : model.defaultServiceTier;
          const options: ProviderOption[] = [
            ...(efforts.length ? [{ id: "effort", command: "effort", role: "reasoning", name: "Effort", type: "select", choices: efforts,
              defaultValue: efforts.find(e => e.id === configuredEffort)?.id ?? model.defaultReasoningEffort } as const] : []),
            { id: "permissions", command: "permissions", role: "permissions", name: "Permissions", type: "select", choices: permissions, defaultValue: "default" },
            { id: "speed", command: "speed", role: "speed", name: "Speed", type: "select", choices: speeds,
              defaultValue: speeds.find(t => t.id === configuredTier)?.id ?? speeds.find(t => t.id === defaultTier)?.id ?? "normal" },
            ...(modes.length ? [{ id: "agentMode", command: "plan", role: "mode", name: "Plan mode", type: "select", toggleChoice: "plan", choices: modes, defaultValue: modes[0]?.id } as const] : []),
          ];
          models.push({ id: model.model, name: model.displayName, description: model.description, isDefault: model.isDefault, options });
        }
      }
      if (typeof config.model === "string" && config.model.length > 0) {
        if (!models.some(model => model.id === config.model)) models.unshift({ id: config.model, name: config.model,
          description: "Provider-configured model; optional capabilities not advertised", options: [] });
        for (const model of models) model.isDefault = model.id === config.model;
      }
      const configuredPolicy = [config.sandbox_mode, config.approval_policy].filter((v): v is string => typeof v === "string");
      return { models, ...(configuredPolicy.length && { permissionSummary: configuredPolicy.join(" · ") }) };
    }, cwd);
  }
  async function readUsage(): Promise<UsageRead> {
    if (env.OPENAI_BASE_URL || env.CODEX_API_KEY || env.CODEX_ACCESS_TOKEN) return undefined;
    let verified = !context;
    try {
      const report = await read(async (rpc): Promise<UsageRead> => {
        await verifyCodexLogin(rpc, context);
        verified = true;
        const limits = fields(await rpc.request("account/rateLimits/read", {}));
        const windows = codexUsageSnapshot(limits);
        const credits = codexResetCredits(limits.rateLimitResetCredits);
        if (!windows.length && !credits?.length) return undefined;
        if (!credits) return windows;
        const account = credits.length ? await accountIdentity(rpc).catch(() => undefined) : undefined;
        const offers = credits.map(({ creditId, supported, ...terms }): ResetOffer => {
          if (!supported) return {
            ...terms, groupKey: "unknown:" + (creditId ?? "balance"),
            blockedReason: "This Codex reset type isn’t supported",
          };
          const details = { ...terms, groupKey: "codexRateLimits" };
          if (!account) return { ...details, blockedReason: "Couldn’t verify your Codex account" };
          return {
            ...details,
            redeem: idempotencyKey => read(async client => {
              await verifyCodexLogin(client, context);
              if (await accountIdentity(client) !== account) throw new Error("Account changed");
              const { outcome } = fields(await client.request("account/rateLimitResetCredit/consume", { idempotencyKey, creditId }));
              if (outcome === "reset" || outcome === "nothingToReset" || outcome === "noCredit" || outcome === "alreadyRedeemed")
                return outcome;
              throw new Error("Unconfirmed reset");
            }),
          };
        });
        return { windows, offers };
      });
      if (report) return report;
    } catch { /* Older App Servers may lack account usage discovery. */ }
    if (verified) return readCodexUsage(env);
  }
  async function signOut() {
    await read(async rpc => { await rpc.request("account/logout", {}); });
  }
  return { auth, details, shutdown, readUsage, signOut };
}

function effortName(id: string) { return id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1); }

function verifyAccount(context: LoginContext | undefined, value: unknown) {
  if (!context) return;
  const account = fields(value);
  const email = account.type === "chatgpt" && typeof account.email === "string" ? account.email : undefined;
  context.verify(email, typeof account.accountId === "string" ? account.accountId : undefined);
}

export async function verifyCodexLogin(rpc: CodexRpc, context?: LoginContext) {
  if (!context) return;
  const response = fields(await rpc.request("account/read", {}));
  if (!response.account && response.requiresOpenaiAuth !== false) throw new Error("Sign in to this Codex login first.");
  verifyAccount(context, response.account);
}

async function accountIdentity(rpc: CodexRpc) {
  const account = fields(fields(await rpc.request("account/read", {})).account);
  return account.type === "chatgpt" && typeof account.email === "string" && account.email
    ? JSON.stringify([account.email,account.accountId]) : undefined;
}
