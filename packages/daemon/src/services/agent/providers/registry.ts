import { rpcError, type ProviderAuthAction, type ProviderAuthState, type ProviderDetails, type ProviderStatus } from "@unimux/daemon-protocol";
import { errorMessage, RpcError } from "../../../errors.js";
import type { Provider } from "./types.js";
import { ProviderUsage } from "./usage.js";
import { advertisedCommandActions } from "./commands.js";

export class ProviderRegistry {
  private readonly providers = new Map<string, Provider>();

  private readonly quotas = new Map<string, ProviderUsage>();

  constructor(providers: readonly Provider[]) {
    for (const provider of providers) {
      if (this.providers.has(provider.id)) throw new Error(`Duplicate provider: ${provider.id}`);
      this.providers.set(provider.id, provider);
    }
  }

  get(id: string): Provider {
    const provider = this.providers.get(id);
    if (!provider) throw new RpcError(rpcError.notFound, `Unknown provider: ${id}`);
    return provider;
  }

  usage(id: string) {
    let usage = this.quotas.get(id);
    if (!usage) {
      const provider = this.get(id);
      usage = new ProviderUsage(provider.readUsage?.bind(provider));
      this.quotas.set(id, usage);
    }
    return usage;
  }

  list(): Promise<ProviderStatus[]> {
    return Promise.all([...this.providers.values()].map(async (provider) => {
      const base = { id: provider.id, name: provider.name, canSignIn: !!provider.auth, commandActions: advertisedCommandActions(provider) };
      try {
        return { ...await provider.probe(), ...base };
      } catch (error) {
        return { ...base, available: false, detail: errorMessage(error) };
      }
    }));
  }

  private readonly detailsCache = new Map<string, { expires: number; result: Promise<ProviderDetails> }>();

  details(id: string, cwd?: string) {
    const provider = this.get(id);
    const key = JSON.stringify([id, cwd]);
    const cached = this.detailsCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    const result = (provider.details?.(cwd) ?? Promise.resolve({ models: [] })).then(details => ({ ...details, ...(provider.capabilities && { capabilities: provider.capabilities }) }));
    const entry = { expires: Date.now() + 45_000, result };
    if (this.detailsCache.size >= 128) this.detailsCache.delete(this.detailsCache.keys().next().value!);
    this.detailsCache.set(key, entry);
    void result.catch(() => { if (this.detailsCache.get(key) === entry) this.detailsCache.delete(key); });
    return result;
  }

  private readonly authReads = new Map<string, Promise<ProviderAuthState>>();
  private readonly authStates = new Map<string, { state: ProviderAuthState; at: number }>();
  private readonly listeners = new Set<(id: string, state: ProviderAuthState) => void>();

  onAuth(listener: (id: string, state: ProviderAuthState) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  expireAuth(id: string) {
    this.authReads.delete(id);
    const entry = this.authStates.get(id);
    if (entry) entry.at = 0;
  }

  async auth(id: string, input: ProviderAuthAction) {
    const provider = this.get(id);
    if (!provider.auth) throw new RpcError(rpcError.unavailable, "Sign-in is unavailable for this provider");
    if (input.action === "status") {
      const reading = this.authReads.get(id);
      if (reading) return passiveAuth(await reading);
      const cached = this.authStates.get(id);
      if (cached && Date.now() - cached.at < 30_000 &&
          (cached.state.status === "signed_in" || cached.state.status === "signed_out")) return cached.state;
    } else this.expireAuth(id);

    const read = provider.auth(input);
    this.authReads.set(id, read);
    try {
      const result = await read;
      if (this.authReads.get(id) === read) {
        const state = passiveAuth(result);
        const previous = this.authStates.get(id)?.state.status;
        this.authStates.set(id, { state, at: Date.now() });
        if (previous !== state.status) {
          if (previous) {
            for (const key of this.detailsCache.keys()) if (JSON.parse(key)[0] === id) this.detailsCache.delete(key);
            this.usage(id).invalidate();
          }
          for (const listener of this.listeners) listener(id, state);
        }
      }
      return result;
    } finally {
      if (this.authReads.get(id) === read) this.authReads.delete(id);
    }
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.providers.values()].map((provider) => provider.shutdown?.()));
  }
}

// Opening the browser is a one-shot action for the client that started sign-in.
function passiveAuth(state: ProviderAuthState): ProviderAuthState {
  if (state.status !== "signing_in") return state;
  const { openBrowser: _, ...status } = state;
  return status;
}
