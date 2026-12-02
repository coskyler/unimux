import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ProviderAuthAction, ProviderAuthState, ProviderDetails, ProviderStatus } from "@unimux/agent-protocol";
import { useAgentClient, useAgentConnection } from "../agentClient/context";
import { errorText } from "../agentClient/client";
import { ProviderSignInDialog } from "../windows/agent/ProviderSignIn";
import { builtInProviders } from "./icons";
import { useSelectedProviders } from "./preferences";

type Catalog = ProviderStatus & { details?: ProviderDetails; auth?: ProviderAuthState; error?: string };
type Accounts = {
  entries: Catalog[]; selected: string[]; ready: boolean;
  signIn(id: string): void;
  refreshAuth(id: string): Promise<ProviderAuthState>;
  watch(id: string): () => void;
};
export const AccountsContext = createContext<Accounts | null>(null);
export function useAccounts() {
  const value = useContext(AccountsContext);
  if (!value) throw new Error("Missing provider catalog");
  return value;
}

function ProviderMonitor({ id, checkAuth, signedIn, refreshAuth, update }: {
  id: string; checkAuth: boolean; signedIn: boolean; refreshAuth: Accounts["refreshAuth"]; update(id: string, patch: Partial<Catalog>): void;
}) {
  const client = useAgentClient();
  useEffect(() => {
    let current = true;
    let retry = false;
    async function load() {
      retry = false;
      try {
        const details = await client.request("provider.details", { provider: id });
        if (current) update(id, { details, error: undefined });
      } catch {
        retry = true;
        if (current) update(id, { error: "Provider details unavailable" });
      }
    }
    const retryOnFocus = () => { if (retry) void load(); };
    void load();
    window.addEventListener("focus", retryOnFocus);
    return () => { current = false; window.removeEventListener("focus", retryOnFocus); };
  }, [client, id, signedIn, update]);
  useEffect(() => {
    if (!checkAuth) return;
    const check = () => { void refreshAuth(id).catch(() => {}); };
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [id, checkAuth, refreshAuth]);
  return null;
}

export function Providers({ children }: { children: ReactNode }) {
  const client = useAgentClient();
  const ready = useAgentConnection().phase === "ready";
  const [entries, setEntries] = useState<Catalog[]>(() => builtInProviders.map(p => ({ ...p, available: false })));
  const selected = useSelectedProviders(entries.map(entry => entry.id));
  const [dialog, setDialog] = useState<string>();
  const [observed, setObserved] = useState<Record<string, number>>({});
  const focusFallback = useRef<HTMLElement | null>(null);
  const revisions = useRef(new Map<string, number>());
  const watch = useCallback((id: string) => {
    setObserved(old => ({ ...old, [id]: (old[id] ?? 0) + 1 }));
    return () => setObserved(old => ({ ...old, [id]: (old[id] ?? 1) - 1 }));
  }, []);
  const update = useCallback((id: string, patch: Partial<Catalog>) => {
    setEntries(old => old.map(entry => entry.id === id ? { ...entry, ...patch } : entry));
  }, []);
  const act = useCallback(async (id: string, input: ProviderAuthAction) => {
    const revision = (revisions.current.get(id) ?? 0) + 1;
    revisions.current.set(id, revision);
    const state = await client.request("provider.auth", { provider: id, ...input });
    if (revisions.current.get(id) === revision) update(id, { auth: state });
    return state;
  }, [client, update]);
  const refreshAuth = useCallback((id: string) => act(id, { action: "status" }), [act]);

  useEffect(() => client.onAuth((id, state) => {
    revisions.current.set(id, (revisions.current.get(id) ?? 0) + 1);
    update(id, { auth: state });
  }), [client, update]);
  useEffect(() => client.retain(), [client]);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    void client.providers().then(items => {
      if (current) setEntries(old => items.map(item => ({ ...old.find(entry => entry.id === item.id), ...item })));
    }).catch(() => {});
    return () => { current = false; };
  }, [client, ready]);
  const watched = entries.filter(e => e.available && (selected.includes(e.id) || observed[e.id] || dialog === e.id));
  const account = entries.find(e => e.id === dialog);
  useEffect(() => {
    if (dialog && account?.auth?.status === "signed_in") setDialog(undefined);
    if (!dialog || !ready || account?.auth?.status !== "signing_in") return;
    let active = true;
    let timer: number;
    async function poll() {
      try {
        await refreshAuth(dialog!);
      } catch {}
      if (active) timer = window.setTimeout(poll, 1000);
    }
    timer = window.setTimeout(poll, 1000);
    return () => { active = false; clearTimeout(timer); };
  }, [dialog, ready, account?.auth?.status, refreshAuth]);
  function signIn(id: string) {
    focusFallback.current = document.activeElement as HTMLElement | null;
    setDialog(id);
    update(id, { auth: { status: "signing_in" } });
    void act(id, { action: "start" }).then(state => {
      if (state.status === "signing_in" && state.browserUrl && state.openBrowser) {
        void client.openSignInPage(state.browserUrl).catch(() => {});
      }
    }, failure => update(id, { auth: { status: "failed", message: errorText(failure) } }));
  }
  return <AccountsContext value={{ entries, selected, signIn, watch, refreshAuth, ready }}>
    {ready && watched.map(e => <ProviderMonitor key={e.id} id={e.id} signedIn={e.auth?.status === "signed_in"} checkAuth={!!e.canSignIn && dialog !== e.id}
      refreshAuth={refreshAuth} update={update} />)}
    {children}
    {dialog && account && <ProviderSignInDialog key={dialog} name={account.name} state={account.auth} online={ready}
      focusFallback={focusFallback} onStart={() => signIn(dialog)} onOpenPage={url => client.openSignInPage(url)}
      onCode={async code => { await act(dialog, { action: "code", code }); }}
      onDismiss={() => {
        if (account.auth?.status === "signing_in") void act(dialog, { action: "cancel" }).catch(() => {});
        setDialog(undefined);
      }} />}
  </AccountsContext>;
}
