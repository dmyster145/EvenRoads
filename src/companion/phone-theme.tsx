import { type ReactElement, useSyncExternalStore } from "react";
import { createThemeController } from "../app/theme";
import { createThemeStorage, type ThemeSdk } from "../app/theme-storage";

const storage = createThemeStorage("hoppyroads-theme", () => window.localStorage);
const theme = createThemeController({
  root: document.documentElement,
  system: window.matchMedia("(prefers-color-scheme: dark)"),
  save: storage.save,
  load: storage.load,
});

export function connectTheme(sdk: ThemeSdk): void {
  void storage.connect(sdk);
  void theme.restore();
}

export function ThemeToggle(): ReactElement {
  const dark = useSyncExternalStore(theme.subscribe, theme.isDark);
  return (
    <button
      type="button"
      id="theme-toggle"
      className="theme-toggle"
      role="switch"
      aria-checked={dark}
      aria-label="Dark mode"
      onClick={theme.toggle}
    >
      <svg
        viewBox="0 0 24 24"
        width="22"
        height="22"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
      </svg>
    </button>
  );
}
