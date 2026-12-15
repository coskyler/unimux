import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ProviderAuthAction, ProviderAuthState, LoginStatus } from "@unimux/daemon-protocol";
import { useAgentClient, useAgentConnection } from "../agentClient/context";
import { errorText } from "../agentClient/client";
import { ProviderSignInDialog } from "./ProviderSignInDialog";

export type Catalog = LoginStatus & { auth?: ProviderAuthState };
type Accounts = {
  entries: Catalog[]; selected: string[]; ready: boolean; listError?: string; listSettled: boolean;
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

function ProviderMonitor({ id, refreshAuth }: { id: string; refreshAuth: Accounts["refreshAuth"] }) {
  useEffect(() => {
    const check = () => { void refreshAuth(id).catch(() => {}); };
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [id, refreshAuth]);
  return null;
}

export function Providers({ children }: { children: ReactNode }) {
  const client = useAgentClient();
  const ready = useAgentConnection().phase === "ready";
  useEffect(() => client.retain(), [client]);
  const { entries: logins, error: listError } = useSyncExternalStore(client.followLogins, client.getLogins);
  const selected = client.enabledLogins ?? [];
  const listSettled = !!logins || !!listError;
  const [auth, setAuth] = useState<Record<string, ProviderAuthState>>({});
  const names = new Map<string, number>();
  for (const login of logins ?? []) if (!login.retired) names.set(login.name, (names.get(login.name) ?? 0) + 1);
  const entries = (logins ?? []).map(login => {
    const hint = login.account ?? (login.kind === "default" ? "Default" : login.id.slice(0, 8));
    const duplicate = (names.get(login.name) ?? 0) > 1;
    return { ...login, name: duplicate ? login.name + " · " + hint : login.name, auth: auth[login.id] };
  });
  const update = useCallback((id: string, state: ProviderAuthState) => {
    setAuth(previous => ({ ...previous, [id]: state }));
  }, []);
  const [dialog, setDialog] = useState<string>();
  const [observed, setObserved] = useState<Record<string, number>>({});
  const focusFallback = useRef<HTMLElement | null>(null);
  const revisions = useRef(new Map<string, number>());
  const watch = useCallback((id: string) => {
    setObserved(old => ({ ...old, [id]: (old[id] ?? 0) + 1 }));
    return () => setObserved(old => ({ ...old, [id]: (old[id] ?? 1) - 1 }));
  }, []);
  const act = useCallback(async (id: string, input: ProviderAuthAction) => {
    const revision = (revisions.current.get(id) ?? 0) + 1;
    revisions.current.set(id, revision);
    const state = await client.request("login.auth", { loginId: id, ...input });
    if (revisions.current.get(id) === revision) update(id, state);
    return state;
  }, [client, update]);
  const refreshAuth = useCallback((id: string) => act(id, { action: "status" }), [act]);

  useEffect(() => client.onAuth((id, state) => {
    revisions.current.set(id, (revisions.current.get(id) ?? 0) + 1);
    update(id, state);
  }), [client, update]);
  const watched = entries.filter(e => e.available && (selected.includes(e.id) || observed[e.id] || dialog === e.id));
  const account = entries.find(e => e.id === dialog);
  useEffect(() => {
    if (dialog && (account?.retired || account?.auth?.status === "signed_in")) setDialog(undefined);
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
  }, [dialog, ready, account?.auth?.status, account?.retired, refreshAuth]);
  function signIn(id: string) {
    focusFallback.current = document.activeElement as HTMLElement | null;
    setDialog(id);
    update(id, { status: "signing_in" });
    void act(id, { action: "start" }).then(state => {
      if (state.status === "signing_in" && state.browserUrl && state.openBrowser) {
        void client.openSignInPage(state.browserUrl).catch(() => {});
      }
    }, failure => update(id, { status: "failed", message: errorText(failure) }));
  }
  return <AccountsContext value={{ entries, selected, signIn, watch, refreshAuth, ready, listSettled, listError }}>
    {ready && watched.filter(e => e.canSignIn && dialog !== e.id).map(e => <ProviderMonitor key={e.id} id={e.id} refreshAuth={refreshAuth} />)}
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
