import { describe, expect, it } from "vitest";
import { gameOver, LEFT_GAME_MS } from "./game-over";
import type { LiveSample } from "./types";

const START = Date.parse("2026-12-01T20:00:00Z");
const MINUTE = 60_000;
/** A fictional sample `minute` minutes into a game started at START. */
const at = (minute: number, events: string[] = []) =>
  ({ t: START + minute * MINUTE, gameTime: minute * 60, events: events.map((name, id) => ({ id, name, time: minute * 60 })) }) as unknown as LiveSample;
const none = { phase: null, startedAtMs: null };

describe("whether a recorded game is over", () => {
  it("is over once GameEnd was seen, whatever runs", () => {
    expect(gameOver([at(1), at(30, ["GameEnd"])], { phase: "InProgress", startedAtMs: START }, START + 30 * MINUTE)).toBe(true);
  });

  it("is not over while the same game still answers", () => {
    expect(gameOver([at(1), at(12)], { phase: null, startedAtMs: START + 2_000 }, START + 13 * MINUTE)).toBe(false);
  });

  it("is over once another game answers", () => {
    expect(gameOver([at(1), at(12)], { phase: "InProgress", startedAtMs: START + 20 * MINUTE }, START + 21 * MINUTE)).toBe(true);
  });

  it("follows the League client while no game answers", () => {
    const samples = [at(1), at(12)];
    const now = START + 14 * MINUTE;
    for (const phase of ["InProgress", "Reconnect", "GameStart"]) expect(gameOver(samples, { phase, startedAtMs: null }, now)).toBe(false);
    for (const phase of ["None", "Lobby", "WaitForStats", "EndOfGame"]) expect(gameOver(samples, { phase, startedAtMs: null }, now)).toBe(true);
  });

  it("waits an hour from the game's start when nothing can be asked", () => {
    expect(gameOver([at(12)], none, START + 40 * MINUTE)).toBe(false);
    expect(gameOver([at(12)], none, START + LEFT_GAME_MS + MINUTE)).toBe(true);
  });

  it("is not over in its second hour while it still answers", () => {
    expect(gameOver([at(12)], { phase: "InProgress", startedAtMs: START }, START + 75 * MINUTE)).toBe(false);
  });
});
