// Whether League's game window is the one in front, logged during a game
// (2026-11-11, PRODUCT_RULES "The recall review"): a borderless
// alt-tab or another window over the game is recorded as it is, and the
// analysis marks that stretch "not the game" instead of reading it. Only yes
// or no is kept, with its time, never another window's name
// (scripts/companion/game-front.ps1: Windows window metadata, as the monitor
// check reads). Each change is appended to the session's game-front.ndjson at
// once, so a crash keeps what was seen. Windows only; elsewhere nothing runs.
import type { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { startProcess } from "./process";

export const GAME_FRONT_FILE = "game-front.ndjson";

/** One change line of game-front.ps1 ("1793574018180 0"), or null. */
export function parseFrontLine(line: string): { t: number; front: 0 | 1 } | null {
  const m = /^(\d{12,})\s+([01])$/.exec(line.trim());
  return m ? { t: Number(m[1]), front: m[2] === "1" ? 1 : 0 } : null;
}

/** A stretch of a video, in its own seconds. */
export type VideoSpan = { from: number; to: number };

/** The watcher looks once a second: League left up to that long before the line says so. */
const HIDE_BEFORE_SECONDS = 1.5;
const HIDE_AFTER_SECONDS = 0.5;
/**
 * The longest wait between two lines of a live watcher: game-front.ps1 looks
 * once a second and writes at least every 5 s, more slowly on a loaded PC. Two
 * lines further apart mean it stalled, and nothing between them is confirmed.
 */
export const FRONT_HEARTBEAT_MAX_GAP_SECONDS = 15;
/**
 * A kept frame of the masked track shows the screen up to this long after its
 * own time (masked-screen.ts maskedFrames: at two a second, the last frame
 * before t + 0.25). The stretch a line confirms ends this long before it.
 */
const FRAME_LEAD_SECONDS = 0.25;

/**
 * The rule notInFrontSpans follows, written in masked.json as
 * `foregroundRule`. 2 (2026-11-29): nothing is kept after a watcher's last
 * line; before, each "in front" line counted for 15 s. A track under an older
 * rule is written again before it leaves (recording-upload.ts), and the
 * analysis server takes none (analysis-server/contract.ts).
 */
export const FOREGROUND_RULE = 2;

/**
 * The stretches of a game's video (first frame at `startedAtMs`) during which
 * League was NOT positively confirmed to be in front. A `1` line confirms
 * nothing by itself: only the stretch up to the watcher's next line does, when
 * that line comes within `maxGapSeconds`. So the video is black before the
 * first confirmed `1`, during every `0` span (widened by the watcher's delay),
 * across a stalled watcher's gap, and from its last `1` line on: a watcher
 * that stops leaves no later frame (audit 2026-11-28, finding 1).
 * Returns null when the log is absent or wholly malformed (callers must fail
 * closed and refuse unverified outbound masked tracks).
 */
export function notInFrontSpans(
  dir: string,
  startedAtMs: number,
  durationSeconds: number,
  options: { maxGapSeconds?: number } = {},
): VideoSpan[] | null {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  let text: string;
  try {
    text = readFileSync(path.join(dir, GAME_FRONT_FILE), "utf8");
  } catch {
    return null;
  }
  const changes = text
    .split("\n")
    .flatMap((line) => {
      try {
        const c = JSON.parse(line) as { t?: unknown; front?: unknown };
        return typeof c.t === "number" && Number.isFinite(c.t) && (c.front === 0 || c.front === 1) ? [{ t: c.t, front: c.front }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.t - b.t);
  if (!changes.length) return null;
  const maxGap = options.maxGapSeconds ?? FRONT_HEARTBEAT_MAX_GAP_SECONDS;
  const at = (t: number) => (t - startedAtMs) / 1000;
  const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

  // Build only positively confirmed foreground intervals, then invert to blackout spans.
  const confirmed: VideoSpan[] = [];
  for (let i = 0; i < changes.length; i++) {
    const cur = changes[i];
    if (cur.front !== 1) continue;
    const prev = i > 0 ? changes[i - 1] : null;
    const next = i + 1 < changes.length ? changes[i + 1] : null;
    const curS = at(cur.t);
    // The last line, or one the watcher did not follow in time: nothing after it is known.
    if (!next || at(next.t) - curS > maxGap) continue;
    const continued = prev !== null && prev.front === 1 && curS - at(prev.t) <= maxGap;
    const start = continued ? curS - FRAME_LEAD_SECONDS : curS + HIDE_AFTER_SECONDS;
    const end = next.front === 0 ? at(next.t) - HIDE_BEFORE_SECONDS : at(next.t) - FRAME_LEAD_SECONDS;
    const clampedFrom = round(Math.max(0, start));
    const clampedTo = round(Math.min(durationSeconds, end));
    if (clampedTo <= clampedFrom) continue;
    const last = confirmed.at(-1);
    if (last && clampedFrom <= last.to) last.to = Math.max(last.to, clampedTo);
    else confirmed.push({ from: clampedFrom, to: clampedTo });
  }

  // Invert confirmed intervals within [0, durationSeconds] to obtain hidden/blackout spans.
  const endAll = round(durationSeconds);
  const hidden: VideoSpan[] = [];
  let cursor = 0;
  for (const ok of confirmed) {
    if (ok.from > cursor) hidden.push({ from: cursor, to: ok.from });
    cursor = Math.max(cursor, ok.to);
  }
  if (cursor < endAll) hidden.push({ from: cursor, to: endAll });
  return hidden;
}

/**
 * Why a game has no masked track when no moment of it was confirmed in front:
 * a track black from start to end shows nothing and is not written or sent;
 * the game's data files still leave (decision of 2026-11-29,
 * doc/RECORDING_UPLOAD.md). A track black only while League was not in front
 * is sent as it is.
 */
export const NEVER_IN_FRONT = "League was never confirmed in front during the recording";

/** Whether `hidden` (notInFrontSpans) covers the whole video: nothing was confirmed in front. */
export function nothingConfirmed(hidden: readonly VideoSpan[], durationSeconds: number) {
  const black = hidden.reduce((sum, s) => sum + Math.max(0, Math.min(s.to, durationSeconds) - Math.max(s.from, 0)), 0);
  return black >= durationSeconds - 0.001;
}

type Spawn = typeof spawn;

/** Starts logging one game's changes into `dir`; stop() ends it. Null outside Windows. */
export function watchGameFront(
  root: string,
  dir: string,
  options: {
    spawn?: Spawn;
    platform?: NodeJS.Platform;
    log?: (text: string) => void;
    /** Each line as it is read: the masked track recorded in game follows it (capture.ts setFront). */
    onChange?: (front: boolean) => void;
    /** How often the window is looked at (ms): 1000 for the log alone, 100 when the track follows it. */
    everyMs?: number;
    /** The longest wait between two lines while nothing changes (ms); game-front.ps1's own 5 s without. */
    heartbeatMs?: number;
  } = {},
): { stop: () => void } | null {
  if ((options.platform ?? process.platform) !== "win32") return null;
  const child = startProcess(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "scripts/companion/game-front.ps1"), ...(options.everyMs ? ["-EveryMs", String(options.everyMs)] : []), ...(options.heartbeatMs ? ["-HeartbeatMs", String(options.heartbeatMs)] : [])],
    { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    options.spawn,
  );
  let rest = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    const lines = (rest + chunk.toString("utf8")).split(/\r?\n/);
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const change = parseFrontLine(line);
      if (!change) continue;
      options.onChange?.(change.front === 1);
      try {
        appendFileSync(path.join(dir, GAME_FRONT_FILE), `${JSON.stringify(change)}\n`);
      } catch {}
    }
  });
  // The log is a help to the analysis, never a condition of recording.
  child.on("error", (error) => options.log?.(`Could not watch the game window: ${error.message}`));
  return {
    stop: () => {
      try {
        child.kill();
      } catch {}
    },
  };
}
