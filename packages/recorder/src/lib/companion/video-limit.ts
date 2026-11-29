import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkDecodes } from "./capture";
import { run } from "./process";
import { defaultVideoLimit } from "./video-limit-default";

// How many games keep their full video (decided 2026-10-26: no cloud, and a
// game's video is 0.4 to 0.9 GB; in the installed app the 20 latest by
// default, video-limit-default.ts). Older analysed games lose their full
// video, but only once their kept track is written and decodes to the end:
// the whole frame at two frames a second (AGENTS: preserve pixel evidence
// before pruning raw video). The whole frame, not masked.mp4's surfaces: it
// holds every surface any reader may read (death timers, Tab scoreboard)
// whatever the screen's shape, interface scale or minimap side (chosen
// 2026-10-27; masked.mp4 loses the death timers above the ally portraits).
// Paired analysis of five 1080p games, track against full video: death
// timers identical, positions the same on 98.4-98.9% of sightings (79% on
// one), risk AUCs within 0.01 on four and up to 0.04 apart on one
// (.data/runs/claude/2026-10-27-kept-track). It stays on the PC, like the
// video. Their minimap analysis, Riot data and live samples stay too, so
// their review still works. With "all my games" nothing is ever deleted.

/** The player's choice, in .data/companion; without one, video-limit-default.ts. */
export const VIDEO_LIMIT_FILE = "video-limit.json";
export const VIDEO_LIMIT_CHOICES = [10, 20, 50] as const;
/** The track kept in place of the video, with its kept.json (kept-0.1). */
export const KEPT_FILE = "kept.mp4";
/** kept-0.2: the frames of the analysis every 0.5 s (kept-0.1: one a second, 2026-10-27). */
const KEPT_VERSION = "kept-0.2";
const KEPT_FPS = 2;
/** Taller screens are brought to 1080 px high, as the readers measure them. */
const KEPT_HEIGHT = 1080;
/**
 * About 8.5 MB a minute of 1080p game. crf 25 and 28 (6.5 and 4.5 MB) read a
 * death timer that is not there on one of the five games (2026-10-27).
 */
const KEPT_CRF = 23;
/**
 * In a recording whose video stays beyond the limit: why (its kind) and when
 * it was checked, written at each pass for the card (review of PR 497).
 */
export const VIDEO_KEPT_FILE = "video-kept.json";
export const KEPT_KINDS = ["segments", "no-screen", "minimap-only", "track-failed"] as const;
export type KeptKind = (typeof KEPT_KINDS)[number];

/**
 * ffmpeg arguments for the kept track: the whole frame through the
 * analysis' own sampler (fps=2, every 0.5 s: video.ts), even-sized.
 */
export function keptTrackArgs(input: string, output: string, height: number) {
  const size = height > KEPT_HEIGHT ? `scale=-2:${KEPT_HEIGHT}:flags=area` : "scale=trunc(iw/2)*2:trunc(ih/2)*2";
  return [
    "-v", "error", "-y", "-i", input,
    "-vf", `fps=${KEPT_FPS},${size},format=yuv420p`,
    "-an", "-r", String(KEPT_FPS), "-c:v", "libx264", "-preset", "veryfast", "-crf", String(KEPT_CRF), "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    output,
  ];
}

/** A recording's full video: screen.mp4 and its capture segments, never a 1 or 2 fps track. */
export const isFullVideo = (name: string) => /^screen(-\d+)?\.(mp4|mkv)$/i.test(name);

export type RecordingVideo = { id: string; bytes: number; analysed: boolean };

/**
 * The recordings that may lose their video, oldest first: those with a video
 * beyond the `keep` latest (folder names start with the start time). A
 * recording being recorded or analysed, or not analysed yet, keeps its video.
 */
export function videosToFree(recordings: RecordingVideo[], keep: number, busy: ReadonlySet<string>): RecordingVideo[] {
  return recordings
    .filter((r) => r.bytes > 0)
    .sort((a, b) => b.id.localeCompare(a.id))
    .slice(keep)
    .filter((r) => r.analysed && !busy.has(r.id))
    .reverse();
}

/** How many latest games keep their video, or null (all of them). */
export function readVideoLimit(companionDir: string, env: Record<string, string | undefined> = process.env): number | null {
  try {
    const games = (JSON.parse(readFileSync(path.join(companionDir, VIDEO_LIMIT_FILE), "utf8")) as { games?: unknown }).games;
    if (games === null) return null;
    return typeof games === "number" && Number.isInteger(games) && games > 0 ? games : defaultVideoLimit(env);
  } catch {
    return defaultVideoLimit(env);
  }
}

export function writeVideoLimit(companionDir: string, games: number | null) {
  mkdirSync(companionDir, { recursive: true });
  writeFileSync(path.join(companionDir, VIDEO_LIMIT_FILE), `${JSON.stringify({ games })}\n`);
}

/**
 * Every recording folder's full video size, and whether its minimap analysis
 * is done. Imported replays (scripts/desktop/replay-import.ts, with the
 * replay's capture.json, which the recorder never writes) are left out: they
 * neither count nor lose their video.
 */
export function recordingVideos(liveDir: string): RecordingVideo[] {
  let entries: string[];
  try {
    entries = readdirSync(liveDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  return entries.filter((id) => !existsSync(path.join(liveDir, id, "capture.json"))).map((id) => {
    const dir = path.join(liveDir, id);
    let bytes = 0;
    for (const name of readdirSync(dir).filter(isFullVideo)) {
      try {
        bytes += statSync(path.join(dir, name)).size;
      } catch {}
    }
    return { id, bytes, analysed: existsSync(path.join(dir, "map.json")) };
  });
}

type ScreenSidecar = { file?: string; width?: number; height?: number; durationSeconds?: number; area?: unknown };

/**
 * The kept track decodes without an error up to its last frame, and is as
 * long as the recording, two seconds either way. Its last frame starts one
 * frame (1 s) before its end; half a second more is allowed for timestamps,
 * never a missing tail.
 */
export function keptTrackComplete(check: { code: number | null; decoded: number | null; duration: number | null }, durationSeconds: number) {
  const { code, decoded, duration } = check;
  return (
    code === 0 &&
    decoded !== null &&
    duration !== null &&
    decoded + 1 / KEPT_FPS + 0.5 >= duration &&
    Math.abs(duration - durationSeconds) <= 2
  );
}

/** The kept track is there, written as this version writes it (its kept.json), and complete. */
async function keptTrackReady(ffmpeg: string, dir: string, durationSeconds: number, signal?: AbortSignal) {
  let version: unknown;
  try {
    version = (JSON.parse(readFileSync(path.join(dir, KEPT_FILE.replace(/\.mp4$/, ".json")), "utf8")) as { version?: unknown }).version;
  } catch {
    return false;
  }
  if (version !== KEPT_VERSION || !existsSync(path.join(dir, KEPT_FILE))) return false;
  return keptTrackComplete(await checkDecodes(ffmpeg, path.join(dir, KEPT_FILE), signal), durationSeconds);
}

type KeepTrackResult = { ok: true } | { ok: false; kind: KeptKind; reason: string } | { ok: false; kind: "stopped"; reason: string };

/**
 * Makes sure a recording has a complete kept track, writing it from its
 * single full-screen video when needed; otherwise says why its video stays.
 * `signal` stops its ffmpeg runs: the call then rejects, or answers not ok.
 */
export async function keepTrack(ffmpeg: string, dir: string, signal?: AbortSignal): Promise<KeepTrackResult> {
  let screen: ScreenSidecar;
  try {
    screen = JSON.parse(readFileSync(path.join(dir, "screen.json"), "utf8")) as ScreenSidecar;
  } catch {
    return { ok: false, kind: "no-screen", reason: "no screen.json" };
  }
  const { file, width, height, durationSeconds } = screen;
  if (!file || !width || !height || !durationSeconds) return { ok: false, kind: "no-screen", reason: "screen.json lacks the video's size or length" };
  if (screen.area) return { ok: false, kind: "minimap-only", reason: "a minimap-only recording" };
  const videos = readdirSync(dir).filter(isFullVideo);
  if (videos.length !== 1 || videos[0] !== file) return { ok: false, kind: "segments", reason: "several capture segments" };
  if (await keptTrackReady(ffmpeg, dir, durationSeconds, signal)) return { ok: true };
  // Below normal priority (process.ts), a minute or two for a 30-minute game.
  const written = await run(ffmpeg, keptTrackArgs(path.join(dir, file), path.join(dir, KEPT_FILE), height), { timeoutMs: 60 * 60_000, signal });
  if (signal?.aborted) return { ok: false, kind: "stopped", reason: "stopped" };
  if (written.code !== 0)
    return { ok: false, kind: "track-failed", reason: `${KEPT_FILE} not written: ffmpeg exited ${written.code}: ${written.stderr.trim().slice(-200)}` };
  // What the track holds, for whoever reads it without the recording.
  writeFileSync(
    path.join(dir, KEPT_FILE.replace(/\.mp4$/, ".json")),
    `${JSON.stringify({ version: KEPT_VERSION, fps: KEPT_FPS, crf: KEPT_CRF, height: Math.min(height, KEPT_HEIGHT), source: { width, height } }, null, 2)}\n`,
  );
  return (await keptTrackReady(ffmpeg, dir, durationSeconds, signal))
    ? { ok: true }
    : { ok: false, kind: "track-failed", reason: `${KEPT_FILE} does not decode to the end of the recording` };
}

/**
 * How many games beyond the limit keep their video, by kind: among
 * `recordings` (recordingVideos), the analysed ones the limit would free
 * whose last pass wrote a video-kept.json. None when every game keeps its
 * video.
 */
export function keptVideos(liveDir: string, recordings: RecordingVideo[], limit: number | null): Partial<Record<KeptKind, number>> {
  const counts: Partial<Record<KeptKind, number>> = {};
  if (limit === null) return counts;
  for (const { id } of videosToFree(recordings, limit, new Set())) {
    try {
      const kind = (JSON.parse(readFileSync(path.join(liveDir, id, VIDEO_KEPT_FILE), "utf8")) as { kind?: unknown }).kind;
      if ((KEPT_KINDS as readonly unknown[]).includes(kind)) counts[kind as KeptKind] = (counts[kind as KeptKind] ?? 0) + 1;
    } catch {}
  }
  return counts;
}

export type VideoLimitResult = { freedBytes: number; freed: string[]; kept: { id: string; kind: KeptKind; reason: string }[]; deferred: boolean };

/**
 * Deletes the full videos of the games beyond the latest ones the player
 * keeps, oldest first, each once its kept track is complete; each folder
 * keeps a pruned.json saying when and why. A game starting (`playing`, polled
 * every `pollMs`) or `signal` (the recorder stopping) kills the kept track's
 * ffmpeg runs and ends the run. `busy` is asked again before each deletion.
 */
export async function applyVideoLimit(options: {
  liveDir: string;
  companionDir: string;
  busy: () => ReadonlySet<string>;
  ffmpeg: string;
  playing: () => boolean;
  now?: () => Date;
  pollMs?: number;
  signal?: AbortSignal;
  unlink?: (file: string) => void;
  /** Called once for each game whose videos were deleted, for copies kept elsewhere (the POV chain's folder). */
  onFreed?: (recordingId: string) => void;
}): Promise<VideoLimitResult> {
  const result: VideoLimitResult = { freedBytes: 0, freed: [], kept: [], deferred: false };
  // The saved limit, the videos on disk and the busy recordings, read again
  // before each video: writing a kept track takes a minute or two, and the
  // player may change the limit or ask for a new analysis meanwhile.
  const limitFor = (id: string) => {
    const games = readVideoLimit(options.companionDir);
    return games !== null && videosToFree(recordingVideos(options.liveDir), games, options.busy()).some((r) => r.id === id) ? games : null;
  };
  const first = readVideoLimit(options.companionDir);
  if (first === null) return result;
  for (const recording of videosToFree(recordingVideos(options.liveDir), first, options.busy())) {
    if (limitFor(recording.id) === null) continue;
    if (options.playing() || options.signal?.aborted) {
      result.deferred = true;
      break;
    }
    const dir = path.join(options.liveDir, recording.id);
    // Writing and checking the track take the CPU: a game starting stops them at once.
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    const watch = setInterval(() => options.playing() && stop.abort(), options.pollMs ?? 1000);
    let masked: KeepTrackResult;
    try {
      masked = await keepTrack(options.ffmpeg, dir, signal);
    } catch (error) {
      // A damaged video keeps its video and lets the next ones go on.
      masked = signal.aborted
        ? { ok: false, kind: "stopped", reason: "stopped" }
        : { ok: false, kind: "track-failed", reason: `${KEPT_FILE} not written: ${(error as Error).message}` };
    } finally {
      clearInterval(watch);
    }
    if (signal.aborted || (!masked.ok && masked.kind === "stopped")) {
      result.deferred = true;
      break;
    }
    if (!masked.ok) {
      result.kept.push({ id: recording.id, kind: masked.kind, reason: masked.reason });
      writeFileSync(
        path.join(dir, VIDEO_KEPT_FILE),
        `${JSON.stringify({ checkedAt: (options.now?.() ?? new Date()).toISOString(), kind: masked.kind, reason: masked.reason }, null, 2)}\n`,
      );
      continue;
    }
    const games = limitFor(recording.id);
    if (games === null) continue;
    // Only the files really deleted count: one another program holds open
    // stays, and its recording is tried again at the next pass.
    const videos: string[] = [];
    let bytes = 0;
    for (const name of readdirSync(dir).filter(isFullVideo)) {
      const file = path.join(dir, name);
      try {
        const size = statSync(file).size;
        (options.unlink ?? unlinkSync)(file);
        videos.push(name);
        bytes += size;
      } catch {}
    }
    if (!videos.length) continue;
    result.freedBytes += bytes;
    result.freed.push(recording.id);
    writeFileSync(
      path.join(dir, "pruned.json"),
      `${JSON.stringify({ prunedAt: (options.now?.() ?? new Date()).toISOString(), reason: "video-limit", limitGames: games, videos, bytes, kept: KEPT_FILE }, null, 2)}\n`,
    );
    rmSync(path.join(dir, VIDEO_KEPT_FILE), { force: true });
    // A hook that fails never stops the limit for the next games.
    try {
      options.onFreed?.(recording.id);
    } catch {}
  }
  return result;
}
