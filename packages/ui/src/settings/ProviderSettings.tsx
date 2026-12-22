import { useEffect, useRef, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { errorText } from "../agentClient/client";
import { useAgentClient } from "../agentClient/context";
import { Button, IconButton } from "../design/Button";
import { Dialog } from "../design/Dialog";
import { InlineNameInput } from "../design/InlineNameInput";
import { Tooltip } from "../design/Tooltip";
import { AccountSettings } from "./AccountSettings";
import { SettingsDisclosure, SettingsGroup, SettingsLoading, SettingsRow } from "./Layout";
import { LoginIcon, ProviderIcon, readLoginIcon } from "../providers/icons";
import { useAccounts, type Catalog } from "../providers/Providers";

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

export default function ProviderSettings() {
  return <AccountSettings><ProviderChecklist/></AccountSettings>;
}

function ProviderChecklist() {
  const { entries } = useAccounts();
  return <SettingsGroup>
    {entries.filter(entry => entry.kind === "default").map(provider =>
      <ProviderRow key={provider.id} provider={provider}
        logins={entries.filter(login => login.providerId === provider.id && !login.retired)} />)}
  </SettingsGroup>;
}

function LoginRow({ login, editing, onEdit, remove, signOut, toggle, disabled }: {
  login: Catalog; editing: boolean; onEdit(editing: boolean): void; remove(): void; signOut(): void; toggle(): void; disabled: boolean;
}) {
  const { watch, signIn, refreshAuth } = useAccounts();
  const client = useAgentClient();
  const profile = useMutation();
  const check = useMutation();
  const fileInput = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => watch(login.id), [watch, login.id]);
  const signedIn = login.auth?.status === "signed_in";
  const status = !login.available ? "Unavailable" : login.auth?.status === "failed" ? login.auth.message :
    signedIn ? login.account ?? "Signed in" : login.auth?.status === "signed_out" ? "Signed out" : login.account;
  const icon = <>
    <Tooltip content="Upload SVG">
      <IconButton className="login-icon" aria-label={`Upload SVG for ${login.name}`} disabled={disabled}
        onClick={() => fileInput.current?.click()}>
        <ProviderIcon loginId={login.id}/>
      </IconButton>
    </Tooltip>
    <input type="file" hidden ref={fileInput} accept=".svg,image/svg+xml" onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      if (file) void profile.run(async () => client.request("logins.update", {
        loginId: login.id, icon: await readLoginIcon(file),
      }));
    }}/>
  </>;
  const title = editing ?
    <InlineNameInput label="Login name" name={login.customName ?? login.providerName}
      onFinish={(name, returnFocus) => {
        restoreFocus.current = returnFocus;
        onEdit(false);
        if (name !== undefined) void profile.run(() => client.request("logins.update", {
          loginId: login.id, name: name || null,
        }));
      }} /> :
    <Button variant="ghost" className="login-name" aria-label={`Rename ${login.name}`}
      disabled={disabled} onClick={() => onEdit(true)} ref={button => {
        if (button && restoreFocus.current) {
          restoreFocus.current = false;
          button.focus({preventScroll:true});
        }
      }}>
      <span>{login.name}</span><Pencil size={12} aria-hidden="true"/>
    </Button>;
  return <>
    <SettingsRow icon={icon} label={title}
      description={[login.kind === "default" ? "Default" : "Managed", status].filter(Boolean).join(" · ")}
      actions={<>
        {login.canSignIn && login.available && <span className="login-auth">
          {login.authError ?
            <Button size="compact" variant="ghost" disabled={disabled || check.busy}
              onClick={() => void check.run(() => refreshAuth(login.id))}>Retry</Button> :
            login.auth ? <Button size="compact" variant={signedIn ? "ghost" : "secondary"} disabled={disabled}
              onClick={signedIn ? signOut : () => signIn(login.id)}>
              {signedIn ? "Sign out" : "Sign in"}
            </Button> : <SettingsLoading/>}
        </span>}
        {login.kind === "managed" && <IconButton aria-label={`Remove ${login.name}`} onClick={remove}><Trash2 size={14}/></IconButton>}
      </>}>
      <input type="checkbox" aria-label={`Enable ${login.name}`} checked={login.enabled} disabled={disabled} onChange={toggle}/>
    </SettingsRow>
    {login.authError && <p role="alert">{login.authError}</p>}
    {profile.alert}
  </>;
}

type Action = { type: "remove" | "signOut"; id: string };

function ProviderRow({provider, logins}: {provider: Catalog; logins: Catalog[]}) {
  const {ready} = useAccounts();
  const client = useAgentClient();
  const mutation = useMutation();
  const [action, setAction] = useState<Action>();
  const [editingId, setEditingId] = useState<string>();
  const current = action && logins.find(p => p.id === action.id);
  const {id, providerName, providerEnabled} = provider;
  const disabled = !ready || mutation.busy;
  return <>
    <SettingsDisclosure
      label={<><LoginIcon providerId={id} size={18} />{providerName}</>}
      triggerLabel={`Manage ${providerName} logins`}
      groupLabel={`${providerName} logins`}
      summary={`${logins.length} ${logins.length === 1 ? "login" : "logins"}`}
      control={<input type="checkbox" aria-label={providerName} checked={providerEnabled} disabled={disabled}
        onChange={() => mutation.run(() => client.request("providers.update", {providerId:id, enabled:!providerEnabled}))} />}
      action={{
        label: <><Plus size={16} aria-hidden="true" />Add login</>,
        disabled,
        onClick: () => mutation.run(async () => {
          setEditingId(await client.request("logins.create", {providerId:id}));
        }),
      }}>
      {!providerEnabled && <p className="settings-description">This provider is disabled. Your login choices will apply when you enable it.</p>}
      {logins.map(login => <LoginRow key={login.id} login={login} disabled={disabled}
        editing={editingId === login.id} onEdit={editing => setEditingId(editing ? login.id : undefined)}
        remove={() => setAction({type:"remove", id:login.id})}
        signOut={() => setAction({type:"signOut", id:login.id})}
        toggle={() => mutation.run(() => client.request("logins.update", {loginId:login.id, enabled:!login.enabled}))}/>)}
    </SettingsDisclosure>
    {mutation.alert}
    {action && current &&
      <LoginAction action={action} login={current} close={() => setAction(undefined)} />}
  </>;
}

function LoginAction({action, login, close}: {action:Action; login:Catalog; close():void}) {
  const client = useAgentClient();
  const {ready} = useAccounts();
  const mutation = useMutation();
  const label = action.type === "remove" ? "Remove" : "Sign out";
  function submit() {
    void mutation.run(async () => {
      await client.request(action.type === "remove" ? "logins.remove" : "logins.signOut", {loginId:action.id});
      close();
    });
  }
  return <Dialog title={`${label} ${login.name}?`} onDismiss={close}
    actions={<><Button onClick={close}>Cancel</Button><Button variant="primary" disabled={!ready || mutation.busy} onClick={submit}>{label}</Button></>}>
    {action.type === "remove" ?
      <p>Past conversations will become read-only. Local profile files will remain. Sign out first to disconnect the account.</p> :
      <p>{login.kind === "default" && "This also signs out your CLI. "}Sign back in with the same account to continue your conversations.</p>}
    {mutation.alert}
  </Dialog>;
}
