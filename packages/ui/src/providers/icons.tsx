import { Boxes } from "lucide-react";
import claudeIcon from "./icons/claude.svg?no-inline";
import openAIIcon from "./icons/openai.svg?no-inline";

export const builtInProviders = [
  { id: "claude", name: "Claude Code", icon: claudeIcon },
  { id: "codex", name: "Codex", icon: openAIIcon },
];

export function ProviderIcon({ provider, size = 16 }: { provider?: string; size?: number }) {
  if (!provider) return <Boxes size={size} aria-hidden="true" />;
  const entry = builtInProviders.find(p => p.id === provider);
  return <span className="provider-icon" data-provider={provider} aria-hidden="true"
    style={{ width: size, height: size, ...(entry && { maskImage: `url("${entry.icon}")` }) }}>
    {!entry && provider.slice(0, 1).toUpperCase()}
  </span>;
}
