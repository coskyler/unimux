import { useEffect, useState, type ComponentType } from "react";
import Bot from "lucide-react/icons/bot";
import Keyboard from "lucide-react/icons/keyboard";
import Palette from "lucide-react/icons/palette";
import Plug from "lucide-react/icons/plug";
import Server from "lucide-react/icons/server";
import SlidersHorizontal from "lucide-react/icons/sliders-horizontal";
import { SettingsLoading, SettingsSection } from "./Layout";

type Panel = { default: ComponentType };

// Cache code, never a mounted tab. A late import can warm a later visit but
// cannot start subscriptions or display an error in the newly selected tab.
function panel(load: () => Promise<Panel>) {
  let loaded: Panel | undefined;
  return function PanelContent() {
    const [module, setModule] = useState(loaded);
    const [error, setError] = useState<string>();
    useEffect(() => {
      if (module) return;
      let active = true;
      void load().then(result => {
        loaded = result;
        if (active) setModule(result);
      }, reason => { if (active) setError(String(reason)); });
      return () => { active = false; };
    }, [module]);
    if (error) return <p role="alert">Could not load this section. {error}</p>;
    return module ? <module.default/> : <SettingsLoading/>;
  };
}

const Updates = panel(() => import("./Updates"));
const Themes = panel(() => import("./ThemePicker"));
const Providers = panel(() => import("./ProviderSettings"));
const TitleModels = panel(() => import("./AgentSettings"));
const Hosts = panel(() => import("./Hosts"));
const Shortcuts = panel(() => import("./Shortcuts"));

export const sections = [
  { id: "general", label: "General", icon: SlidersHorizontal,
    content: <SettingsSection title="App updates"><Updates/></SettingsSection> },
  { id: "appearance", label: "Appearance", icon: Palette,
    content: <SettingsSection title="Themes"><Themes/></SettingsSection> },
  { id: "providers", label: "Providers", icon: Plug,
    content: <SettingsSection title="Enabled providers and logins"
      description="Each provider’s default login shares your CLI account. Added logins have their own settings and sign-in.">
      <Providers/>
    </SettingsSection> },
  { id: "agents", label: "Agents", icon: Bot,
    content: <SettingsSection title="Session title model"><TitleModels/></SettingsSection> },
  { id: "hosts", label: "Hosts", icon: Server, content: <Hosts/> },
  { id: "shortcuts", label: "Shortcuts", icon: Keyboard, content: <Shortcuts/> },
] as const;
