import type { RoadsBridge } from "../evenhub/bridge";
import type { GameSpeed } from "../game/speed";

export const BEST_SCORE_STORAGE_KEY = "hoppyroads.bestScore";

export function bestScoreKey(speed: GameSpeed): string {
  return speed === "normal" ? BEST_SCORE_STORAGE_KEY : `${BEST_SCORE_STORAGE_KEY}.${speed}`;
}

function getBrowserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function normalizeScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function loadPersistedBestScore(
  storage: Storage | null = getBrowserStorage(),
  speed: GameSpeed = "normal",
): number {
  if (!storage) return 0;
  let raw: string | null;
  try {
    raw = storage.getItem(bestScoreKey(speed));
  } catch {
    return 0;
  }
  if (!raw) return 0;
  return normalizeScore(Number(raw));
}

export function persistBestScore(
  bestScore: number,
  storage: Storage | null = getBrowserStorage(),
  speed: GameSpeed = "normal",
): void {
  if (!storage) return;
  try {
    storage.setItem(bestScoreKey(speed), String(normalizeScore(bestScore)));
  } catch {
    // Ignore storage write failures so gameplay can continue in restricted runtimes.
  }
}

export async function loadBestScoreFromBridge(
  bridge: RoadsBridge,
  speed: GameSpeed = "normal",
): Promise<number> {
  const raw = await bridge.transport.readStorage(bestScoreKey(speed));
  if (!raw) return 0;
  return normalizeScore(Number(raw));
}

export function persistBestScoreToBridge(
  bestScore: number,
  bridge: RoadsBridge,
  speed: GameSpeed = "normal",
): Promise<void> {
  return bridge.transport.writeStorage(bestScoreKey(speed), String(normalizeScore(bestScore)));
}
