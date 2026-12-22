import type { ReactNode } from "react";
import { AgentClientContext, useAgentConnection } from "../agentClient/context";
import { TooltipProvider } from "../design/Tooltip";
import { Providers, useAccounts } from "../providers/Providers";
import { clients } from "./clients";
import { SettingsLoading } from "./Layout";
import "../design/dialog.css";

export function AccountSettings({ children }: { children: ReactNode }) {
  return <AgentClientContext value={clients.local}>
    <TooltipProvider>
      <Providers watchEnabledLogins={false}>
        <Catalog>{children}</Catalog>
      </Providers>
    </TooltipProvider>
  </AgentClientContext>;
}

function Catalog({ children }: { children: ReactNode }) {
  const { listSettled, listError, entries } = useAccounts();
  const connection = useAgentConnection();
  const error = connection.error ?? listError;
  if (!error && (!listSettled || connection.phase !== "ready")) return <SettingsLoading/>;
  return <>
    {(!error || entries.length > 0) && children}
    {error && <p role="alert">{error}</p>}
  </>;
}
