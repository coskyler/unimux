import { fields } from "../quota-http.js";
import { codexResetCredits, codexUsageSnapshot, readCodexUsage } from "./usage.js";
import type { LoginContext, ResetOffer, UsageRead } from "../types.js";
import { homedir } from "node:os";
import type { ProviderAuthAction, ProviderAuthState } from "@unimux/daemon-protocol";
import type { CodexRpc } from "./rpc.js";
import { codexCatalog } from "./catalog.js";

export function codexAccount(connect: (cwd: string) => CodexRpc, initialize: (rpc: CodexRpc) => Promise<void>,
  env: NodeJS.ProcessEnv, context?: LoginContext) {
  let login: { rpc: CodexRpc; id?: string; url?: string; timeout: NodeJS.Timeout } | undefined;
  let failure: string | undefined;
  async function read<T>(fn: (rpc: CodexRpc) => Promise<T>, cwd?: string) {
    const rpc = connect(cwd ?? homedir());
    try {
      await initialize(rpc);
      return await fn(rpc);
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
  function finishLogin() {
    void shutdown().catch(error => console.error("Codex sign-in cleanup failed:", error));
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
    const current = login = { rpc, timeout: setTimeout(finishLogin, 300_000).unref() };
    try {
      rpc.onClose(() => {
        if (login !== current) return;
        failure = "Codex closed before sign-in finished.";
        finishLogin();
      });
      rpc.onNotification((method, params) => {
        if (login !== current || method !== "account/login/completed") return;
        const id = fields(params).loginId;
        if (login.id && id && id !== login.id) return;
        if (!(params as { success?: boolean })?.success) failure = "Codex sign-in did not finish.";
        finishLogin();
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
  function details(cwd?: string) {
    return read(rpc => codexCatalog(rpc, cwd), cwd);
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
