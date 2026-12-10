import { ArrowUp, Check } from "lucide-react";
import { useSyncExternalStore } from "react";
import { currentTheme, selectTheme, subscribeTheme, themes } from "../design/theme";

export function ThemePicker() {
  const selected = useSyncExternalStore(subscribeTheme, currentTheme);
  return <fieldset className="theme-picker">
    <legend>Themes</legend>
    <div className="theme-grid">{themes.map(theme =>
      <label key={theme} className="theme-choice">
        <input type="radio" name="theme" value={theme} checked={selected === theme} onChange={() => selectTheme(theme)} />
        <span className="theme-preview" data-unimux-theme={theme} aria-hidden="true">
          <span className="theme-preview-tab">Agent</span>
          <span className="theme-preview-message" />
          <span className="theme-preview-composer"><ArrowUp size={9} /></span>
        </span>
        <span className="theme-caption">{theme}{selected === theme && <Check size={12} aria-hidden="true" />}</span>
      </label>
    )}</div>
  </fieldset>;
}
