import type { LoginContext } from "../types.js";
import { execFile, type ExecFileOptions } from "node:child_process";
import { promisify } from "node:util";
import { rpcError, type ProviderAuthAction, type ProviderAuthState } from "@unimux/daemon-protocol";
import { RpcError } from "../../../../errors.js";

const exec = promisify(execFile);
const STATUS_TIMEOUT = 5000;
const LOGIN_TIMEOUT = 5 * 60_000;
const AUTH_HOSTS = new Set(["claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com"]);
type SigningIn = Extract<ProviderAuthState, { status: "signing_in" }>;
type Login = {
  controller: AbortController;
  process: ReturnType<typeof exec>;
  state: SigningIn;
  done: Promise<ProviderAuthState>;
};

export function claudeAuth(
  executable: () => string,
  run: (file: string, args: string[], options: ExecFileOptions & { encoding?: "utf8" }) => Login["process"] = exec,
  env = process.env,
  context?: LoginContext,
) {
  let login: Login | undefined;
  let checking: Promise<ProviderAuthState> | undefined;
  let failed: ProviderAuthState | undefined;

  async function readStatus(runtime?: {email?:string}): Promise<ProviderAuthState> {
    try {
      const { stdout } = await run(executable(), ["auth", "status", "--json"], {
        env, timeout: STATUS_TIMEOUT, windowsHide: true,
      });
      return parseStatus(stdout.toString(), context, runtime);
    } catch (error) {
      // Claude exits with code 1 when signed out, while still returning JSON.
      if (error && typeof error === "object" && "code" in error && error.code === 1 &&
          "stdout" in error && typeof error.stdout === "string") return parseStatus(error.stdout, context, runtime);
      return { status: "unknown" };
    }
  }

  function status() {
    return checking ??= readStatus().finally(() => { checking = undefined; });
  }

  function pending() {
    return login?.state;
  }

  async function complete(process: Login["process"], controller: AbortController): Promise<ProviderAuthState> {
    try {
      await process;
      const current = await readStatus();
      if (current.status === "signed_in") return current;
    } catch {
      // Native errors can contain authorization data. Present a fixed recovery message.
    }
    if (controller.signal.aborted) return { status: "signed_out" };
    return { status: "failed", message: "Claude sign-in did not finish. Try again from this login." };
  }

  async function auth(input: ProviderAuthAction): Promise<ProviderAuthState> {
    const { action } = input;
    if (action === "code") {
      const stdin = login?.process.child.stdin;
      if (!login?.state.acceptsCode || !stdin?.writable) {
        throw new RpcError(rpcError.conflict, "Claude is not accepting a verification code.");
      }
      await new Promise<void>((resolve, reject) => stdin.write(input.code + "\n", (error) => {
        if (error) reject(new RpcError(rpcError.unavailable, "Could not send the verification code to Claude."));
        else resolve();
      }));
      return pending() ?? failed ?? await status();
    }
    if (action === "cancel") {
      login?.controller.abort();
      await login?.done;
      failed = undefined;
      return status();
    }
    if (login) return login.state;
    if (action === "status") {
      const current = await status();
      return pending() ?? (current.status === "signed_in" ? current : failed ?? current);
    }
    failed = undefined;
    const controller = new AbortController();
    let process: Login["process"];
    try {
      process = run(executable(), ["auth", "login"], {
        env, signal: controller.signal, timeout: LOGIN_TIMEOUT, windowsHide: true, maxBuffer: 64 * 1024,
      });
    } catch {
      return { status: "failed", message: "Claude Code could not start. Check the configured executable." };
    }
    const done = complete(process, controller).then((result) => {
      failed = result.status === "failed" ? result : undefined;
      login = undefined;
      return result;
    });
    const active: Login = { controller, process, done, state: { status: "signing_in" } };
    login = active;
    process.child.stdin?.on("error", () => {});
    let output = "";
    process.child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-8192);
      const browserUrl = active.state.browserUrl ?? signInUrl(output);
      const acceptsCode = active.state.acceptsCode || output.includes("Paste code here if prompted");
      active.state = { status: "signing_in", browserUrl, ...(acceptsCode ? { acceptsCode: true } : {}) };
    });
    return active.state;
  }

  return {
    auth,
    async signOut() {
      try { await run(executable(), ["auth","logout"], { env, timeout: STATUS_TIMEOUT, windowsHide: true }); }
      catch { throw new RpcError(rpcError.unavailable, "Claude sign-out failed."); }
    },
    async verify(runtime?: {email?:string}) {
      const state = runtime ? await readStatus(runtime) : await status();
      if (state.status !== "signed_in") throw new Error(state.status === "failed" ? state.message : "Sign in to this Claude login first.");
    },
    async shutdown() {
      login?.controller.abort();
      await login?.done;
    },
  };
}

function signInUrl(text: string): string | undefined {
  for (const candidate of text.matchAll(/https:\/\/[^\s\x00-\x1f<>]{1,4096}(?=[\s\x00-\x1f])/g)) {
    try {
      const url = new URL(candidate[0]);
      if (AUTH_HOSTS.has(url.host) && !url.username && !url.password &&
          /^\/(?:cai\/)?oauth\/authorize$/.test(url.pathname)) return url.href;
    } catch {}
  }
}

function parseStatus(stdout: string, context?: LoginContext, runtime?: {email?:string}): ProviderAuthState {
  try {
    const result = JSON.parse(stdout) as { loggedIn?: unknown; authMethod?: unknown; email?: unknown; orgId?: unknown };
    if (result.loggedIn === true) {
      try {
        const email = typeof result.email === "string" ? result.email : undefined;
        if (runtime && runtime.email !== email) throw new Error("Claude runtime account changed");
        context?.verify(email, typeof result.orgId === "string" ? result.orgId : undefined);
      } catch { return {status:"failed", message:"Sign in with the original Claude account and organization."}; }
      return { status: "signed_in" };
    }
    if (result.loggedIn === false && result.authMethod === "none") return { status: "signed_out" };
  } catch {}
  return { status: "unknown" };
}
