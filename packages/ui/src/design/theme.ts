export const themes = ["Unimux", "Vanta", "Midnight", "Grove", "Ember", "Iris"] as const;
export type Theme = typeof themes[number];

const key = "unimux.theme";
const changes = new EventTarget();
let selection: Theme | undefined;
// Both HTML entry points apply the saved palette before their stylesheets can paint.
export const initialThemeScript = `{
  let theme;
  try { theme = localStorage.getItem("${key}"); } catch {}
  document.documentElement.dataset.unimuxTheme = theme || "${themes[0]}";
}`;

export function currentTheme(): Theme {
  if (selection) return selection;
  try {
    const stored = localStorage.getItem(key);
    return themes.find(theme => theme === stored) ?? themes[0];
  } catch { return themes[0]; }
}

function applyTheme() {
  const theme = currentTheme();
  document.documentElement.dataset.unimuxTheme = theme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = getComputedStyle(document.documentElement).getPropertyValue("--surface").trim();
  changes.dispatchEvent(new Event("change"));
}

export function initializeTheme() {
  window.addEventListener("storage", event => {
    if (event.storageArea !== localStorage || event.key !== key && event.key !== null) return;
    selection = undefined;
    applyTheme();
  });
  applyTheme();
}

export function selectTheme(theme: Theme) {
  if (currentTheme() === theme) return;
  selection = theme;
  try { localStorage.setItem(key, theme); } catch { /* Keep this window's choice in memory. */ }
  applyTheme();
}

export function subscribeTheme(listener: () => void) {
  changes.addEventListener("change", listener);
  return () => changes.removeEventListener("change", listener);
}
