import { isThemeChoice, type ThemeChoice } from "./theme";

export interface ThemeSdk {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export function createThemeStorage(key: string, local: () => Pick<Storage, "getItem" | "setItem">) {
  let sdk: ThemeSdk | undefined;
  let saved: ThemeChoice | null = null;

  function readLocal(): ThemeChoice | null {
    try {
      const value = local().getItem(key);
      return isThemeChoice(value) ? value : null;
    } catch {
      return null;
    }
  }

  function writeLocal(choice: ThemeChoice): void {
    try {
      local().setItem(key, choice);
    } catch {
      // The SDK may still be available.
    }
  }

  async function writeSdk(choice: ThemeChoice): Promise<void> {
    try {
      await sdk?.set(key, choice);
    } catch {
      // Keep the local choice when the bridge fails.
    }
  }

  function save(choice: ThemeChoice): Promise<void> {
    saved = choice;
    writeLocal(choice);
    return writeSdk(choice);
  }

  async function connect(bridge: ThemeSdk): Promise<void> {
    sdk = bridge;
    if (saved) await writeSdk(saved);
  }

  async function load(): Promise<ThemeChoice | null> {
    const current = saved ?? readLocal();
    if (current || !sdk) return current;

    let value;
    try {
      value = await sdk.get(key);
    } catch {
      value = null;
    }

    // A press or a local write during the SDK read wins over its stale result.
    const latest = saved ?? readLocal();
    if (latest) return latest;
    if (!isThemeChoice(value)) return null;
    writeLocal(value);
    return value;
  }

  return { load, save, connect };
}
