// The interface settings of the player's game, read from League's game.cfg
// when a game starts and again when it ends, and kept in the session as
// hud.json. They tell the analysis where to look first: the minimap's size
// and corner, the interface scale, the side of the team frames. The pixels
// stay the truth (product rules, 2026-10-21): a setting changed during the
// game reaches game.cfg only when the game closes, and the analysis still
// searches the screen. Read only; the recorder never writes game.cfg.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { sessionDirStartMs } from "../live/compact";
import { leagueInstallDir } from "./league-install";

export const HUD_FILE = "hud.json";
export const HUD_VERSION = "hud-settings-0.1";

/** [General] keys kept with the [HUD] section: the game's screen. */
const GENERAL_KEYS = ["Width", "Height", "WindowMode"] as const;

export function gameCfgPath(installDir = leagueInstallDir()) {
  return join(installDir, "Config", "game.cfg");
}

/** Every `key=value` under `[section]` of game.cfg, values as written. */
export function gameCfgSection(cfg: string, section: string): Record<string, string> {
  const values: Record<string, string> = {};
  let inside = false;
  for (const raw of cfg.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inside = line === `[${section}]`;
      continue;
    }
    const eq = line.indexOf("=");
    if (inside && eq > 0) values[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return values;
}

const snapshotSchema = z.object({
  readAt: z.string(),
  // When game.cfg was last written: an end snapshot older than the game's
  // exit still holds the settings the game started with.
  modifiedAt: z.string(),
  hud: z.record(z.string(), z.string()),
  general: z.record(z.string(), z.string()),
});
export type HudSnapshot = z.infer<typeof snapshotSchema>;

export const hudSettingsSchema = z.object({
  version: z.literal(HUD_VERSION),
  file: z.string(),
  start: snapshotSchema.nullable(),
  end: snapshotSchema.nullable(),
});
export type HudSettings = z.infer<typeof hudSettingsSchema>;

/** The [HUD] section and the screen keys of game.cfg, or null when unreadable. */
export function readHudSnapshot(file = gameCfgPath(), now = new Date()): HudSnapshot | null {
  let cfg: string, modified: Date;
  try {
    cfg = readFileSync(file, "utf8");
    modified = statSync(file).mtime;
  } catch {
    return null;
  }
  const hud = gameCfgSection(cfg, "HUD");
  if (!Object.keys(hud).length) return null;
  const all = gameCfgSection(cfg, "General");
  const general = Object.fromEntries(
    GENERAL_KEYS.filter((key) => key in all).map((key) => [key, all[key]]),
  );
  return { readAt: now.toISOString(), modifiedAt: modified.toISOString(), hud, general };
}

export function readHudSettings(dir: string): HudSettings | null {
  const file = join(dir, HUD_FILE);
  if (!existsSync(file)) return null;
  try {
    return hudSettingsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/**
 * Adds this phase's snapshot to the session's hud.json (atomic rename).
 * Returns the snapshot, or null when game.cfg could not be read.
 * `writtenWithin` (ms): keep the snapshot only when game.cfg was last written
 * in that window; otherwise hud.json is left as it was and null returned. The
 * end snapshot uses it (gameEndWindow), so that settings written before the
 * game closed, or by a later game, are never filed as this game's end.
 */
export function recordHudSettings(
  dir: string,
  phase: "start" | "end",
  options: { file?: string; now?: Date; writtenWithin?: { from: number; to: number } } = {},
): HudSnapshot | null {
  const file = options.file ?? gameCfgPath();
  const snapshot = readHudSnapshot(file, options.now);
  const window = options.writtenWithin;
  if (window) {
    const written = snapshot ? Date.parse(snapshot.modifiedAt) : NaN;
    if (!(written >= window.from && written < window.to)) return null;
  }
  const settings: HudSettings = readHudSettings(dir) ?? {
    version: HUD_VERSION,
    file,
    start: null,
    end: null,
  };
  settings[phase] = snapshot;
  const target = join(dir, HUD_FILE);
  writeFileSync(`${target}.tmp`, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(`${target}.tmp`, target);
  return snapshot;
}

/**
 * game.cfg written this long after the game's end is still that game's: the
 * next game cannot launch (and rewrite it) sooner, with the end screen, a
 * queue and champion select first. Tonight's games wrote it 2 s after their
 * end (2026-10-21). A player who stays longer on the end screen gets a null.
 */
export const HUD_END_WINDOW_MS = 3 * 60_000;

/** Wall-clock slack before the GameEnd event's own second (sample clock vs game clock). */
const GAME_END_SLACK_MS = 5_000;

type EndSample = { t: number; gameTime: number; events: readonly { name: string; time: number }[] };

/**
 * When game.cfg's last write is this game's end settings: the game writes
 * the file when it closes, after its end. From the GameEnd event's own second
 * on the wall clock (the poll that reports it can come after the write) for
 * HUD_END_WINDOW_MS. A write before is the starting settings, after is a
 * later game's (recorded or not, a Practice Tool too). Null when the samples
 * never saw the game end.
 */
export function gameEndWindow(samples: readonly EndSample[]): { from: number; to: number } | null {
  const sample = samples.find((s) => s.events.some((e) => e.name === "GameEnd"));
  const event = sample?.events.find((e) => e.name === "GameEnd");
  if (!sample || !event) return null;
  const from = sample.t - Math.max(0, sample.gameTime - event.time) * 1000 - GAME_END_SLACK_MS;
  return { from, to: from + HUD_END_WINDOW_MS };
}

/** gameEndWindow for a session finished after a crash, also ended by the next recorded session's start. */
export function recoveredHudWindow(
  session: string,
  samples: readonly EndSample[],
  sessions: readonly string[],
): { from: number; to: number } | null {
  const window = gameEndWindow(samples);
  const start = sessionDirStartMs(session);
  if (!window || start === null) return null;
  const later = sessions
    .map(sessionDirStartMs)
    .filter((t): t is number => t !== null && t > start);
  return { from: window.from, to: Math.min(window.to, ...later) };
}

/**
 * The side the settings put the minimap on, when both snapshots that exist
 * agree; null without a snapshot or when it changed during the game.
 */
export function minimapSideSetting(settings: HudSettings | null): "LEFT" | "RIGHT" | null {
  const sides = [settings?.start, settings?.end]
    .map((s) => s?.hud.FlipMiniMap)
    .filter((v): v is string => v !== undefined)
    .map((v) => (Number(v) === 1 ? "LEFT" : "RIGHT"));
  return sides.length && sides.every((s) => s === sides[0]) ? sides[0] : null;
}

/**
 * Whether the minimap draws the jungle camps' clocks (MinimapEnableAllTimers):
 * ON or OFF when the snapshots that exist agree, CHANGED when they differ,
 * null without one. Testers' games (2026-11-03, a frame at 70% of each): at 1
 * the jungle camps carry clocks (10 games), at 0 only the river pits' timers
 * show (9 games).
 */
export function campClocksSetting(settings: HudSettings | null): "ON" | "OFF" | "CHANGED" | null {
  const values = [settings?.start, settings?.end]
    .map((s) => s?.hud.MinimapEnableAllTimers)
    .filter((v): v is string => v !== undefined)
    .map((v) => Number(v) === 1);
  if (!values.length) return null;
  return values.every((v) => v === values[0]) ? (values[0] ? "ON" : "OFF") : "CHANGED";
}

/**
 * The interface scale (GlobalScale, 0 to 1) of a game: the larger of the two
 * snapshots, as a scale changed during the game reaches game.cfg only at its
 * end; null without one.
 */
export function hudGlobalScale(settings: HudSettings | null): number | null {
  const scales = [settings?.start, settings?.end]
    .map((s) => Number(s?.hud.GlobalScale))
    .filter((v) => Number.isFinite(v) && v >= 0);
  return scales.length ? Math.max(...scales) : null;
}

/**
 * Whether a snapshot puts the allies' frames on the left (ShowTeamFramesOnLeft)
 * rather than in the row above the minimap; false without one (the default).
 */
export function teamFramesOnLeftSetting(settings: HudSettings | null): boolean {
  return [settings?.start, settings?.end].some((s) => Number(s?.hud.ShowTeamFramesOnLeft) === 1);
}

/** One line for the log: the settings that move the HUD. */
export function describeHudSnapshot(snapshot: HudSnapshot) {
  const { hud, general } = snapshot;
  const parts = [
    `minimap scale ${hud.MinimapScale ?? "?"}`,
    `HUD scale ${hud.GlobalScale ?? "?"}`,
    Number(hud.FlipMiniMap) === 1 ? "minimap on the left" : null,
    Number(hud.ShowTeamFramesOnLeft) === 1 ? "team frames on the left" : null,
    general.Width && general.Height ? `${general.Width}x${general.Height}` : null,
  ];
  return parts.filter(Boolean).join(", ");
}
