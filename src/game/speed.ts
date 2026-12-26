import type { GameState } from "./types";

export const GAME_SPEEDS = ["slow", "normal", "fast"] as const;
export type GameSpeed = (typeof GAME_SPEEDS)[number];

const TICK_FACTORS: Record<GameSpeed, number> = { slow: 1.35, normal: 1, fast: 0.75 };
const MIN_ROAD_STEP_MS = 170;

export function parseGameSpeed(value: unknown): GameSpeed {
  return value === "slow" || value === "fast" ? value : "normal";
}

export function tickMsFor(state: GameState, speed: GameSpeed): number {
  const roadTicks = Math.min(
    ...state.lanes.filter((lane) => lane.type === "road").map((lane) => lane.speedTicks),
  );
  return Math.max(state.tickIntervalMs * TICK_FACTORS[speed], MIN_ROAD_STEP_MS / roadTicks);
}
