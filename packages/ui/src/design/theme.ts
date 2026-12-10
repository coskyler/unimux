export const themes = ["Unimux", "Vanta", "Midnight", "Grove", "Ember", "Iris"] as const;
export type Theme = typeof themes[number];

const key = "unimux.theme";
const changes = new EventTarget();
// Both HTML entry points apply the saved palette before their stylesheets can paint.
export const initialThemeScript = `document.documentElement.dataset.unimuxTheme = localStorage.getItem("${key}") || "${themes[0]}";`;

export function currentTheme(): Theme {
  const stored = localStorage.getItem(key);
  return themes.find(theme => theme === stored) ?? themes[0];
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
    if (event.storageArea === localStorage && (event.key === key || event.key === null)) applyTheme();
  });
  applyTheme();
}

export function selectTheme(theme: Theme) {
  if (currentTheme() === theme) return;
  localStorage.setItem(key, theme);
  applyTheme();
}

export function subscribeTheme(listener: () => void) {
  changes.addEventListener("change", listener);
  return () => changes.removeEventListener("change", listener);
}
