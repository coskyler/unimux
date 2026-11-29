import { rpcError, type ProviderAuthAction, type ProviderStatus } from "@unimux/agent-protocol";
import { errorMessage, RpcError } from "../errors.js";
import type { Provider } from "./types.js";

export class ProviderRegistry {
  private readonly providers = new Map<string, Provider>();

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

  list(): Promise<ProviderStatus[]> {
    return Promise.all([...this.providers.values()].map(async (provider) => {
      try {
        return { id: provider.id, name: provider.name, canSignIn: !!provider.auth, ...await provider.probe() };
      } catch (error) {
        return { id: provider.id, name: provider.name, available: false, detail: errorMessage(error) };
      }
    }));
  }

  auth(id: string, input: ProviderAuthAction) {
    const provider = this.get(id);
    if (!provider.auth) throw new RpcError(rpcError.unavailable, "Sign-in is unavailable for this provider");
    return provider.auth(input);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.providers.values()].map((provider) => provider.shutdown?.()));
  }
}
