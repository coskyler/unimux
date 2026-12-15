import { Boxes } from "lucide-react";
import claudeIcon from "./icons/claude.svg?no-inline";
import openAIIcon from "./icons/openai.svg?no-inline";

export const builtInProviders = [
  { id: "claude", name: "Claude Code", icon: claudeIcon },
  { id: "codex", name: "Codex", icon: openAIIcon },
];

export function ProviderIcon({ loginId, size = 16 }: { loginId?: string; size?: number }) {
  if (!loginId) return <Boxes size={size} aria-hidden="true" />;
  const entry = builtInProviders.find(p => p.id === loginId);
  return <span className="provider-icon" data-provider={loginId} aria-hidden="true"
    style={{ width: size, height: size, ...(entry && { maskImage: `url("${entry.icon}")` }) }}>
    {!entry && loginId.slice(0, 1).toUpperCase()}
  </span>;
}
