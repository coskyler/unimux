import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ProviderAuthAction, ProviderAuthState, LoginStatus } from "@unimux/daemon-protocol";
import { useAgentClient, useAgentConnection } from "../agentClient/context";
import { errorText } from "../agentClient/client";
import { ProviderSignInDialog } from "./ProviderSignInDialog";

type LoginAuth = { auth?: ProviderAuthState; authError?: string };
export type Catalog = LoginStatus & LoginAuth & { title: string };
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

function loginCatalog(logins: LoginStatus[], auth: Record<string, LoginAuth>): Catalog[] {
  const groups = new Map<string, LoginStatus[]>();
  for (const login of logins) {
    if (login.retired) continue;
    const group = groups.get(login.name);
    if (group) group.push(login);
    else groups.set(login.name, [login]);
  }
  return logins.map(login => {
    const group = groups.get(login.name) ?? [];
    const duplicate = !login.retired && group.length > 1;
    const uniqueEmail = login.account && !group.some(other => other !== login && other.account === login.account);
    const hint = login.kind === "managed" ? login.id.slice(0, 8) :
      group.some(other => other.providerId !== login.providerId) ? login.providerName : "Default";
    // The usage panel already shows the email on its own line.
    const title = duplicate && !uniqueEmail ? login.name + " · " + hint : login.name;
    const name = duplicate && uniqueEmail ? login.name + " · " + login.account : title;
    return { ...login, name, title, ...auth[login.id] };
  });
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

export function Providers({ children, watchEnabledLogins = true }: { children: ReactNode; watchEnabledLogins?: boolean }) {
  const client = useAgentClient();
  const ready = useAgentConnection().phase === "ready";
  useEffect(() => client.retain(), [client]);
  const { entries: logins, error: listError } = useSyncExternalStore(client.followLogins, client.getLogins);
  const selected = client.enabledLogins ?? [];
  const listSettled = !!logins || !!listError;
  const [auth, setAuth] = useState<Record<string, LoginAuth>>({});
  const entries = loginCatalog(logins ?? [], auth);
  const update = useCallback((id: string, state: ProviderAuthState) => {
    setAuth(previous => ({ ...previous, [id]: { auth: state } }));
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
    try {
      const state = await client.request("login.auth", { loginId: id, ...input });
      if (revisions.current.get(id) === revision) update(id, state);
      return state;
    } catch (error) {
      // A failed status read says nothing about whether the login is signed in.
      if (input.action === "status" && revisions.current.get(id) === revision) {
        setAuth(previous => ({ ...previous, [id]: { ...previous[id], authError: errorText(error) } }));
      }
      throw error;
    }
  }, [client, update]);
  const refreshAuth = useCallback((id: string) => act(id, { action: "status" }), [act]);

  useEffect(() => client.onAuth((id, state) => {
    revisions.current.set(id, (revisions.current.get(id) ?? 0) + 1);
    update(id, state);
  }), [client, update]);
  const watched = entries.filter(e => e.available && ((watchEnabledLogins && selected.includes(e.id)) || observed[e.id] || dialog === e.id));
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
