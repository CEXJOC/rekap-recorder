import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegPath from "ffmpeg-static";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analysisTrackGraph, maskedTrackOutputArgs } from "./analysis-track";
import { buildCaptureArgs } from "./encoder";
import { finishLiveMasked, knownProfile, LIVE_MASKED_FILE, minimapKey } from "./live-masked";
import { keptRegions, MASKED_SIZE } from "./masked-screen";

const ffmpeg = ffmpegPath as unknown as string;
const snapshot = (scale = "1.9200", flip = "0", width = "1920") => ({
  readAt: "2026-11-11T10:00:00.000Z",
  modifiedAt: "2026-11-11T09:00:00.000Z",
  hud: { MinimapScale: scale, FlipMiniMap: flip, GlobalScale: "0.4400" },
  general: { Width: width, Height: "1080", WindowMode: "2" },
});
const minimap = { x: 1594, y: 751, width: 312, height: 312 };

let live: string;
beforeEach(() => {
  live = mkdtempSync(path.join(tmpdir(), "live-masked-"));
});
afterEach(() => rmSync(live, { recursive: true, force: true }));

function session(name: string, hud: ReturnType<typeof snapshot>, at = minimap, version = "masked-0.4") {
  const dir = path.join(live, name);
  mkdirSync(dir);
  writeFileSync(path.join(dir, "hud.json"), JSON.stringify({ version: "hud-settings-0.1", file: "game.cfg", start: hud, end: null }));
  writeFileSync(path.join(dir, "screen.json"), JSON.stringify({ file: "screen.mp4", width: 1920, height: 1080 }));
  writeFileSync(path.join(dir, "masked.json"), JSON.stringify({ version, minimap: at }));
}

describe("the minimap of the masked track recorded in game", () => {
  it("comes from the latest game with the same screen and minimap settings", () => {
    session("2026-11-03T10-00-00Z-Ahri", snapshot(), { ...minimap, x: 1590 });
    session("2026-11-04T10-00-00Z-Ahri", snapshot());
    session("2026-11-05T10-00-00Z-Ahri", snapshot("1.0000"), { x: 1700, y: 860, width: 204, height: 204 });
    const found = knownProfile(live, snapshot(), "2026-11-06T10-00-00Z-Ahri");
    expect(found).toEqual({ source: { width: 1920, height: 1080 }, minimap, from: "2026-11-04T10-00-00Z-Ahri" });
    // Another minimap size or side, or another screen: no known place.
    expect(knownProfile(live, snapshot("1.5000"))).toBeNull();
    expect(knownProfile(live, snapshot("1.9200", "1"))).toBeNull();
    expect(knownProfile(live, snapshot("1.9200", "0", "2560"))).toBeNull();
    // The game being recorded is never its own reference.
    expect(knownProfile(live, snapshot(), "2026-11-04T10-00-00Z-Ahri")?.from).toBe("2026-11-03T10-00-00Z-Ahri");
    expect(minimapKey(null)).toBeNull();
    // A 16:10 screen is rearranged, which the live track does not do: no profile, the track is made after the game.
    const wide = { ...snapshot(), general: { ...snapshot().general, Height: "1200" } };
    session("2026-11-07T10-00-00Z-Ahri", wide);
    writeFileSync(path.join(live, "2026-11-07T10-00-00Z-Ahri", "screen.json"), JSON.stringify({ file: "screen.mp4", width: 1920, height: 1200 }));
    expect(knownProfile(live, wide)).toBeNull();
    // Full screen and borderless: the same place.
    expect(knownProfile(live, { ...snapshot(), general: { ...snapshot().general, WindowMode: "0" } }, "2026-11-06T10-00-00Z-Ahri")?.from).toBe("2026-11-04T10-00-00Z-Ahri");
  });

  it("is captured with masked.mp4's surfaces, two frames a second, in H.264", () => {
    const profile = { source: { width: 1920, height: 1080 }, minimap, track: "masked" as const, globalScale: 0.44 };
    const graph = analysisTrackGraph(profile);
    expect(graph).toContain("[analysis-source]fps=2,hwdownload,format=bgra,format=yuv444p[fit]");
    // Every surface of masked.mp4 is kept, nothing else.
    for (const r of keptRegions(MASKED_SIZE, minimap, 0.44)!) expect(graph).not.toContain(`drawbox=x=${r.x}:y=${r.y}:w=${r.width}:h=${r.height}`);
    const args = buildCaptureArgs({ encoder: "h264_nvenc", fps: 30, monitor: 0, analysisProfile: profile }, "screen.mkv");
    expect(args.slice(-maskedTrackOutputArgs("x").length)).toEqual(maskedTrackOutputArgs("screen.analysis.mkv"));
    expect(maskedTrackOutputArgs("x")).toEqual(expect.arrayContaining(["libx264", "veryfast", "23", "yuv420p"]));
  });
});

describe("the masked track recorded in game, after the game", () => {
  const profile = { source: { width: 1920, height: 1080 }, minimap, track: "masked" as const, globalScale: 0.44 };
  // 4 s of a 2 fps track with the map's terrain at the profile's place, as the capture writes it.
  function track(dir: string, at = minimap) {
    const reference = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "map", "assets", "minimap-reference.png");
    execFileSync(ffmpeg, [
      "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=1920x1080:r=2", "-i", reference,
      "-filter_complex", `[1:v]scale=${at.width}:${at.height}[m];[0:v][m]overlay=${at.x}:${at.y}`,
      "-t", "4", ...maskedTrackOutputArgs(path.join(dir, "screen.analysis.mkv")).filter((a) => a !== "-map" && a !== "[analysis]"),
    ]);
  }

  it("becomes masked.live.mp4 when its minimap is where the profile put it", async () => {
    track(live);
    const result = await finishLiveMasked({ ffmpeg, dir: live, files: ["screen.analysis.mkv"], profile, globalScale: 0.44, durationSeconds: 4 });
    expect(result).toEqual({ written: LIVE_MASKED_FILE });
    expect(existsSync(path.join(live, "screen.analysis.mkv"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(live, "masked.live.json"), "utf8"))).toMatchObject({ version: "masked-live-0.1", fps: 2, width: 1920, height: 1080, minimap, globalScale: 0.44 });
  }, 60_000);

  it("is dropped when the minimap is elsewhere or the capture restarted", async () => {
    track(live, { x: 1700, y: 860, width: 204, height: 204 });
    const moved = await finishLiveMasked({ ffmpeg, dir: live, files: ["screen.analysis.mkv"], profile, globalScale: 0.44, durationSeconds: 4 });
    expect("dropped" in moved && moved.dropped).toMatch(/not where the profile put it|not found/);
    expect(existsSync(path.join(live, LIVE_MASKED_FILE))).toBe(false);
    writeFileSync(path.join(live, "a.analysis.mkv"), "x");
    writeFileSync(path.join(live, "b.analysis.mkv"), "x");
    expect(await finishLiveMasked({ ffmpeg, dir: live, files: ["a.analysis.mkv", "b.analysis.mkv"], profile, globalScale: 0.44, durationSeconds: 4 })).toEqual({ dropped: "2 capture segments" });
    expect([existsSync(path.join(live, "a.analysis.mkv")), existsSync(path.join(live, "b.analysis.mkv"))]).toEqual([false, false]);
  }, 60_000);

  it("is dropped when it stops before the recording does", async () => {
    track(live);
    const short = await finishLiveMasked({ ffmpeg, dir: live, files: ["screen.analysis.mkv"], profile, globalScale: 0.44, durationSeconds: 10 });
    expect("dropped" in short && short.dropped).toMatch(/stops at 4\.0 s of a 10\.0 s recording/);
    expect([existsSync(path.join(live, LIVE_MASKED_FILE)), existsSync(path.join(live, "masked.live.json")), existsSync(path.join(live, "screen.analysis.mkv"))]).toEqual([false, false, false]);
  }, 60_000);
});
