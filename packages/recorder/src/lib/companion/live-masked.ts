// The masked track recorded during the game (doc/SERVER_ANALYSIS.md, "Next",
// 2026-11-11): the same surfaces as masked.mp4, two frames a second,
// written by the capture's own ffmpeg as the light analysis track's masked
// variant, so the track is ready when the game ends. The minimap's place comes
// from the latest game with the same screen and minimap settings (on 27 own
// games with one setting it was within 2 px), and is checked on the track
// after the game. For now it is written beside masked.mp4 (masked.live.mp4),
// to compare the server's analyses of both before it replaces it.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FRONT_DELAY_SECONDS, type AnalysisTrackProfile } from "./analysis-track";
import type { CaptureArea } from "./encoder";
import { parseDuration } from "./ffmpeg-output";
import { FOREGROUND_RULE } from "./game-front";
import type { HudSnapshot } from "./hud-settings";
import { evenRegion, keptRegions, MASKED_FPS, MASKED_SIZE, recordedMinimap } from "./masked-screen";
import { REFERENCE, screenFit } from "./screen-fit";

/** 0.2: black as soon as League is not confirmed in front, a silent watcher included (analysis-track.ts). */
export const LIVE_MASKED_VERSION = "masked-live-0.2";
/** 0.2's pictures without any loss (analysis-track.ts noLoss). */
export const LIVE_NO_LOSS_VERSION = "masked-live-0.3";
export const LIVE_MASKED_FILE = "masked.live.mp4";

/**
 * What fixes the minimap's place: the game's resolution and its minimap
 * settings (hud.json). Not the window mode: full screen and borderless put it
 * at the same place.
 */
export function minimapKey(hud: Pick<HudSnapshot, "hud" | "general"> | null): string | null {
  if (!hud?.general.Width || !hud.general.Height || !hud.hud.MinimapScale) return null;
  return [hud.general.Width, hud.general.Height, Number(hud.hud.MinimapScale).toFixed(4), hud.hud.FlipMiniMap ?? "0"].join("|");
}

type Json = Record<string, unknown>;
const readJson = (file: string): Json | null => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Json;
  } catch {
    return null;
  }
};

/** Full screen (WindowMode 0) or borderless (2): the game covers the screen. Windowed (1) or unknown: not known to. */
const fillsScreen = (hud: Pick<HudSnapshot, "general"> | null) => ["0", "2"].includes(String(hud?.general.WindowMode));

/**
 * The live track's profile: the minimap (1920×1080 pixels) and the screen of
 * the latest game in `liveDir` with the same minimap key, from its masked.json
 * and screen.json; null without one (that game's track is then made after it).
 */
export function knownProfile(liveDir: string, hud: Pick<HudSnapshot, "hud" | "general"> | null, except?: string): (AnalysisTrackProfile & { from: string }) | null {
  const key = minimapKey(hud);
  // A window can sit anywhere on the screen: its track could keep other pixels
  // than the game's surfaces, and it may be sent during the game. Made after.
  if (!key || !fillsScreen(hud) || !existsSync(liveDir)) return null;
  const sessions = readdirSync(liveDir).filter((name) => name !== except && /^\d{4}-\d\d-\d\dT/.test(name)).sort().reverse();
  for (const session of sessions) {
    const dir = path.join(liveDir, session);
    const masked = readJson(path.join(dir, "masked.json"));
    const screen = readJson(path.join(dir, "screen.json"));
    const settings = readJson(path.join(dir, "hud.json")) as { start?: HudSnapshot | null; end?: HudSnapshot | null } | null;
    if (!masked || !screen || !settings || !String(masked.version).startsWith("masked-")) continue;
    const theirs = settings.start ?? settings.end ?? null;
    if (minimapKey(theirs) !== key || !fillsScreen(theirs)) continue;
    const minimap = masked.minimap as CaptureArea | undefined;
    const source = { width: Number(screen.width), height: Number(screen.height) };
    // A 5:4 to 16:10 screen (relayout) has no live track yet: its masked track is made after the game.
    if (!minimap || !source.width || !source.height || !["keep", "scale"].includes(screenFit(source).kind)) continue;
    return { source, minimap: { x: minimap.x, y: minimap.y, width: minimap.width, height: minimap.height }, from: session };
  }
  return null;
}

/** The live track's masked.json: what it keeps, where, at which rate. */
export function liveMaskedJson(profile: AnalysisTrackProfile & { from?: string }, globalScale: number | null) {
  return { version: profile.noLoss ? LIVE_NO_LOSS_VERSION : LIVE_MASKED_VERSION, fps: MASKED_FPS, ...REFERENCE, source: profile.source, globalScale, minimap: profile.minimap, regions: liveRegions(profile, globalScale), foregroundRule: FOREGROUND_RULE, profileFrom: profile.from ?? null };
}

/** The surfaces the live track keeps: masked.mp4's own, at the game's interface scale. */
export function liveRegions(profile: AnalysisTrackProfile, globalScale: number | null) {
  const kept = keptRegions(MASKED_SIZE, profile.minimap, globalScale)!;
  return profile.noLoss ? kept.map(evenRegion) : kept;
}

const run = (ffmpeg: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpeg, args, { windowsHide: true });
    let error = "";
    child.stderr.on("data", (chunk: Buffer) => (error += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${error.trim().slice(-300)}`))));
  });

/** A video's length from ffmpeg's banner (no output: ffmpeg exits 1 after printing it). */
const videoSeconds = (ffmpeg: string, file: string) =>
  new Promise<number | null>((resolve) => {
    const child = spawn(ffmpeg, ["-hide_banner", "-i", file], { windowsHide: true });
    let banner = "";
    child.stderr.on("data", (chunk: Buffer) => (banner += chunk));
    child.on("error", () => resolve(null));
    child.on("close", () => resolve(parseDuration(banner)));
  });

/** Seconds the live track may end before the recording: its last frame (0.5 s), the timestamps, as the kept track's, and the delay before its black box (analysis-track.ts). */
const SHORT_BY = 2 + FRONT_DELAY_SECONDS;

/**
 * After the game: a single capture segment's live track, as long as the
 * recording, whose minimap is found where the profile put it (2 px), becomes
 * masked.live.mp4 with its masked.live.json. Anything else is dropped, with
 * the reason. A capture that went on without its track branch after an
 * interruption leaves one segment that stops early: its length says so.
 */
export async function finishLiveMasked(options: {
  ffmpeg: string;
  dir: string;
  /** The segments' live track files, in order. */
  files: string[];
  profile: AnalysisTrackProfile & { from?: string };
  globalScale: number | null;
  durationSeconds: number;
}): Promise<{ written: string } | { dropped: string }> {
  const { ffmpeg, dir, files, profile, globalScale, durationSeconds } = options;
  const drop = (why: string) => {
    for (const file of files) rmSync(path.join(dir, file), { force: true });
    return { dropped: why };
  };
  if (files.length !== 1) return drop(`${files.length} capture segments`);
  const segment = path.join(dir, files[0]);
  if (!existsSync(segment)) return drop("no live track written");
  const output = path.join(dir, LIVE_MASKED_FILE);
  await run(ffmpeg, ["-v", "error", "-y", "-i", segment, "-map", "0:v:0", "-c", "copy", "-movflags", "+faststart", `${output}.part.mp4`]);
  renameSync(`${output}.part.mp4`, output);
  rmSync(segment, { force: true });
  const seconds = await videoSeconds(ffmpeg, output);
  if (seconds === null || seconds < durationSeconds - SHORT_BY) {
    rmSync(output, { force: true });
    return { dropped: seconds === null ? "the live track's length could not be read" : `the live track stops at ${seconds.toFixed(1)} s of a ${durationSeconds.toFixed(1)} s recording` };
  }
  const found = await recordedMinimap(ffmpeg, output, durationSeconds).catch(() => null);
  const m = profile.minimap;
  if (!found || Math.abs(found.x - m.x) > 2 || Math.abs(found.y - m.y) > 2 || Math.abs(found.width - m.width) > 2) {
    rmSync(output, { force: true });
    return { dropped: found ? `minimap found at ${found.x},${found.y} (${found.width} px), not where the profile put it` : "minimap not found on the live track" };
  }
  writeFileSync(
    output.replace(/\.mp4$/, ".json"),
    `${JSON.stringify(liveMaskedJson(profile, globalScale), null, 2)}\n`,
  );
  return { written: LIVE_MASKED_FILE };
}
