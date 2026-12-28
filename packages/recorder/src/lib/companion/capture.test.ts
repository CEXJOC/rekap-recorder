import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureNoticeText, gameClockStarted, probeEncoder, ScreenRecorder, type CaptureNotice } from "./capture";
import { run, type RunResult } from "./process";

const result = (over: Partial<RunResult> = {}): RunResult => ({
  code: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  ...over,
});

/** A fake ffmpeg: the encoder list, then one result per encode test. */
function fakeRun(list: RunResult, encodes: Record<string, RunResult>) {
  const calls: string[][] = [];
  const run = async (_command: string, args: string[]) => {
    calls.push(args);
    if (args.includes("-encoders")) return list;
    const encoder = args[args.indexOf("-c:v") + 1];
    return encodes[encoder] ?? result({ code: 1, stderr: "no device" });
  };
  return { run, calls };
}

const listing = [
  " V....D libx264              libx264 H.264",
  " V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)",
].join("\n");

describe("probeEncoder", () => {
  it("tests only the listed encoders when the list works", async () => {
    const { run, calls } = fakeRun(result({ stdout: listing }), {
      h264_nvenc: result(),
    });
    const probe = await probeEncoder("ffmpeg", { fps: 30, monitor: 0, run });
    expect(probe.encoder).toBe("h264_nvenc");
    expect(probe.listError).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it("still tests every encoder when the list times out under load", async () => {
    const { run } = fakeRun(result({ code: null, timedOut: true }), {
      h264_qsv: result(),
    });
    const probe = await probeEncoder("ffmpeg", { fps: 30, monitor: 0, run });
    expect(probe.listError).toMatch(/timed out/);
    expect(probe.attempts.map((a) => a.encoder)).toEqual([
      "h264_nvenc",
      "h264_amf",
      "h264_qsv",
    ]);
    expect(probe.encoder).toBe("h264_qsv");
  });

  it("reports an empty list instead of failing silently", async () => {
    const { run } = fakeRun(result({ stdout: "" }), {});
    const probe = await probeEncoder("ffmpeg", { fps: 30, monitor: 0, run });
    expect(probe.encoder).toBeNull();
    expect(probe.listError).toBeDefined();
    expect(probe.attempts.length).toBeGreaterThan(0);
  });
});

describe("capture notices", () => {
  it("waits for the game clock: the loading screen holds it at 0.04 s", () => {
    const loading = [{ gameTime: 0.04 }, { gameTime: 0.04 }, { gameTime: 0.04 }];
    expect(gameClockStarted([])).toBe(false);
    expect(gameClockStarted(loading)).toBe(false);
    expect(gameClockStarted([...loading, { gameTime: 0.98 }])).toBe(true);
    // A recording started mid-game: running from its first sample.
    expect(gameClockStarted([{ gameTime: 612.4 }])).toBe(true);
  });
  it("speaks French to the player and leaves ffmpeg's detail to the log", () => {
    const error = "ffmpeg exited with code 0; last ffmpeg message: Error retrieving a packet from demuxer";
    expect(captureNoticeText({ kind: "stopped", error, waitSeconds: 2 })).toBe("La capture d’écran s’est arrêtée ; Rekap la relance dans 2 s.");
    expect(captureNoticeText({ kind: "resumed", error, gapSeconds: 4.04 })).toBe(
      "La capture d’écran a été coupée 4 s puis a repris : la vidéo montre une image figée pendant ce temps.",
    );
    expect(captureNoticeText({ kind: "resumed", error, gapSeconds: 6.7 })).toContain("coupée 6,7 s");
  });
});

// Node throws at once for a program whose name holds a NUL, as it does for one Windows blocks ("spawn UNKNOWN").
describe("a program the system refuses to start", () => {
  const REFUSED = "ff\0mpeg";
  it("is a failed run, not an error nobody catches", async () => {
    expect(await run(REFUSED, [])).toMatchObject({ code: null, timedOut: false, stderr: expect.stringContaining("null bytes") });
    expect((await probeEncoder(REFUSED, { fps: 30, monitor: 0 })).encoder).toBeNull();
  });
  it("is asked again by the screen capture, at its start and after each stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rekap-refused-"));
    const notices: CaptureNotice[] = [];
    const recorder = new ScreenRecorder(REFUSED, { encoder: "h264_nvenc", fps: 30, monitor: 0 }, dir, () => {}, (notice) => notices.push(notice));
    recorder.start();
    await vi.waitFor(() => expect(notices).toMatchObject([{ kind: "stopped", waitSeconds: 2 }, { kind: "stopped", waitSeconds: 5 }]), { timeout: 8000 });
    expect((await recorder.stop()).segments.map((segment) => segment.file)).toEqual(["screen.mkv", "screen-2.mkv"]);
    rmSync(dir, { recursive: true, force: true });
  }, 12_000);
});
