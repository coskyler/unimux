import { useContext } from "react";
import { AccountsContext } from "./Providers";
import { Boxes, Home, Briefcase, User, Star, Code, Rocket } from "lucide-react";
import claudeIcon from "./icons/claude.svg?no-inline";
import openAIIcon from "./icons/openai.svg?no-inline";

export const builtInProviders = [
  { id: "claude", name: "Claude Code", icon: claudeIcon },
  { id: "codex", name: "Codex", icon: openAIIcon },
];

export const loginIcons = { home: Home, briefcase: Briefcase, user: User, star: Star, code: Code, rocket: Rocket };

export function ProviderIcon({ loginId, size = 16 }: { loginId?: string; size?: number }) {
  const entry = useContext(AccountsContext)?.entries.find(p => p.id === loginId);
  return <LoginIcon providerId={entry?.providerId ?? loginId} icon={entry?.icon} size={size} />;
}

export function LoginIcon({ providerId: loginId, icon, size = 16 }: {providerId?: string; icon?: string; size?: number}) {
  if (icon && Object.hasOwn(loginIcons, icon)) {
    const Icon = loginIcons[icon as keyof typeof loginIcons];
    return <Icon size={size} aria-hidden="true" />;
  }
  if (!loginId) return <Boxes size={size} aria-hidden="true" />;
  const entry = builtInProviders.find(p => p.id === loginId);
  return <span className="provider-icon" data-provider={loginId} aria-hidden="true"
    style={{ width: size, height: size, ...(entry && { maskImage: `url("${entry.icon}")` }) }}>
    {!entry && loginId.slice(0, 1).toUpperCase()}
  </span>;
}
