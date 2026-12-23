import { PROTOCOL_VERSION, webLinkUrl, type PeerHost } from "@unimux/daemon-protocol";

export type NetworkView = {
  state: "connecting" | "signIn" | "approval" | "restricted" | "connected";
  account?: string;
  owner?: string;
  issue?: string;
  peers: PeerHost[];
  port?: number;
  token?: string;
};

type Bridge = { core: { invoke<T>(name: string, params: object): Promise<T> } };
function invoke<T>(name: string, params: object) {
  const bridge = (window as Window & { __TAURI__?: Bridge }).__TAURI__;
  if (!bridge) return Promise.reject(new Error("Open the installed Unimux app to connect to Tailscale."));
  return bridge.core.invoke<T>(name, params);
}

export function network(action: "start" | "refresh" | "status" | "restart"): Promise<NetworkView>;
export function network(action: "stop" | "logout"): Promise<void>;
export function network(action: "login"): Promise<string>;
export function network(action: string) {
  return invoke("network", { action, version: PROTOCOL_VERSION });
}

export async function openLink(value: string) {
  const url = webLinkUrl(value);
  if (!url) throw new Error("Unsupported link.");
  await invoke("open_link", { url: url.href });
}

export function keyboardVisible() {
  // Interactive dismissal can leave the field focused. Read the native inset
  // at touch-down without forcing style or layout.
  return parseFloat(document.body.style.getPropertyValue("--keyboard-height")) > 0;
}

export function activeEditor() {
  const field = document.activeElement;
  if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return;
  if (document.body.style.getPropertyValue("--keyboard-height") && !keyboardVisible()) return;
  return field;
}

export function lightHaptic(phase: "prepare" | "impact") {
  // A missing haptic engine must not interrupt the gesture.
  void invoke("light_haptic", { prepare: phase === "prepare" }).catch(() => {});
}
