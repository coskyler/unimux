import { useContext } from "react";
import { AccountsContext } from "./Providers";
import { loginIconSchema } from "@unimux/daemon-protocol";
import { Boxes } from "lucide-react";
import claudeIcon from "./icons/claude.svg?no-inline";
import openAIIcon from "./icons/openai.svg?no-inline";
import "./icons.css";

const builtInProviders = [
  { id: "claude", name: "Claude Code", icon: claudeIcon },
  { id: "codex", name: "Codex", icon: openAIIcon },
];

export async function readLoginIcon(file: File) {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file.slice(0, file.size, "image/svg+xml"));
  });
  const image = new Image();
  image.src = url;
  try { await image.decode(); }
  catch { throw new Error("Choose a valid SVG image."); }
  return url;
}

export function ProviderIcon({ loginId, size = 16 }: { loginId?: string; size?: number }) {
  const entry = useContext(AccountsContext)?.entries.find(p => p.id === loginId);
  return <LoginIcon providerId={entry?.providerId ?? loginId} icon={entry?.icon} size={size} />;
}

export function LoginIcon({ providerId, icon, size = 16 }: {providerId?: string; icon?: string; size?: number}) {
  if (!providerId) return <Boxes size={size} aria-hidden="true" />;
  const src = icon && loginIconSchema.safeParse(icon).success ? icon : builtInProviders.find(p => p.id === providerId)?.icon;
  return <span className="provider-icon" data-provider={providerId} aria-hidden="true"
    style={{ width: size, height: size, ...(src && { maskImage: `url("${src}")` }) }}>
    {!src && providerId.slice(0, 1).toUpperCase()}
  </span>;
}
