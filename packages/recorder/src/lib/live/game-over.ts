// Whether a recorded game is over. A recording can stop before its game does: the recorder is stopped or
// crashes, or League closes and the player reconnects. Nothing Rekap works out from the game is written or
// shown before the game itself is over (doc/tasks/analysis-during-game.md).
import type { LiveSample } from "./types";

/** No reviewed game lasts this long: a page needs no other proof that an older recording's game is over. */
export const LONGEST_GAME_MS = 2 * 3600_000;
/** With neither the League client nor a game answering, the player has left: the game is over this long after its start. */
export const LEFT_GAME_MS = 3600_000;
/** Two recordings whose games started this close to each other are of one game: a remake and its queue take longer. */
const SAME_GAME_MS = 4 * 60_000;
/** The League client's words (gameflow phase) for a game being played, or left and not over. */
const PLAYED_PHASES = ["GameStart", "InProgress", "Reconnect"];

/** What runs on this PC now. `phase`: the League client's, null when it cannot be asked; `startedAtMs`: when the game that answers the Live Client started, null when none does. */
export type RunningGame = { phase: string | null; startedAtMs: number | null };

/** When a sample's game started, by the wall clock. */
export const gameStartMs = (sample: Pick<LiveSample, "t" | "gameTime">) => sample.t - 1000 * sample.gameTime;

export const sameGame = (startMs: number, otherStartMs: number) => Math.abs(startMs - otherStartMs) <= SAME_GAME_MS;
export const sawGameEnd = (samples: readonly LiveSample[]) => samples.some((sample) => sample.events.some((event) => event.name === "GameEnd"));

export function gameOver(samples: readonly LiveSample[], running: RunningGame, now = Date.now()): boolean {
  const last = samples.at(-1);
  if (!last || sawGameEnd(samples)) return true;
  const started = gameStartMs(last);
  if (running.startedAtMs !== null) return !sameGame(running.startedAtMs, started);
  if (running.phase !== null) return !PLAYED_PHASES.includes(running.phase);
  return now - started > LEFT_GAME_MS;
}
