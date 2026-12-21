import { AgentClientContext } from "../agentClient/context";
import { TooltipProvider } from "../design/Tooltip";
import "../design/popup.css";
import { ProviderChecklist } from "../providers/ProviderChecklist";
import { Providers } from "../providers/Providers";
import { AgentSettings } from "./AgentSettings";
import { clients } from "./clients";
import { SettingsSection } from "./Layout";

export function AccountSettings({ section }: { section: "providers" | "agents" }) {
  return <AgentClientContext value={clients.local}>
    <TooltipProvider>
      <Providers>
        {section === "agents" ? <AgentSettings /> : <SettingsSection title="Enabled providers and logins"
          description="Each provider’s default login shares your CLI account. Added logins have their own settings and sign-in.">
          <ProviderChecklist />
        </SettingsSection>}
      </Providers>
    </TooltipProvider>
  </AgentClientContext>;
}
