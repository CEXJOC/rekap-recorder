import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ffmpegPath from "ffmpeg-static";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { minimapReference } from "../map/perception/locate";
import { blank, decodePng, rasterPng, resample, toRaster, type Raster } from "../map/perception/raster";
import { DEFAULT_VIDEO_LIMIT, DEFAULT_VIDEO_LIMIT_ENV } from "./video-limit-default";
import {
  applyVideoLimit,
  isFullVideo,
  KEPT_FILE,
  keepTrack,
  keptTrackComplete,
  keptVideos,
  readVideoLimit,
  recordingVideos,
  videosToFree,
  writeVideoLimit,
} from "./video-limit";

const MB = 1024 ** 2;
const ffmpeg = ffmpegPath as unknown as string;
const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rekap-video-limit-"));
  folders.push(dir);
  return { live: path.join(dir, "live"), companion: path.join(dir, "companion") };
};

it("offers the oldest analysed videos beyond the latest games kept, never a busy or unanalysed one", () => {
  const games = [
    { id: "2026-10-22T10-00-00Z-Lux", bytes: 700 * MB, analysed: true },
    { id: "2026-10-20T10-00-00Z-Ahri", bytes: 700 * MB, analysed: true },
    { id: "2026-10-21T10-00-00Z-Zoe", bytes: 700 * MB, analysed: false },
    { id: "2026-10-23T10-00-00Z-Jinx", bytes: 700 * MB, analysed: true },
    // Its video is already deleted: it takes no place among the latest.
    { id: "2026-10-24T10-00-00Z-Ezreal", bytes: 0, analysed: true },
  ];
  const ids = (keep: number, busy: string[] = []) => videosToFree(games, keep, new Set(busy)).map((g) => g.id);
  // Jinx and Lux keep theirs; Zoe is not analysed yet.
  expect(ids(2)).toEqual(["2026-10-20T10-00-00Z-Ahri"]);
  expect(ids(1)).toEqual(["2026-10-20T10-00-00Z-Ahri", "2026-10-22T10-00-00Z-Lux"]);
  // The game being analysed keeps its video.
  expect(ids(1, ["2026-10-20T10-00-00Z-Ahri"])).toEqual(["2026-10-22T10-00-00Z-Lux"]);
  expect(ids(DEFAULT_VIDEO_LIMIT)).toEqual([]);
});

it("keeps the installed app's 20 latest games until the player chooses, and every game from a checkout", () => {
  const { companion } = temp();
  const installed = { [DEFAULT_VIDEO_LIMIT_ENV]: String(DEFAULT_VIDEO_LIMIT) };
  expect(readVideoLimit(companion, installed)).toBe(20);
  // A checkout's recorder, as on the collector PCs: nothing is deleted.
  expect(readVideoLimit(companion, {})).toBeNull();
  writeVideoLimit(companion, 10);
  expect(readVideoLimit(companion, installed)).toBe(10);
  expect(readVideoLimit(companion, {})).toBe(10);
  writeVideoLimit(companion, null);
  expect(readVideoLimit(companion, installed)).toBeNull();
  writeFileSync(path.join(companion, "video-limit.json"), "{ broken");
  expect(readVideoLimit(companion, installed)).toBe(20);
  expect(readVideoLimit(companion, {})).toBeNull();
});

it("takes a kept track for the video only when it decodes without an error up to its last frame", () => {
  // A 20-minute recording: the 1 fps track's last frame starts at 1,199 s.
  expect(keptTrackComplete({ code: 0, decoded: 1199, duration: 1200 }, 1200.4)).toBe(true);
  // A damaged tail behind an intact duration header (Codex, PR 497).
  expect(keptTrackComplete({ code: 0, decoded: 1150, duration: 1200 }, 1200)).toBe(false);
  expect(keptTrackComplete({ code: 1, decoded: 1199, duration: 1200 }, 1200)).toBe(false);
  // Another recording's track, or one cut short.
  expect(keptTrackComplete({ code: 0, decoded: 899, duration: 900 }, 1200)).toBe(false);
  expect(keptTrackComplete({ code: 0, decoded: null, duration: 1200 }, 1200)).toBe(false);
});

it("counts capture segments as the video, never a 1 fps or analysis track", () => {
  expect(["screen.mp4", "screen.mkv", "screen-2.mkv", "screen.analysis.mkv", "masked.mp4", "minimap.mp4"].map(isFullVideo)).toEqual([
    true,
    true,
    true,
    false,
    false,
    false,
  ]);
});

it("leaves imported replays out of the games counted", () => {
  const { live } = temp();
  for (const id of ["2026-10-20T10-00-00Z-Ahri", "replay-EUW1_1-abcdef123456"]) {
    mkdirSync(path.join(live, id), { recursive: true });
    writeFileSync(path.join(live, id, "screen.mp4"), "video");
  }
  writeFileSync(path.join(live, "replay-EUW1_1-abcdef123456", "capture.json"), "{}");
  expect(recordingVideos(live).map((r) => r.id)).toEqual(["2026-10-20T10-00-00Z-Ahri"]);
});

// Each variant of the test video is encoded once, then copied into each test's folder.
let encodes = "";
const encoded = new Map<boolean, string>();
beforeAll(() => {
  encodes = mkdtempSync(path.join(tmpdir(), "rekap-video-limit-encodes-"));
});
afterAll(() => rmSync(encodes, { recursive: true, force: true }));

// Six seconds of a 1920×1080 noisy screen with the minimap pasted bottom right (or none).
function encode(minimap: boolean) {
  const done = encoded.get(minimap);
  if (done) return done;
  let seed = 11;
  const next = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const frame = blank(1920, 1080);
  for (let i = 0; i < frame.data.length; i++) frame.data[i] = 30 + 50 * next();
  if (minimap) {
    const size = 280;
    const map = toRaster(resample(minimapReference(), size, size));
    for (let row = 0; row < size; row++) frame.data.set(map.data.subarray(row * size * 3, (row + 1) * size * 3), ((786 + row) * 1920 + 1626) * 3);
  }
  const name = minimap ? "minimap" : "blind";
  const png = path.join(encodes, `${name}.png`);
  const video = path.join(encodes, `${name}.mp4`);
  writeFileSync(png, rasterPng(frame));
  execFileSync(ffmpeg, ["-v", "error", "-loop", "1", "-i", png, "-t", "6", "-r", "30", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", video]);
  rmSync(png);
  encoded.set(minimap, video);
  return video;
}

// A real recording: the encoded video, copied, with its sidecars.
function recording(live: string, id: string, minimap = true) {
  const dir = path.join(live, id);
  mkdirSync(dir, { recursive: true });
  copyFileSync(encode(minimap), path.join(dir, "screen.mp4"));
  writeFileSync(path.join(dir, "screen.json"), JSON.stringify({ file: "screen.mp4", width: 1920, height: 1080, durationSeconds: 6 }));
  writeFileSync(path.join(dir, "map.json"), "{}");
  return dir;
}

/** Mean channel value of a 10×10 patch from (x, y). */
function patchMean(frame: Raster, x: number, y: number) {
  let sum = 0;
  for (let row = y; row < y + 10; row++) for (let i = (row * frame.width + x) * 3; i < (row * frame.width + x + 10) * 3; i++) sum += frame.data[i];
  return sum / 300;
}

const frameOf = (video: string) =>
  decodePng(execFileSync(ffmpeg, ["-v", "error", "-ss", "2", "-i", video, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"], { maxBuffer: 64 * 1024 ** 2 }));

it("writes the kept track again over one another version wrote", async () => {
  const { live } = temp();
  const dir = recording(live, "2026-10-20T10-00-00Z-Ahri");
  writeFileSync(path.join(dir, KEPT_FILE), "an older track");
  writeFileSync(path.join(dir, "kept.json"), JSON.stringify({ version: "masked-0.1" }));
  expect(await keepTrack(ffmpeg, dir)).toEqual({ ok: true });
  expect(JSON.parse(readFileSync(path.join(dir, "kept.json"), "utf8"))).toMatchObject({ version: "kept-0.2", fps: 2, height: 1080 });
}, 60_000);

it("keeps a track of every screen shape, no taller than 1080 px", async () => {
  const { live } = temp();
  // 16:10, 4:3, ultrawide, 1440p and a small window.
  const sizes = [[1920, 1200, 1728, 1080], [1024, 768, 1024, 768], [3440, 1440, 2580, 1080], [2560, 1440, 1920, 1080], [1280, 720, 1280, 720]];
  for (const [width, height, keptWidth, keptHeight] of sizes) {
    const dir = path.join(live, `2026-10-20T10-00-00Z-${width}x${height}`);
    mkdirSync(dir, { recursive: true });
    execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=30`, "-t", "4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, "screen.mp4")]);
    writeFileSync(path.join(dir, "screen.json"), JSON.stringify({ file: "screen.mp4", width, height, durationSeconds: 4 }));
    expect(await keepTrack(ffmpeg, dir)).toEqual({ ok: true });
    const frame = frameOf(path.join(dir, KEPT_FILE));
    expect([frame.width, frame.height]).toEqual([keptWidth, keptHeight]);
  }
}, 120_000);

it("deletes an old video only once its kept track is written and complete, and keeps the others", async () => {
  const { live, companion } = temp();
  const old = recording(live, "2026-10-20T10-00-00Z-Ahri");
  // No minimap to find: the whole frame is kept all the same.
  const blind = recording(live, "2026-10-21T10-00-00Z-Zoe", false);
  const recent = recording(live, "2026-10-22T10-00-00Z-Lux");
  const limit = (playing = false) =>
    applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(), ffmpeg, playing: () => playing, now: () => new Date("2026-10-27T00:00:00Z") });
  // Nothing saved, outside the installed app: nothing happens.
  expect(await limit()).toEqual({ freedBytes: 0, freed: [], kept: [], deferred: false });
  // Only the latest game kept: a game running defers it before the first video.
  writeVideoLimit(companion, 1);
  expect(await limit(true)).toMatchObject({ freed: [], deferred: true });
  expect(existsSync(path.join(old, "screen.mp4"))).toBe(true);
  const result = await limit();
  expect(result.freed).toEqual(["2026-10-20T10-00-00Z-Ahri", "2026-10-21T10-00-00Z-Zoe"]);
  expect(result.kept).toEqual([]);
  expect(existsSync(path.join(old, "screen.mp4"))).toBe(false);
  expect(existsSync(path.join(old, KEPT_FILE))).toBe(true);
  expect(JSON.parse(readFileSync(path.join(old, "kept.json"), "utf8"))).toMatchObject({ version: "kept-0.2", fps: 2 });
  // The whole frame: the corner above the ally portraits (the death timers),
  // which masked.mp4 leaves black (Codex, PR 497), and the world around.
  const frame = frameOf(path.join(old, KEPT_FILE));
  expect(patchMean(frame, 1700, 580)).toBeGreaterThan(20);
  expect(patchMean(frame, 200, 300)).toBeGreaterThan(20);
  expect(existsSync(path.join(old, "map.json"))).toBe(true);
  expect(JSON.parse(readFileSync(path.join(old, "pruned.json"), "utf8"))).toMatchObject({
    reason: "video-limit",
    limitGames: 1,
    videos: ["screen.mp4"],
    kept: KEPT_FILE,
    prunedAt: "2026-10-27T00:00:00.000Z",
  });
  expect(existsSync(path.join(blind, "screen.mp4"))).toBe(false);
  expect(existsSync(path.join(recent, "screen.mp4"))).toBe(true);
  expect(existsSync(path.join(recent, "pruned.json"))).toBe(false);
}, 120_000);

it("stops writing the kept track as soon as a game starts, and keeps the video", async () => {
  const { live, companion } = temp();
  const old = recording(live, "2026-10-20T10-00-00Z-Ahri");
  recording(live, "2026-10-22T10-00-00Z-Lux");
  writeVideoLimit(companion, 1);
  // Not playing when the run starts; playing from the first poll on, before
  // the track's encoding starts (the minimap is located first).
  let asked = 0;
  const result = await applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(),ffmpeg, playing: () => asked++ > 0, pollMs: 1 });
  expect(result).toMatchObject({ freed: [], deferred: true });
  expect(existsSync(path.join(old, "screen.mp4"))).toBe(true);
  expect(existsSync(path.join(old, "kept.json"))).toBe(false);
}, 60_000);

it("stops checking an existing kept track as soon as a game starts, and keeps the video", async () => {
  const { live, companion } = temp();
  const old = recording(live, "2026-10-20T10-00-00Z-Ahri");
  recording(live, "2026-10-22T10-00-00Z-Lux");
  expect(await keepTrack(ffmpeg, old)).toEqual({ ok: true });
  writeVideoLimit(companion, 1);
  let asked = 0;
  const result = await applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(),ffmpeg, playing: () => asked++ > 0, pollMs: 1 });
  expect(result).toEqual({ freedBytes: 0, freed: [], kept: [], deferred: true });
  expect(existsSync(path.join(old, "screen.mp4"))).toBe(true);
}, 60_000);

it("stops with the recorder, its ffmpeg runs included", async () => {
  const { live, companion } = temp();
  const old = recording(live, "2026-10-20T10-00-00Z-Ahri");
  recording(live, "2026-10-22T10-00-00Z-Lux");
  writeVideoLimit(companion, 1);
  const recorder = new AbortController();
  let asked = 0;
  const playing = () => {
    if (asked++ > 0) recorder.abort();
    return false;
  };
  const result = await applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(),ffmpeg, playing, pollMs: 1, signal: recorder.signal });
  expect(result).toEqual({ freedBytes: 0, freed: [], kept: [], deferred: true });
  expect(existsSync(path.join(old, "screen.mp4"))).toBe(true);
  expect(existsSync(path.join(old, "kept.json"))).toBe(false);
}, 60_000);

it("stops before deleting when the player removes the limit while a track is written", async () => {
  const { live, companion } = temp();
  const first = recording(live, "2026-10-20T10-00-00Z-Ahri");
  const second = recording(live, "2026-10-21T10-00-00Z-Zoe");
  recording(live, "2026-10-22T10-00-00Z-Lux");
  writeVideoLimit(companion, 1);
  // The second video's turn: the player switches to "all my games" just
  // before its kept track is written.
  const playing = () => {
    if (existsSync(path.join(first, "pruned.json"))) writeVideoLimit(companion, null);
    return false;
  };
  const result = await applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(),ffmpeg, playing });
  expect(result.freed).toEqual(["2026-10-20T10-00-00Z-Ahri"]);
  expect(existsSync(path.join(first, "screen.mp4"))).toBe(false);
  expect(existsSync(path.join(second, "screen.mp4"))).toBe(true);
}, 120_000);

it("keeps a damaged video and goes on with the next ones", async () => {
  const { live, companion } = temp();
  const damaged = recording(live, "2026-10-20T10-00-00Z-Ahri");
  writeFileSync(path.join(damaged, "screen.mp4"), "not a video");
  const sound = recording(live, "2026-10-21T10-00-00Z-Zoe");
  recording(live, "2026-10-22T10-00-00Z-Lux");
  writeVideoLimit(companion, 1);
  const result = await applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(),ffmpeg, playing: () => false });
  expect(result.freed).toEqual(["2026-10-21T10-00-00Z-Zoe"]);
  expect(result.kept).toEqual([
    { id: "2026-10-20T10-00-00Z-Ahri", kind: "track-failed", reason: expect.stringMatching(/^kept.mp4 not written: ffmpeg exited/) },
  ]);
  expect(existsSync(path.join(damaged, "screen.mp4"))).toBe(true);
  expect(existsSync(path.join(sound, "screen.mp4"))).toBe(false);
  // The card says why it stays until a later pass frees it.
  expect(JSON.parse(readFileSync(path.join(damaged, "video-kept.json"), "utf8"))).toMatchObject({ kind: "track-failed" });
  expect(keptVideos(live, recordingVideos(live), 1)).toEqual({ "track-failed": 1 });
  rmSync(path.join(damaged, "screen.mp4"));
  recording(live, "2026-10-20T10-00-00Z-Ahri");
  const again = await applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(), ffmpeg, playing: () => false });
  expect(again.freed).toEqual(["2026-10-20T10-00-00Z-Ahri"]);
  expect(existsSync(path.join(damaged, "video-kept.json"))).toBe(false);
  expect(keptVideos(live, recordingVideos(live), 1)).toEqual({});
}, 120_000);

it("counts a video as deleted only once it is, and tries it again at the next pass", async () => {
  const { live, companion } = temp();
  const old = recording(live, "2026-10-20T10-00-00Z-Ahri");
  recording(live, "2026-10-22T10-00-00Z-Lux");
  writeVideoLimit(companion, 1);
  const pass = (unlink?: (file: string) => void) =>
    applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(), ffmpeg, playing: () => false, unlink });
  // Another program holds the video open (review of PR 497).
  const held = await pass(() => {
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  });
  expect(held).toEqual({ freedBytes: 0, freed: [], kept: [], deferred: false });
  expect(existsSync(path.join(old, "pruned.json"))).toBe(false);
  expect(existsSync(path.join(old, KEPT_FILE))).toBe(true);
  const freed = await pass();
  expect(freed.freed).toEqual(["2026-10-20T10-00-00Z-Ahri"]);
  expect(freed.freedBytes).toBeGreaterThan(0);
  expect(existsSync(path.join(old, "screen.mp4"))).toBe(false);
}, 120_000);

it("keeps a video whose game is asked for analysis while its track is written", async () => {
  const { live, companion } = temp();
  const old = recording(live, "2026-10-20T10-00-00Z-Ahri");
  recording(live, "2026-10-22T10-00-00Z-Lux");
  writeVideoLimit(companion, 1);
  // The re-analysis request lands once the kept track is written.
  const busy = () => new Set(existsSync(path.join(old, "kept.json")) ? ["2026-10-20T10-00-00Z-Ahri"] : []);
  const result = await applyVideoLimit({ liveDir: live, companionDir: companion, busy, ffmpeg, playing: () => false });
  expect(result.freed).toEqual([]);
  expect(existsSync(path.join(old, "screen.mp4"))).toBe(true);
  expect(existsSync(path.join(old, "pruned.json"))).toBe(false);
}, 60_000);

it("keeps the video of a recording it cannot mask in one piece", async () => {
  const { live, companion } = temp();
  const split = recording(live, "2026-10-20T10-00-00Z-Ahri");
  writeFileSync(path.join(split, "screen-2.mkv"), "second segment");
  const bare = path.join(live, "2026-10-21T10-00-00Z-Zoe");
  mkdirSync(bare, { recursive: true });
  writeFileSync(path.join(bare, "screen.mp4"), "video without its sidecar");
  writeFileSync(path.join(bare, "map.json"), "{}");
  // The latest game, which keeps its video.
  const latest = path.join(live, "2026-10-22T10-00-00Z-Lux");
  mkdirSync(latest, { recursive: true });
  writeFileSync(path.join(latest, "screen.mp4"), "latest video");
  writeVideoLimit(companion, 1);
  const result = await applyVideoLimit({ liveDir: live, companionDir: companion, busy: () => new Set(),ffmpeg, playing: () => false });
  expect(result.freed).toEqual([]);
  expect(result.kept).toEqual([
    { id: "2026-10-20T10-00-00Z-Ahri", kind: "segments", reason: "several capture segments" },
    { id: "2026-10-21T10-00-00Z-Zoe", kind: "no-screen", reason: "no screen.json" },
  ]);
  expect(existsSync(path.join(split, "screen.mp4"))).toBe(true);
  expect(JSON.parse(readFileSync(path.join(split, "video-kept.json"), "utf8"))).toMatchObject({ kind: "segments", reason: "several capture segments" });
  // The card counts them while the limit would free them, not once they are among the latest kept.
  expect(keptVideos(live, recordingVideos(live), 1)).toEqual({ segments: 1, "no-screen": 1 });
  expect(keptVideos(live, recordingVideos(live), 50)).toEqual({});
  expect(keptVideos(live, recordingVideos(live), null)).toEqual({});
  expect(existsSync(path.join(latest, "video-kept.json"))).toBe(false);
}, 60_000);
