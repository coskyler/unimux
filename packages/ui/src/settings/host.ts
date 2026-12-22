import { getDesktopShell } from "../desktopShell";

const previewSection = "unimux.settings.section";

export async function openSettings() {
  const host = getDesktopShell();
  const canvas = getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim();
  if (host) return host.invoke<void>("desktop_open_settings", { canvas });
  const popup = window.open("", "unimux-settings", "popup,width=680,height=480");
  if (!popup) throw new Error("Allow popups to open Settings.");
  if (popup.location.href === "about:blank") {
    popup.document.documentElement.style.backgroundColor = canvas;
    const section = sessionStorage.getItem(previewSection) ?? "";
    popup.location.replace(`/settings.html#${encodeURIComponent(section)}`);
  }
  popup.focus();
}

export async function rememberSection(section: string) {
  const host = getDesktopShell();
  if (host) return host.invoke<void>("desktop_remember_settings_section", { section });
  if (window.opener && !window.opener.closed) window.opener.sessionStorage.setItem(previewSection, section);
}
