import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegPath from "ffmpeg-static";
import { describe, expect, it } from "vitest";
import { GAME_FRONT_FILE, NEVER_IN_FRONT, notInFrontSpans } from "./game-front";
import { blackBoxes, evenRegion, HUD_SCALE_CENTRE, hudScale, keptRegions, maskArgs, MASKED_NO_LOSS_VERSION, MASKED_VERSION, maskedDecoders, writeMaskedScreen } from "./masked-screen";

const minimap = { x: 1602, y: 759, width: 304, height: 304 };

describe("masked screen", () => {
  it("keeps the counters, ally portraits, minimap and HUD of a 1920×1080 screen", () => {
    const regions = keptRegions({ width: 1920, height: 1080 }, minimap)!;
    expect(regions.map((r) => r.name)).toEqual(["top", "allies", "minimap", "recall", "hud"]);
    expect(regions.find((r) => r.name === "allies")).toEqual({ name: "allies", x: 1586, y: 613, width: 334, height: 130 });
    // The minimap keeps a margin for analysis to locate it again, inside the screen.
    expect(regions.find((r) => r.name === "minimap")).toEqual({ name: "minimap", x: 1586, y: 743, width: 334, height: 336 });
    for (const r of regions) {
      expect(r.x + r.width).toBeLessThanOrEqual(1920);
      expect(r.y + r.height).toBeLessThanOrEqual(1080);
    }
    // Most of the screen, where the game world is, stays black.
    const kept = regions.reduce((sum, r) => sum + r.width * r.height, 0);
    expect(kept / (1920 * 1080)).toBeLessThan(0.2);
  });

  it("refuses screen sizes it was not measured on", () => {
    expect(keptRegions({ width: 2560, height: 1440 }, minimap)).toBeNull();
    expect(keptRegions({ width: 1920, height: 1200 }, minimap)).toBeNull();
  });

  it("covers exactly what is not kept with black boxes", () => {
    const size = { width: 1920, height: 1080 };
    const regions = keptRegions(size, minimap)!;
    const boxes = blackBoxes(size, regions);
    const inside = (p: { x: number; y: number }, r: { x: number; y: number; width: number; height: number }) =>
      p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
    // Every pixel is either kept or blacked, never both (sampled every 7 px).
    for (let y = 0; y < size.height; y += 7)
      for (let x = 0; x < size.width; x += 7) {
        const kept = regions.some((r) => inside({ x, y }, r));
        const black = boxes.filter((b) => inside({ x, y }, b)).length;
        expect(kept ? black : black - 1, `${x},${y}`).toBe(0);
      }
  });

  it("keeps the frames the analysis reads, two a second, and blacks out the rest, no sound", () => {
    const args = maskArgs("in.mp4", "out.mp4", { width: 1920, height: 1080 }, keptRegions({ width: 1920, height: 1080 }, minimap)!);
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph.startsWith("[0:v]fps=2,format=yuv444p[fit];[fit]drawbox=")).toBe(true);
    expect(args[args.indexOf("-map") + 1]).toBe("[out]");
    expect(args[args.indexOf("-r") + 1]).toBe("2");
    expect(args).toContain("-an");
    expect(args.at(-1)).toBe("out.mp4");
  });

  it("without loss, keeps the recording's own pixels in the kept surfaces and black everywhere else", () => {
    const ffmpeg = ffmpegPath as unknown as string;
    const dir = mkdtempSync(path.join(tmpdir(), "rekap-masked-no-loss-"));
    try {
      const screen = path.join(dir, "screen.mp4");
      execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", screen]);
      // Odd edges, as a minimap at 1601,759 gives.
      const odd = keptRegions({ width: 1920, height: 1080 }, { x: 1601, y: 759, width: 305, height: 305 })!;
      const regions = odd.map(evenRegion);
      for (const [i, r] of regions.entries()) {
        expect([r.x % 2, r.y % 2, r.width % 2, r.height % 2]).toEqual([0, 0, 0, 0]);
        expect(r.x <= odd[i].x && r.y <= odd[i].y && r.x + r.width >= odd[i].x + odd[i].width && r.y + r.height >= odd[i].y + odd[i].height).toBe(true);
      }
      const masked = path.join(dir, "masked.mp4");
      execFileSync(ffmpeg, maskArgs(screen, masked, { width: 1920, height: 1080 }, regions, 2, null, [], true));
      const planes = (video: string, filter: string[]) => execFileSync(ffmpeg, ["-v", "error", "-i", video, "-vf", [...filter, "format=yuv420p"].join(","), "-f", "rawvideo", "pipe:1"], { maxBuffer: 1 << 30 });
      const black = blackBoxes({ width: 1920, height: 1080 }, regions).map((b) => `drawbox=x=${b.x}:y=${b.y}:w=${b.width}:h=${b.height}:color=black:t=fill`);
      expect(planes(masked, []).equals(planes(screen, ["fps=2", ...black]))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("writes a track without loss that would be too large to send again, compressed, and says so", async () => {
    const ffmpeg = ffmpegPath as unknown as string;
    const dir = mkdtempSync(path.join(tmpdir(), "rekap-masked-too-large-"));
    try {
      const screen = path.join(dir, "screen.mp4");
      const reference = fileURLToPath(new URL("../map/assets/minimap-reference.png", import.meta.url));
      execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=1920x1080:r=30", "-i", reference, "-filter_complex", `[1:v]scale=304:304[m];[0:v][m]overlay=${minimap.x}:${minimap.y}`, "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", screen]);
      const masked = path.join(dir, "masked.mp4");
      const write = (maxBytes?: number) => writeMaskedScreen({ ffmpeg, input: screen, output: masked, screen: { width: 1920, height: 1080, durationSeconds: 4 }, hidden: [], globalScale: 0, noLoss: true, maxBytes });
      const version = () => JSON.parse(readFileSync(masked.replace(/\.mp4$/, ".json"), "utf8")).version;
      expect("tooLarge" in (await write())).toBe(false);
      expect(version()).toBe(MASKED_NO_LOSS_VERSION);
      expect(await write(1)).toMatchObject({ tooLarge: true });
      expect(version()).toBe(MASKED_VERSION);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps the HUD at the game's interface scale, never less than the rectangle of 2026-10-12", () => {
    const hud = (scale: number | null | undefined) => keptRegions({ width: 1920, height: 1080 }, minimap, scale)!.find((r) => r.name === "hud")!;
    // The health bar: 276 px at GlobalScale 0, 334 at 0.44, 414 at 1 (measured).
    expect(276 * hudScale(0.44)).toBeCloseTo(337, 0);
    expect(276 * hudScale(1)).toBeCloseTo(414, 0);
    expect(hud(undefined)).toEqual({ name: "hud", x: 460, y: 940, width: 1000, height: 140 });
    expect(hud(0.44)).toEqual({ name: "hud", x: 447, y: 907, width: 1013, height: 173 });
    expect(hud(1)).toEqual({ name: "hud", x: 329, y: 866, width: 1131, height: 214 });
    // Unknown: the largest HUD.
    expect(hud(null)).toEqual(hud(1));
    for (const scale of [0, 0.23, 0.44, 0.5, 1]) {
      const r = hud(scale);
      // The HUD measured at GlobalScale 0 (stats panel to items, buff row), scaled about its centre.
      const at = (x: number, y: number) => ({ x: HUD_SCALE_CENTRE.x + (x - HUD_SCALE_CENTRE.x) * hudScale(scale), y: HUD_SCALE_CENTRE.y + (y - HUD_SCALE_CENTRE.y) * hudScale(scale) });
      const [a, b] = [at(557, 950), at(1207, 1080)];
      expect(r.x <= a.x && r.y <= a.y && r.x + r.width >= b.x && r.y + r.height >= 1080, String(scale)).toBe(true);
      expect(r.x <= 460 && r.y <= 955 && r.x + r.width >= 1460, String(scale)).toBe(true);
    }
    // The other surfaces do not move with it.
    const names = ["top", "allies", "minimap", "recall"];
    const others = (scale: number) => keptRegions({ width: 1920, height: 1080 }, minimap, scale)!.filter((r) => names.includes(r.name));
    expect(others(1)).toEqual(others(0));
  });

  it("holds the very frames the analysis reads every 0.5 s", () => {
    const ffmpeg = ffmpegPath as unknown as string;
    const dir = mkdtempSync(path.join(tmpdir(), "rekap-masked-"));
    try {
      // 2 s of a 30 fps screen whose frame n is grey 4n all over.
      const screen = path.join(dir, "screen.mkv");
      execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=16x9:r=30,format=gray,geq=lum='4*N',scale=1920:1080:flags=neighbor", "-t", "2", "-c:v", "ffv1", screen]);
      // A frame's number from a pixel in the minimap, every frame or through
      // the analysis' sampler, every 0.5 s (video.ts, fps=2).
      const frames = (video: string, sampler: string[]) =>
        [...execFileSync(ffmpeg, ["-v", "error", "-i", video, "-vf", [...sampler, "format=gray", "crop=1:1:1750:900"].join(","), "-f", "rawvideo", "pipe:1"])].map((v) => Math.round(v / 4));
      // The last frame before t + 0.25: 7/30 s into each half second.
      const read = frames(screen, ["fps=2"]);
      expect(read).toEqual([7, 22, 37, 52]);
      const regions = keptRegions({ width: 1920, height: 1080 }, minimap)!;
      const masked = path.join(dir, "masked.mp4");
      execFileSync(ffmpeg, maskArgs(screen, masked, { width: 1920, height: 1080 }, regions));
      expect(frames(masked, []), "track").toEqual(read);
      expect(frames(masked, ["fps=2"]), "read").toEqual(read);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("is black all over while League was not in front, and as before around it", () => {
    const ffmpeg = ffmpegPath as unknown as string;
    const dir = mkdtempSync(path.join(tmpdir(), "rekap-masked-front-"));
    try {
      const screen = path.join(dir, "screen.mkv");
      execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=16x9:r=30,format=gray,geq=lum='4*N',scale=1920:1080:flags=neighbor", "-t", "2", "-c:v", "ffv1", screen]);
      const regions = keptRegions({ width: 1920, height: 1080 }, minimap)!;
      const masked = path.join(dir, "masked.mp4");
      // Two stretches, so the expression holds a sum and its escaped commas.
      execFileSync(ffmpeg, maskArgs(screen, masked, { width: 1920, height: 1080 }, regions, 2, null, [{ from: 0.4, to: 1.1 }, { from: 1.9, to: 2 }]));
      const frames = [...execFileSync(ffmpeg, ["-v", "error", "-i", masked, "-vf", "format=gray,crop=1:1:1750:900", "-f", "rawvideo", "pipe:1"])].map((v) => Math.round(v / 4));
      // Frames at 0, 0.5, 1 and 1.5 s: the two in the first stretch are black.
      expect(frames).toEqual([7, 0, 0, 52]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses to write an unverified track when the foreground log is missing and blacks out a desktop marker when the watcher stops mid-game", async () => {
    const ffmpeg = ffmpegPath as unknown as string;
    const dir = mkdtempSync(path.join(tmpdir(), "rekap-masked-failclosed-"));
    try {
      const screen = path.join(dir, "screen.mkv");
      // 4 s synthetic recording with a bright white desktop marker (lum=240) inside the kept minimap rectangle.
      execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=16x9:r=30,format=gray,geq=lum='240',scale=1920:1080:flags=neighbor", "-t", "4", "-c:v", "ffv1", screen]);
      const masked = path.join(dir, "masked.mp4");
      // Missing foreground log: writeMaskedScreen refuses before encoding any frame.
      const skipped = await writeMaskedScreen({ ffmpeg, input: screen, output: masked, screen: { width: 1920, height: 1080, durationSeconds: 4 }, hidden: null });
      expect("skipped" in skipped).toBe(true);
      // Nothing confirmed in front: an all-black track is not written either (2026-11-29).
      const black = await writeMaskedScreen({ ffmpeg, input: screen, output: masked, screen: { width: 1920, height: 1080, durationSeconds: 4 }, hidden: [{ from: 0, to: 4 }] });
      expect(black).toEqual({ skipped: NEVER_IN_FRONT });
      expect([existsSync(masked), existsSync(masked.replace(/\.mp4$/, ".json"))]).toEqual([false, false]);
      // The watcher reports League in front at -0.5, 0.5 and 1.5 s, then stops: nothing after its last line is kept.
      const start = 1_794_513_169_000;
      writeFileSync(path.join(dir, GAME_FRONT_FILE), [-500, 500, 1500].map((ms) => JSON.stringify({ t: start + ms, front: 1 })).join("\n") + "\n");
      const hidden = notInFrontSpans(dir, start, 4)!;
      expect(hidden).toEqual([{ from: 1.25, to: 4 }]);
      const regions = keptRegions({ width: 1920, height: 1080 }, minimap)!;
      execFileSync(ffmpeg, maskArgs(screen, masked, { width: 1920, height: 1080 }, regions, 2, null, hidden));
      const pixels = [...execFileSync(ffmpeg, ["-v", "error", "-i", masked, "-vf", "format=gray,crop=1:1:1750:900", "-f", "rawvideo", "pipe:1"])];
      // Frames at 0.0, 0.5, 1.0 s show the marker (~240); frames from 1.5 s onward (watcher stopped) are black (0).
      expect(pixels.slice(0, 3).every((v) => v > 200)).toBe(true);
      expect(pixels.slice(3).every((v) => v < 5)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("decodes on the GPU first on Windows, keeping only the frames it needs before they leave the GPU", () => {
    expect(maskedDecoders("win32", {})).toEqual(["d3d11va", null]);
    expect(maskedDecoders("win32", { RIFTRECALL_SOFTWARE_DECODE: "true" })).toEqual([null]);
    expect(maskedDecoders("linux", {})).toEqual([null]);
    const args = maskArgs("in.mp4", "out.mp4", { width: 1920, height: 1080 }, keptRegions({ width: 1920, height: 1080 }, minimap)!, 2, "d3d11va");
    expect(args.slice(3, 7)).toEqual(["-hwaccel", "d3d11va", "-hwaccel_output_format", "d3d11"]);
    expect(args[args.indexOf("-filter_complex") + 1]).toMatch(/^\[0:v\]fps=2,hwdownload,format=nv12,format=yuv444p/);
  });

  it.runIf(process.platform === "win32")("gives the same track decoded on the GPU as in software", ({ skip }) => {
    const ffmpeg = ffmpegPath as unknown as string;
    const dir = mkdtempSync(path.join(tmpdir(), "rekap-masked-gpu-"));
    try {
      // 3 s of an H.264 screen, as the recorder writes it, whose frames all differ.
      const screen = path.join(dir, "screen.mp4");
      execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30", "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", screen]);
      const regions = keptRegions({ width: 1920, height: 1080 }, minimap)!;
      const decoded = (video: string) => execFileSync(ffmpeg, ["-v", "error", "-i", video, "-f", "rawvideo", "-pix_fmt", "yuv444p", "pipe:1"], { maxBuffer: 1 << 30 });
      const software = path.join(dir, "software.mp4");
      execFileSync(ffmpeg, maskArgs(screen, software, { width: 1920, height: 1080 }, regions));
      try {
        execFileSync(ffmpeg, ["-v", "error", "-hwaccel", "d3d11va", "-i", screen, "-f", "null", "-"], { stdio: "pipe" });
      } catch {
        // No Direct3D 11 decoder on this machine (the app then decodes in software).
        return skip();
      }
      // Where the GPU decodes, the masked track's own arguments must work there too.
      const gpu = path.join(dir, "gpu.mp4");
      execFileSync(ffmpeg, maskArgs(screen, gpu, { width: 1920, height: 1080 }, regions, 2, "d3d11va"), { stdio: "pipe" });
      expect(decoded(gpu).equals(decoded(software))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("scales a 16:9 screen of any size to 1920×1080 before masking, like the analysis", () => {
    const regions = keptRegions({ width: 1920, height: 1080 }, minimap)!;
    for (const [width, height] of [[2560, 1440], [3840, 2160], [1600, 900], [1366, 768]]) {
      const args = maskArgs("in.mp4", "out.mp4", { width, height }, regions);
      const graph = args[args.indexOf("-filter_complex") + 1];
      expect(graph.startsWith("[0:v]fps=2,scale=1920:1080:flags=area,format=yuv444p[fit];[fit]drawbox=")).toBe(true);
    }
  });

  it("rebuilds a 16:10 screen surface by surface: right-pinned ones move by the missing width, centred ones by half", () => {
    const regions = keptRegions({ width: 1920, height: 1080 }, minimap)!;
    const args = maskArgs("in.mp4", "out.mp4", { width: 2560, height: 1600 }, regions);
    const graph = args[args.indexOf("-filter_complex") + 1];
    // 2560×1600 at 1080 px high is 1728 px wide: 192 px narrower than 1920.
    expect(graph).toContain("scale=1728:1080:flags=area");
    const hud = regions.find((r) => r.name === "hud")!;
    const top = regions.find((r) => r.name === "top")!;
    expect(graph).toContain(`crop=${hud.width}:${hud.height}:${hud.x - 96}:${hud.y}`);
    expect(graph).toContain(`overlay=${hud.x}:${hud.y}`);
    expect(graph).toContain(`crop=${top.width}:${top.height}:${top.x - 192}:${top.y}`);
  });
});
