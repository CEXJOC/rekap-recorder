// The screen recording with everything blacked out except the fixed interface
// surfaces Rekap reads (product rule 4): top counters, ally portraits,
// minimap and the player's own HUD. The 3D world, chat, kill feed, target
// panel, other windows and notifications disappear; the geometry stays the
// full screen's, so screen-mode analysis reads it unchanged. This is the
// track meant to leave the PC under the data contract (doc/tasks/open-recorder.md).
//
// Rectangles are measured on native 1920×1080 (2026-10-12, own recordings);
// the HUD's grows with the game's interface scale (hudScale). Other screens are brought to that geometry
// first (screen-fit.ts): 16:9 scaled, 16:10 to 5:4 rebuilt surface by surface;
// ultrawide screens get no masked track.
// The minimap is located on the recording itself, since its size is a setting.
import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import type { CaptureArea } from "./encoder";
import { minimapArea } from "./minimap-area";
import { decodePng, Raster } from "../map/perception/raster";
import { FOREGROUND_RULE, NEVER_IN_FRONT, nothingConfirmed } from "./game-front";
import { REFERENCE, fitGraph, screenFit, type Anchor, type Fit } from "./screen-fit";

/** Written next to screen.mp4 when the companion runs with --masked. */
export const MASKED_FILE = "masked.mp4";
/** Screen-mode analysis reads two frames a second (OWN_RECORDING_EVERY 0.5; 1 before 2026-11-04). */
export const MASKED_FPS = 2;

export type Region = CaptureArea & { name: "top" | "allies" | "minimap" | "recall" | "hud" };

/**
 * Pixels kept around the located minimap. Analysis locates the minimap on the
 * recording again, frame and border included: cut flush, the black edge moved
 * its square to 307 px instead of 304 and shifted positions on 11% of the
 * sightings (Syndra, 2026-10-12).
 */
export const MINIMAP_MARGIN = 16;

/**
 * A kept surface on even edges, never smaller: a video in 4:2:0 has one colour
 * for 2×2 pixels, so a black box on an odd edge would change its neighbours'.
 */
export function evenRegion<T extends Box>(region: T): T {
  const x = region.x - (region.x % 2), y = region.y - (region.y % 2);
  const right = region.x + region.width, bottom = region.y + region.height;
  return { ...region, x, y, width: right + (right % 2) - x, height: bottom + (bottom % 2) - y };
}

/** The masked track's size: the measured screen. */
export const MASKED_SIZE = REFERENCE;

/**
 * The largest track the analysis server takes, during the game or after it.
 * Without loss a track takes 104 to 137 kB a second (8 own games): under
 * 740 MB for the longest game the server analyses, 90 minutes.
 */
export const MAX_TRACK_BYTES = 800 * 1024 * 1024;

/** The edge or centre each kept surface is pinned to (screen-fit.ts). */
export const REGION_ANCHORS: Record<Region["name"], Anchor> = { top: "right", allies: "right", minimap: "right", recall: "center", hud: "center" };

/**
 * How much bigger the game draws its bottom HUD than at GlobalScale 0 (the
 * interface scale in game.cfg, 0 to 1): 1 + GlobalScale / 2, about
 * HUD_SCALE_CENTRE. Measured on the health bar in 1920×1080 pixels
 * (2026-11-03): 276 px at 0 (Practice Tool and a first paired own game),
 * 334 px at 0.44 (8 of a tester's 9 games, 342 in one), 414 px at 1.00 (another
 * tester's 10 games, 2560×1440); with 15 web screenshots its two ends fit a
 * centre at x 961, y 1088. The recall strip, top counters and ally row stay
 * where they are at either scale (both testers' frames).
 */
export function hudScale(globalScale: number) {
  return 1 + Math.min(1, Math.max(0, globalScale)) / 2;
}
export const HUD_SCALE_CENTRE = { x: 961, y: 1088 };
/**
 * The bottom HUD at GlobalScale 0 with a margin: stats panel to item block
 * (557–1207 px) and the buff row above it (from 950 px), on a 1920×1080 web
 * screenshot whose health bar is 274 px. At 1.5 times it ends at 355 and
 * 1330 px, as a screenshot at GlobalScale 1 shows.
 */
const HUD_AT_ZERO = { x0: 540, y0: 940, x1: 1225, y1: 1080 };

/**
 * Kept surfaces of a 1920×1080 screen, or null for an unmeasured size. The
 * HUD's rectangle grows with `globalScale` (null when unknown: the largest),
 * never smaller than the one measured on 2026-10-12.
 */
export function keptRegions(screen: { width: number; height: number }, minimap: CaptureArea, globalScale: number | null = 0): Region[] | null {
  if (screen.width !== 1920 || screen.height !== 1080) return null;
  const s = hudScale(globalScale ?? 1);
  const c = HUD_SCALE_CENTRE;
  const hudX = Math.min(460, Math.floor(c.x + (HUD_AT_ZERO.x0 - c.x) * s));
  const hudY = Math.min(955, Math.floor(c.y + (HUD_AT_ZERO.y0 - c.y) * s));
  const hudRight = Math.max(1460, Math.ceil(c.x + (HUD_AT_ZERO.x1 - c.x) * s));
  const right = screen.width;
  const m = MINIMAP_MARGIN;
  const left = Math.max(0, minimap.x - m);
  const top = Math.max(0, minimap.y - m);
  return [
    // Score, K/D/A, CS and clock; the FPS and ping line below is left out.
    { name: "top", x: 1540, y: 0, width: right - 1540, height: 30 },
    // Ally portraits with level, health and ultimate, just above the minimap.
    { name: "allies", x: left, y: Math.max(0, top - 130), width: right - left, height: Math.min(130, top) },
    {
      name: "minimap",
      x: left,
      y: top,
      width: Math.min(right, minimap.x + minimap.width + m) - left,
      height: Math.min(screen.height, minimap.y + minimap.height + m) - top,
    },
    // The recall title and channel bar above the HUD (own-recall-hud.ts reads
    // them at 925,780 and 758,795 in screen pixels); the world around stays black.
    { name: "recall", x: 460, y: 780, width: 1000, height: 30 },
    // The HUD itself: stats, portrait, abilities, items, health and resource
    // bars, at the game's interface scale.
    { name: "hud", x: hudX, y: hudY, width: hudRight - hudX, height: screen.height - hudY },
  ];
}

type Box = { x: number; y: number; width: number; height: number };

/**
 * The rectangles that cover everything outside `kept`: the screen is cut into
 * horizontal bands at every region edge, and each band's uncovered spans
 * become one box.
 */
export function blackBoxes(size: { width: number; height: number }, kept: readonly Box[]): Box[] {
  const ys = [...new Set([0, size.height, ...kept.flatMap((r) => [r.y, r.y + r.height])])]
    .filter((y) => y >= 0 && y <= size.height)
    .sort((a, b) => a - b);
  const boxes: Box[] = [];
  for (let i = 0; i + 1 < ys.length; i++) {
    const [top, bottom] = [ys[i], ys[i + 1]];
    const covered = kept
      .filter((r) => r.y < bottom && r.y + r.height > top)
      .map((r) => [Math.max(0, r.x), Math.min(size.width, r.x + r.width)] as const)
      .sort((a, b) => a[0] - b[0]);
    let x = 0;
    for (const [from, to] of covered) {
      if (from > x) boxes.push({ x, y: top, width: from - x, height: bottom - top });
      x = Math.max(x, to);
    }
    if (x < size.width) boxes.push({ x, y: top, width: size.width - x, height: bottom - top });
  }
  return boxes;
}

/**
 * The fps filter of a track that holds the frames the analysis reads. The
 * analysis samples every 0.5 s with `fps=2` (video.ts, OWN_RECORDING_EVERY):
 * the last frame before t + 0.25. `fps=n` keeps the last frame before each
 * edge of its slots, at k/n + 1/(2n), so at the analysis' own rate it keeps
 * its very frames. Until 2026-11-04 the analysis read once a second, and a
 * 2 fps track was rounded down to hold those frames (masked-0.3).
 */
export function maskedFrames(fps: number) {
  return `fps=${fps}`;
}

/**
 * masked.json's version: 0.2 holds the analysis' frames at any rate
 * (maskedFrames); 0.3 also keeps the HUD at the game's interface scale; 0.4
 * holds the frames of the analysis every 0.5 s.
 */
export const MASKED_VERSION = "masked-0.4";
/** 0.4's frames without any loss: the recording's own colour format from end to end, black boxes on even edges. */
export const MASKED_NO_LOSS_VERSION = "masked-0.5";
/** x264's quality: 0 loses nothing. */
export const trackQuality = (noLoss: boolean) => (noLoss ? "0" : "23");

/**
 * ffmpeg arguments: two frames a second, taken by the same fps filter the
 * analysis reads with (video.ts, fps=1/every), so both keep the very same
 * frames; black boxes over everything else, in 4:4:4 so odd edges stay exact.
 * Measured at one a second on a 60 s clip read like the analysis
 * (2026-10-12): mean minimap difference 1.99 against 4.68 for another grid,
 * 5.89 for frames kept at their own times and 3.40 for the full 30 fps.
 */
export function maskArgs(
  input: string,
  output: string,
  screen: { width: number; height: number },
  regions: readonly Region[],
  fps: number = MASKED_FPS,
  hwaccel: string | null = null,
  /** Stretches (video seconds) wholly black: League was not in front (game-front.ts). */
  hidden: readonly { from: number; to: number }[] = [],
  /** Nothing lost (MASKED_NO_LOSS_VERSION); `regions` then lie on even edges. */
  noLoss = false,
) {
  const boxes = blackBoxes(MASKED_SIZE, regions).map((b) => `drawbox=x=${b.x}:y=${b.y}:w=${b.width}:h=${b.height}:color=black:t=fill`);
  // A comma inside an expression is escaped in a filter string.
  if (hidden.length) boxes.push(`drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='${hidden.map((s) => `between(t\\,${s.from}\\,${s.to})`).join("+")}'`);
  const surfaces = regions.map((r) => ({ ...r, anchor: REGION_ANCHORS[r.name] }));
  // Decoded on the GPU, the frames stay there until the fps filter has kept
  // its two a second: only those come down to the CPU (nv12, then as before).
  const pre = hwaccel ? [maskedFrames(fps), "hwdownload", "format=nv12"] : [maskedFrames(fps)];
  const fit = screenFit(screen);
  // A screen rebuilt surface by surface keeps 4:4:4, where its odd offsets stay exact.
  const graph = `${fitGraph(fit, surfaces, noLoss && fit.kind !== "relayout" ? "yuv420p" : "yuv444p", pre)};[fit]${boxes.length ? boxes.join(",") : "null"}[out]`;
  return [
    "-v", "error", "-y",
    // d3d11va decodes into d3d11 frames (ffmpeg's name for that format).
    ...(hwaccel ? ["-hwaccel", hwaccel, "-hwaccel_output_format", hwaccel === "d3d11va" ? "d3d11" : hwaccel] : []),
    "-i", input,
    "-filter_complex", graph, "-map", "[out]",
    "-an", "-r", String(fps), "-c:v", "libx264", "-preset", "veryfast", "-crf", trackQuality(noLoss), "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    output,
  ];
}

/** d3d11va first on Windows (unless RIFTRECALL_SOFTWARE_DECODE), then software. */
export function maskedDecoders(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env): (string | null)[] {
  return platform === "win32" && env.RIFTRECALL_SOFTWARE_DECODE !== "true" ? ["d3d11va", null] : [null];
}

function run(ffmpeg: string, args: string[], stdout = false, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // `signal` kills ffmpeg (a game starting): the promise then rejects.
    const child = spawn(ffmpeg, args, { windowsHide: true, signal });
    const out: Buffer[] = [];
    let error = "";
    child.stdout.on("data", (chunk: Buffer) => stdout && out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (error += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg exited ${code}: ${error.trim().slice(-300)}`))));
  });
}

const frameAt = async (ffmpeg: string, video: string, seconds: number, scale: string | null, signal?: AbortSignal): Promise<Raster> =>
  decodePng(await run(ffmpeg, ["-v", "error", "-ss", String(seconds), "-i", video, ...(scale ? ["-vf", scale] : []), "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"], true, signal));

/** The scale under which the minimap is located: 1080 px high, its 1920×1080 size for 16:9. */
function locateScale(fit: Fit) {
  if (fit.kind === "scale") return `scale=${REFERENCE.width}:${REFERENCE.height}:flags=area`;
  if (fit.kind === "relayout") return `scale=${fit.scaledWidth}:${REFERENCE.height}:flags=area`;
  return null;
}

/**
 * The minimap square of a recording, found on three frames (30, 50, 80 % in).
 * The locator can differ by a pixel between frames: the most frequent square
 * wins, and a move of more than 2 px means no answer. With `scale` (an ffmpeg
 * filter), frames are scaled first and the square is in the scaled pixels.
 * `signal` kills the three extractions (a game starting).
 */
export async function recordedMinimap(
  ffmpeg: string,
  video: string,
  durationSeconds: number,
  scale: string | null = null,
  signal?: AbortSignal,
): Promise<CaptureArea | null> {
  const found = await Promise.all([0.3, 0.5, 0.8].map(async (f) => minimapArea(await frameAt(ffmpeg, video, Math.round(durationSeconds * f), scale, signal))));
  if (found.some((a) => !a)) return null;
  const areas = found as NonNullable<(typeof found)[number]>[];
  const key = (a: CaptureArea) => `${a.x},${a.y},${a.width}`;
  const count = (a: CaptureArea) => areas.filter((b) => key(b) === key(a)).length;
  const best = areas.reduce((a, b) => (count(b) > count(a) ? b : a));
  if (!areas.every((a) => Math.abs(a.x - best.x) <= 2 && Math.abs(a.y - best.y) <= 2 && Math.abs(a.width - best.width) <= 2)) return null;
  return { x: best.x, y: best.y, width: best.width, height: best.height };
}

/** Writes `output` from a full-screen recording, or returns why it cannot. */
export async function writeMaskedScreen(options: {
  ffmpeg: string;
  input: string;
  output: string;
  screen: { width: number; height: number; durationSeconds: number };
  signal?: AbortSignal;
  /** Frames a second; two by default, as the analysis reads. */
  fps?: number;
  /** The game's GlobalScale (hud.json, hudGlobalScale); unknown keeps the largest HUD. */
  globalScale?: number | null;
  /** Stretches black on the track: League was not confirmed in front (notInFrontSpans); null refuses writing an unverified track. */
  hidden?: readonly { from: number; to: number }[] | null;
  /** Nothing lost, up to `maxBytes`: a longer game's track is written again, compressed. */
  noLoss?: boolean;
  /** Default MAX_TRACK_BYTES. */
  maxBytes?: number;
}): Promise<{ regions: Region[]; decoder: string; tooLarge?: boolean } | { skipped: string }> {
  const { ffmpeg, input, output, screen, signal, fps = MASKED_FPS, globalScale = null, hidden = null, noLoss = false, maxBytes = MAX_TRACK_BYTES } = options;
  if (hidden === null) return { skipped: "No foreground window log: masked track withheld to avoid capturing other windows." };
  if (nothingConfirmed(hidden, screen.durationSeconds)) return { skipped: NEVER_IN_FRONT };
  const fit = screenFit(screen);
  if (fit.kind === "unsupported") return { skipped: fit.reason };
  const found = await recordedMinimap(ffmpeg, input, screen.durationSeconds, locateScale(fit), signal);
  if (!found) return { skipped: "The minimap was not found at the same place on three frames." };
  // Found 1080 px high; on a narrower screen it moves right with its edge.
  const minimap = fit.kind === "relayout" ? { ...found, x: found.x + REFERENCE.width - fit.scaledWidth } : found;
  const kept = keptRegions(MASKED_SIZE, minimap, globalScale)!;
  const regions = noLoss ? kept.map(evenRegion) : kept;
  // The GPU decodes first, as the analysis does (map/pipeline/video.ts): the
  // CPU then only handles the frames kept. Where the GPU cannot, the software
  // decodes; both give the same frames.
  let decoder = "software";
  for (const hwaccel of maskedDecoders()) {
    try {
      await run(ffmpeg, maskArgs(input, output, screen, regions, fps, hwaccel, hidden, noLoss), false, signal);
      decoder = hwaccel ?? "software";
      break;
    } catch (error) {
      if (!hwaccel || signal?.aborted) throw error;
    }
  }
  if (noLoss && statSync(output).size > maxBytes) {
    const written = await writeMaskedScreen({ ...options, noLoss: false });
    return "skipped" in written ? written : { ...written, tooLarge: true };
  }
  // What the track holds, for whoever reads it without the recording.
  writeFileSync(
    output.replace(/\.mp4$/, ".json"),
    `${JSON.stringify({ version: noLoss ? MASKED_NO_LOSS_VERSION : MASKED_VERSION, fps, ...MASKED_SIZE, source: { width: screen.width, height: screen.height }, globalScale, minimap, regions, foregroundVerified: true, foregroundRule: FOREGROUND_RULE, hidden }, null, 2)}\n`,
  );
  return { regions, decoder };
}
