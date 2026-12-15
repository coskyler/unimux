import { useEffect, useRef, useState, type RefObject } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { errorText } from "../agentClient/client";
import { useAgentClient } from "../agentClient/context";
import { Button, IconButton } from "../design/Button";
import { Dialog } from "../design/Dialog";
import { Input } from "../design/Input";
import { SettingsGroup, SettingsRow } from "../settings/Layout";
import { LoginIcon, loginIcons, ProviderIcon } from "./icons";
import { useAccounts, type Catalog } from "./Providers";

function useMutation() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run(operation: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try { await operation(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return { busy, run, alert: error && <p role="alert">{error}</p> };
}

export function ProviderChecklist() {
  const { entries, ready, listError } = useAccounts();
  const client = useAgentClient();
  const [open, setOpen] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const mutation = useMutation();
  const providers = entries.filter(entry => entry.kind === "default");
  const current = providers.find(p => p.id === open);
  const logins = (id: string) => entries.filter(p => p.providerId === id && !p.retired);
  return <>
    <SettingsGroup>
      {providers.map(({ id, providerName, providerEnabled }) =>
        <SettingsRow key={id} label={<span className="settings-provider">
          <LoginIcon providerId={id} size={18} />{providerName}</span>}>
          <Button size="compact" variant="ghost" aria-label={`Manage ${providerName} logins`}
            onClick={event => { trigger.current = event.currentTarget; setOpen(id); }}>Logins ({logins(id).length})</Button>
          <input type="checkbox" aria-label={providerName} checked={providerEnabled} disabled={!ready || mutation.busy}
            onChange={() => mutation.run(() => client.request("providers.update", {providerId:id, enabled:!providerEnabled}))} />
        </SettingsRow>)}
    </SettingsGroup>
    {!ready ? <p>Connect to the daemon to manage logins.</p> : listError && <p role="alert">{listError}</p>}
    {mutation.alert}
    {current && <Logins trigger={trigger} provider={current} logins={logins(current.id)} close={() => setOpen(undefined)} />}
  </>;
}

function LoginRow({ login, edit, remove, signOut, toggle, disabled }: {
  login: Catalog; edit(): void; remove(): void; signOut(): void; toggle(): void; disabled: boolean;
}) {
  const { watch, signIn } = useAccounts();
  useEffect(() => watch(login.id), [watch, login.id]);
  const signedIn = login.auth?.status === "signed_in";
  const status = !login.available ? "Unavailable" : login.auth?.status === "failed" ? login.auth.message :
    signedIn ? login.account ?? "Signed in" : login.auth?.status === "signed_out" ? "Signed out" : login.account;
  return <SettingsRow label={<span className="settings-provider"><ProviderIcon loginId={login.id}/>{login.name}</span>}
    description={[login.kind === "default" ? "Default" : "Managed", status].filter(Boolean).join(" · ")}>
    {login.canSignIn && login.available &&
      <Button size="compact" disabled={disabled || !login.auth} onClick={signedIn ? signOut : () => signIn(login.id)}>
        {signedIn ? "Sign out" : "Sign in"}
      </Button>}
    <IconButton aria-label={`Edit ${login.name}`} onClick={edit}><Pencil size={14}/></IconButton>
    {login.kind === "managed" && <IconButton aria-label={`Remove ${login.name}`} onClick={remove}><Trash2 size={14}/></IconButton>}
    <input type="checkbox" aria-label={`Enable ${login.name}`} checked={login.enabled} disabled={disabled} onChange={toggle}/>
  </SettingsRow>;
}

type Action = { type: "add" } | { type: "edit" | "remove" | "signOut"; id: string };

function Logins({provider, logins, close, trigger}: {provider:Catalog; logins:Catalog[]; close():void; trigger:RefObject<HTMLButtonElement | null>}) {
  const {ready} = useAccounts();
  const client = useAgentClient();
  const mutation = useMutation();
  const [action, setAction] = useState<Action>();
  const current = action && "id" in action ? logins.find(p => p.id === action.id) : undefined;
  const dismiss = () => setAction(undefined);
  return <>
    <Dialog title={provider.providerName + " logins"} onDismiss={close} focusFallback={trigger}
      description={provider.providerEnabled ? "The default login shares your CLI account. Added logins have their own settings and sign-in." :
        "This provider is disabled. Your login choices will apply when you enable it."}
      actions={<Button variant="primary" disabled={!ready} onClick={() => setAction({type:"add"})}><Plus size={14}/>Add login</Button>}>
      <SettingsGroup>
        {logins.map(login => <LoginRow key={login.id} login={login} disabled={!ready || mutation.busy}
          edit={() => setAction({type:"edit", id:login.id})}
          remove={() => setAction({type:"remove", id:login.id})}
          signOut={() => setAction({type:"signOut", id:login.id})}
          toggle={() => mutation.run(() => client.request("logins.update", {loginId:login.id, enabled:!login.enabled}))}/>)}
      </SettingsGroup>
      {mutation.alert}
    </Dialog>
    {action && (action.type === "add" || current) && <LoginAction action={action} login={current} provider={provider} close={dismiss}/>}
  </>;
}

function LoginAction({action, login, provider, close}: {action:Action; login?:Catalog; provider:Catalog; close():void}) {
  const client = useAgentClient();
  const {ready} = useAccounts();
  const mutation = useMutation();
  const [name, setName] = useState(login?.customName ?? "");
  const [icon, setIcon] = useState(login?.icon);
  const editing = action.type === "edit" || action.type === "add";
  const label = {add:"Add login", edit:"Save", remove:"Remove", signOut:"Sign out"}[action.type];
  function submit() {
    void mutation.run(async () => {
      const profile = {name:name.trim() || null, icon:icon ?? null};
      switch (action.type) {
        case "add": await client.request("logins.create", {providerId:provider.id, ...profile}); break;
        case "edit": await client.request("logins.update", {loginId:action.id, ...profile}); break;
        case "remove": await client.request("logins.remove", {loginId:action.id}); break;
        case "signOut": await client.request("logins.signOut", {loginId:action.id}); break;
      }
      close();
    });
  }
  return <Dialog title={editing ? (login ? "Edit login" : "Add login") : `${label} ${login?.name}?`} onDismiss={close}
    actions={<><Button onClick={close}>Cancel</Button><Button variant="primary" disabled={!ready || mutation.busy} onClick={submit}>{label}</Button></>}>
    {editing ? <div className="login-editor">
      <label>Name (optional)<Input autoFocus placeholder={provider.providerName} value={name}
        onChange={e => setName(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && ready && !mutation.busy) submit();
        }}/></label>
      <div role="group" aria-label="Login icon">
        {[undefined, ...Object.keys(loginIcons)].map(id =>
          <IconButton key={id ?? "default"} aria-label={id ?? "Provider icon"} aria-pressed={id === icon}
            onClick={() => setIcon(id)}><LoginIcon providerId={provider.id} icon={id}/></IconButton>)}
      </div>
    </div> : action.type === "remove" ?
      <p>Past conversations will become read-only. Local profile files will remain. Sign out first to disconnect the account.</p> :
      <p>{login?.kind === "default" && "This also signs out your CLI. "}Sign back in with the same account to continue your conversations.</p>}
    {mutation.alert}
  </Dialog>;
}
