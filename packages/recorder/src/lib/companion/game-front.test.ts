import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { GAME_FRONT_FILE, nothingConfirmed, notInFrontSpans, parseFrontLine, watchGameFront } from "./game-front";

let dir = "";
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

it("reads the watcher's change lines, nothing else", () => {
  expect(parseFrontLine("1793574018180 0")).toEqual({ t: 1793574018180, front: 0 });
  expect(parseFrontLine(" 1793574019180 1\r")).toEqual({ t: 1793574019180, front: 1 });
  for (const line of ["", "1793574018180", "1793574018180 2", "League of Legends 1", "12 1"]) expect(parseFrontLine(line)).toBeNull();
});

it("appends each change to the session at once and stops with the game", () => {
  dir = mkdtempSync(join(tmpdir(), "rekap-front-"));
  const stdout = new PassThrough();
  let killed = false;
  const child = Object.assign(new EventEmitter(), { stdout, kill: () => (killed = true) });
  const calls: string[][] = [];
  const watch = watchGameFront("C:/rekap", dir, {
    platform: "win32",
    spawn: ((command: string, args: string[]) => {
      calls.push([command, ...args]);
      return child;
    }) as never,
  });
  expect(calls[0][0]).toBe("powershell.exe");
  expect(calls[0].at(-1)).toMatch(/game-front\.ps1$/);
  // A line split across chunks, and a stray one.
  stdout.write("1793574018180 1\n17935740");
  stdout.write("21180 0\nnoise\n1793574031180 1\n");
  const lines = readFileSync(join(dir, GAME_FRONT_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines).toEqual([
    { t: 1793574018180, front: 1 },
    { t: 1793574021180, front: 0 },
    { t: 1793574031180, front: 1 },
  ]);
  watch!.stop();
  expect(killed).toBe(true);
});

it("tells each change at once, looking ten times a second, for the masked track recorded in game", () => {
  dir = mkdtempSync(join(tmpdir(), "rekap-front-"));
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, kill: () => true });
  const calls: string[][] = [];
  const seen: boolean[] = [];
  watchGameFront("C:/rekap", dir, {
    platform: "win32",
    everyMs: 100,
    heartbeatMs: 1000,
    onChange: (front) => seen.push(front),
    spawn: ((command: string, args: string[]) => {
      calls.push([command, ...args]);
      return child;
    }) as never,
  });
  expect(calls[0].slice(-4)).toEqual(["-EveryMs", "100", "-HeartbeatMs", "1000"]);
  stdout.write("1793574018180 1\n1793574021180 0\n");
  expect(seen).toEqual([true, false]);
});

it("gives the video's stretches without confirmed League foreground, blacking out stale watcher gaps", () => {
  dir = mkdtempSync(join(tmpdir(), "rekap-front-"));
  const start = 1_794_513_169_000;
  // Missing or wholly malformed log: null (callers fail closed).
  expect(notInFrontSpans(dir, start, 1900)).toBeNull();
  writeFileSync(join(dir, GAME_FRONT_FILE), "not-json\n{}\n");
  expect(notInFrontSpans(dir, start, 1900)).toBeNull();
  const line = (seconds: number, front: 0 | 1) => JSON.stringify({ t: start + seconds * 1000, front });
  // Periodic heartbeats every 5 s while League stays in front, an alt-tab from 1654.7 to 1659.9, then out at 1800 to the end.
  const beats = (from: number, to: number) => {
    const out: string[] = [];
    for (let s = from; s <= to; s += 5) out.push(line(s, 1));
    return out;
  };
  writeFileSync(
    join(dir, GAME_FRONT_FILE),
    [...beats(-9, 1651), line(1654.7, 0), ...beats(1659.9, 1796), "noise", line(1800, 0), line(1800.4, 1), line(1801, 0)].join("\n") + "\n",
  );
  expect(notInFrontSpans(dir, start, 1900)).toEqual([
    { from: 1653.2, to: 1660.4 },
    { from: 1798.5, to: 1900 },
  ]);
  // A single line confirms nothing: the watcher may have stopped right after it.
  writeFileSync(join(dir, GAME_FRONT_FILE), line(3, 1) + "\n");
  expect(notInFrontSpans(dir, start, 60)).toEqual([{ from: 0, to: 60 }]);
  // A watcher that stalls: the stretch between two lines further apart than the gap is black.
  writeFileSync(join(dir, GAME_FRONT_FILE), [line(0, 1), line(5, 1), line(30, 1), line(35, 1)].join("\n") + "\n");
  expect(notInFrontSpans(dir, start, 40, { maxGapSeconds: 10 })).toEqual([
    { from: 0, to: 0.5 },
    { from: 4.75, to: 30.5 },
    { from: 34.75, to: 40 },
  ]);
});

it("keeps no frame after the last line of a watcher that stops (audit 2026-11-28, finding 1)", () => {
  dir = mkdtempSync(join(tmpdir(), "rekap-front-"));
  const start = 1_794_513_169_000;
  const line = (seconds: number, front: 0 | 1) => JSON.stringify({ t: start + seconds * 1000, front });
  // Heartbeats at 0, 5 and 10 s; the watcher stops at 11 s and another window comes in front, unseen.
  writeFileSync(join(dir, GAME_FRONT_FILE), [line(0, 1), line(5, 1), line(10, 1)].join("\n") + "\n");
  const hidden = notInFrontSpans(dir, start, 60)!;
  expect(hidden).toEqual([
    { from: 0, to: 0.5 },
    { from: 9.75, to: 60 },
  ]);
  // The track's frames, two a second: a kept one shows the screen up to 0.25 s after its time (maskedFrames).
  const kept = Array.from({ length: 120 }, (_, k) => k / 2).filter((t) => !hidden.some((s) => t >= s.from && t <= s.to));
  expect(kept.at(-1)).toBe(9.5);
  expect(kept.every((t) => t + 0.25 <= 10)).toBe(true);
});

it("tells a recording with nothing confirmed in front from one black only during an alt-tab", () => {
  dir = mkdtempSync(join(tmpdir(), "rekap-front-"));
  const start = 1_794_513_169_000;
  const line = (seconds: number, front: 0 | 1) => JSON.stringify({ t: start + seconds * 1000, front });
  // One line only, or League never in front: nothing confirmed.
  for (const lines of [[line(3, 1)], [line(0, 0), line(5, 0), line(10, 0)]]) {
    writeFileSync(join(dir, GAME_FRONT_FILE), lines.join("\n") + "\n");
    expect(nothingConfirmed(notInFrontSpans(dir, start, 59.9996)!, 59.9996)).toBe(true);
  }
  // An alt-tab from 10 to 20 s in a watched game: the rest is confirmed, however long the alt-tab.
  writeFileSync(join(dir, GAME_FRONT_FILE), [line(0, 1), line(5, 1), line(10, 0), line(20, 1), line(25, 1)].join("\n") + "\n");
  const hidden = notInFrontSpans(dir, start, 60)!;
  expect(hidden).toEqual([{ from: 0, to: 0.5 }, { from: 8.5, to: 20.5 }, { from: 24.75, to: 60 }]);
  expect(nothingConfirmed(hidden, 60)).toBe(false);
  expect(nothingConfirmed([], 60)).toBe(false);
});

it("runs nothing outside Windows", () => {
  expect(watchGameFront("/rekap", "/tmp/x", { platform: "linux", spawn: (() => { throw new Error("spawned"); }) as never })).toBeNull();
});

it("goes on without the log when Windows refuses to start the watcher", async () => {
  const log: string[] = [];
  const refused = (() => {
    throw new Error("spawn UNKNOWN");
  }) as never;
  const watcher = watchGameFront("/rekap", "/tmp/x", { platform: "win32", spawn: refused, log: (line) => log.push(line) });
  await vi.waitFor(() => expect(log).toEqual(["Could not watch the game window: spawn UNKNOWN"]));
  watcher!.stop();
});
