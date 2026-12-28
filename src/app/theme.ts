// Phone page theme: the stylesheet follows the system until the player presses the button, then
// data-theme on <html> keeps their choice. An inline script in index.html sets it before first paint.

export type ThemeChoice = "light" | "dark";

export function isThemeChoice(value: unknown): value is ThemeChoice {
  return value === "light" || value === "dark";
}

interface ThemeOptions {
  root: { dataset: DOMStringMap };
  system: Pick<MediaQueryList, "matches" | "addEventListener">;
  save: (theme: ThemeChoice) => void | Promise<void>;
  load: () => Promise<ThemeChoice | null>;
}

export function createThemeController({ root, system, save, load }: ThemeOptions) {
  const listeners = new Set<() => void>();
  let toggled = false;

  function isDark(): boolean {
    const choice = root.dataset.theme;
    return isThemeChoice(choice) ? choice === "dark" : system.matches;
  }

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A failed subscriber must not prevent persistence or other updates.
      }
    }
  }

  system.addEventListener("change", notify);

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function toggle(): void {
    const choice = isDark() ? "light" : "dark";
    toggled = true;
    root.dataset.theme = choice;
    notify();
    try {
      void Promise.resolve(save(choice)).catch(() => {});
    } catch {
      // The manual choice still applies for this visit.
    }
  }

  async function restore(): Promise<void> {
    try {
      const choice = await load();
      if (!toggled && isThemeChoice(choice)) root.dataset.theme = choice;
    } catch {
      // Keep the current theme if storage is unavailable.
    }
    notify();
  }

  return { isDark, toggle, subscribe, restore };
}
