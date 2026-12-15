import { rpcError, type MethodParameters, type LoginStatus, type ProviderAuthAction, type ProviderAuthState, type ProviderDetails, type ProviderStatus } from "@unimux/daemon-protocol";
import { errorMessage, RpcError } from "../../../errors.js";
import type { LoginStore, LoginRecord } from "./logins.js";
import type { Provider, ProviderDefinition } from "./types.js";
import { ProviderUsage } from "./usage.js";
import { advertisedCommandActions } from "./commands.js";

export class ProviderRegistry {
  private readonly definitions = new Map<string, Provider | ProviderDefinition>();
  private readonly logins = new Map<string, LoginRecord>();
  private readonly adapters = new Map<string, Provider>();
  private readonly quotas = new Map<string, ProviderUsage>();
  private readonly changes = new Set<() => void>();
  private readonly changing = new Set<string>();

  constructor(providers: readonly (Provider | ProviderDefinition)[], private readonly store?: LoginStore) {
    const records = store?.load() ?? [];
    for (const provider of providers) {
      const id = provider.id;
      if (this.definitions.has(id)) throw new Error(`Duplicate provider: ${id}`);
      this.definitions.set(id, provider);
      this.bind(records.find(r => r.id === id) ?? { id, providerId: id, enabled: true });
      for (const record of records) if (record.providerId === id && record.id !== id) this.bind(record);
    }
  }

  private get storage() {
    if (!this.store) throw new Error("Login storage is unavailable");
    return this.store;
  }

  private bind(record: LoginRecord) {
    const definition = this.definitions.get(record.providerId)!;
    if (!record.retired) {
      const adapter = "createLogin" in definition
        ? definition.createLogin(this.storage.context(record, () => this.changed()))
        : definition;
      this.adapters.set(record.id, adapter);
    }
    this.logins.set(record.id, record);
  }

  onChange(listener: () => void) {
    this.changes.add(listener);
    return () => { this.changes.delete(listener); };
  }

  private changed() {
    for (const listener of this.changes) listener();
  }

  setProvider({ providerId, enabled }: MethodParameters<"providers.update">) {
    if (!this.definitions.has(providerId)) throw new RpcError(rpcError.notFound, "Unknown provider");
    this.storage.setEnabled(providerId, enabled);
    this.changed();
  }

  add(input: MethodParameters<"logins.create">) {
    const definition = this.definitions.get(input.providerId);
    if (!definition || !("createLogin" in definition)) throw new RpcError(rpcError.unavailable, "This provider cannot add logins");
    const record = this.storage.create(input);
    this.bind(record);
    try { this.storage.save(record); }
    catch (e) { this.logins.delete(record.id); this.adapters.delete(record.id); throw e; }
    this.changed();
    return record.id;
  }

  update({ loginId, name, icon, enabled }: MethodParameters<"logins.update">) {
    this.get(loginId);
    const record = this.logins.get(loginId)!;
    const next = { ...record, enabled: enabled ?? record.enabled,
      customName: name === undefined ? record.customName : name ?? undefined,
      icon: icon === undefined ? record.icon : icon ?? undefined };
    this.storage.save(next);
    Object.assign(record, next);
    this.changed();
  }

  async changeLogin(id: string, action: "remove" | "signOut" | "start", close: () => Promise<void>) {
    const adapter = this.get(id);
    const record = this.logins.get(id)!;
    if (action === "remove" && record.providerId === id) throw new RpcError(rpcError.conflict, "Default logins cannot be removed");
    if (this.quotas.get(id)?.busy) throw new RpcError(rpcError.conflict, "A usage reset is in progress");
    this.changing.add(id);
    try {
      await close();
      if (action !== "start") await adapter.shutdown?.();
      if (action === "remove") {
        const next = {...record, retired:true, enabled:false};
        this.storage.save(next);
        Object.assign(record, next);
        this.adapters.delete(id);
        this.quotas.get(id)?.dispose();
        this.quotas.delete(id);
      } else if (action === "signOut") {
        if (!adapter.signOut) throw new RpcError(rpcError.unavailable, "Sign out is unavailable");
        await adapter.signOut();
      }
    } finally {
      this.changing.delete(id);
      this.authReads.delete(id);
      this.authStates.delete(id);
      this.invalidate(id);
      this.changed();
    }
    if (action === "start") return this.auth(id, {action});
    if (action === "signOut") await this.auth(id, {action:"status"});
  }

  private invalidate(id: string) {
    for (const key of this.detailsCache.keys()) if (JSON.parse(key)[0] === id) this.detailsCache.delete(key);
    this.quotas.get(id)?.invalidate();
  }

  get(id: string): Provider {
    if (this.changing.has(id)) throw new RpcError(rpcError.conflict, "Login is changing");
    const adapter = this.adapters.get(id);
    if (!adapter) throw new RpcError(rpcError.notFound, "Login is no longer available");
    return adapter;
  }

  requireEnabled(id: string) {
    this.get(id);
    const record = this.logins.get(id)!;
    if (!record.enabled || this.store?.enabled(record.providerId) === false) throw new RpcError(rpcError.unavailable, "Login is disabled");
  }

  usage(id: string) {
    const provider = this.get(id);
    let usage = this.quotas.get(id);
    if (!usage) {
      usage = new ProviderUsage(provider.readUsage?.bind(provider));
      this.quotas.set(id, usage);
    }
    return usage;
  }

  list(): Promise<ProviderStatus[]> {
    return Promise.all([...this.definitions.keys()].map(async (id) => {
      const provider = this.adapters.get(id)!;
      const base = { id: provider.id, name: provider.name, canSignIn: !!provider.auth, commandActions: advertisedCommandActions(provider) };
      try {
        return { ...await provider.probe(), ...base };
      } catch (error) {
        return { ...base, available: false, detail: errorMessage(error) };
      }
    }));
  }

  async listLogins(): Promise<LoginStatus[]> {
    const providers = await this.list();
    return providers.flatMap(provider => {
      const providerEnabled = this.store?.enabled(provider.id) ?? true;
      return [...this.logins.values()].filter(record => record.providerId === provider.id).map(record => ({
        ...provider, id: record.id, providerId: provider.id, providerName: provider.name,
        name: record.customName ?? provider.name, customName: record.customName, icon: record.icon,
        account: record.account, providerEnabled, enabled: record.enabled, retired: record.retired,
        available: !record.retired && provider.available, canSignIn: !record.retired && provider.canSignIn,
        kind: record.id === provider.id ? "default" as const : "managed" as const,
      }));
    });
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
          if (previous) this.invalidate(id);
          for (const listener of this.listeners) listener(id, state);
        }
      }
      return result;
    } finally {
      if (this.authReads.get(id) === read) this.authReads.delete(id);
    }
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.adapters.values()].map((provider) => provider.shutdown?.()));
  }
}

// Opening the browser is a one-shot action for the client that started sign-in.
function passiveAuth(state: ProviderAuthState): ProviderAuthState {
  if (state.status !== "signing_in") return state;
  const { openBrowser: _, ...status } = state;
  return status;
}
