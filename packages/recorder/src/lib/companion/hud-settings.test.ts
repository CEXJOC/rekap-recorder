import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeHudSnapshot,
  gameCfgSection,
  gameEndWindow,
  HUD_END_WINDOW_MS,
  campClocksSetting,
  HUD_FILE,
  hudGlobalScale,
  minimapSideSetting,
  teamFramesOnLeftSetting,
  readHudSettings,
  recordHudSettings,
  recoveredHudWindow,
} from "./hud-settings";

// The shape of a real game.cfg: CRLF, several sections, a key repeated in another section.
const cfg = (minimapScale: string, flip: string) =>
  [
    "[General]",
    "Width=1920",
    "Height=1080",
    "WindowMode=0",
    "CfgVersion=16.20.1",
    "",
    "[HUD]",
    `MinimapScale=${minimapScale}`,
    "GlobalScale=0.2300",
    `FlipMiniMap=${flip}`,
    "ShowTeamFramesOnLeft=0",
    "",
    "[Replay]",
    "MinimapScale=9",
  ].join("\r\n");

const roots: string[] = [];
const folder = () => {
  const root = mkdtempSync(join(tmpdir(), "rr-hud-settings-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("game.cfg sections", () => {
  it("reads one section's values as written", () => {
    expect(gameCfgSection(cfg("2.7000", "0"), "HUD")).toEqual({
      MinimapScale: "2.7000",
      GlobalScale: "0.2300",
      FlipMiniMap: "0",
      ShowTeamFramesOnLeft: "0",
    });
    expect(gameCfgSection(cfg("2.7000", "0"), "Missing")).toEqual({});
  });
});

describe("hud.json", () => {
  it("keeps the start and end snapshots, with the screen keys only", () => {
    const root = folder();
    const file = join(root, "game.cfg");
    writeFileSync(file, cfg("1.5000", "0"));
    const start = recordHudSettings(root, "start", { file, now: new Date("2026-10-21T16:16:47Z") })!;
    expect(start.hud.MinimapScale).toBe("1.5000");
    expect(start.general).toEqual({ Width: "1920", Height: "1080", WindowMode: "0" });
    expect(describeHudSnapshot(start)).toBe("minimap scale 1.5000, HUD scale 0.2300, 1920x1080");

    writeFileSync(file, cfg("2.7000", "1"));
    recordHudSettings(root, "end", { file, now: new Date("2026-10-21T16:48:00Z") });
    const saved = readHudSettings(root)!;
    expect(saved.file).toBe(file);
    expect(saved.start?.hud.MinimapScale).toBe("1.5000");
    expect(saved.end?.hud.MinimapScale).toBe("2.7000");
    expect(saved.end?.readAt).toBe("2026-10-21T16:48:00.000Z");
    expect(JSON.parse(readFileSync(join(root, HUD_FILE), "utf8")).version).toBe("hud-settings-0.1");
  });

  it("records a null snapshot when game.cfg is missing", () => {
    const root = folder();
    expect(recordHudSettings(root, "start", { file: join(root, "absent.cfg") })).toBeNull();
    expect(readHudSettings(root)).toMatchObject({ start: null, end: null });
  });

  it("keeps a recovered end snapshot only when game.cfg was written in the window", () => {
    const root = folder();
    const file = join(root, "game.cfg");
    writeFileSync(file, cfg("2.7000", "0"));
    const written = Date.parse(statSync(file).mtime.toISOString()); // modifiedAt's precision
    // A later game began before the last write: not this game's settings.
    expect(recordHudSettings(root, "end", { file, writtenWithin: { from: written - 60_000, to: written } })).toBeNull();
    expect(readHudSettings(root)).toBeNull();
    expect(recordHudSettings(root, "end", { file, writtenWithin: { from: written - 60_000, to: Infinity } })?.hud.MinimapScale).toBe("2.7000");
    expect(readHudSettings(root)?.end?.hud.MinimapScale).toBe("2.7000");
  });
});

describe("end snapshot window", () => {
  const session = "2026-10-21T16-16-47Z-KogMaw";
  const startMs = Date.parse("2026-10-21T16:16:47Z");
  // The poll that reports GameEnd (game second 1838.2) comes 1.5 s after it.
  const poll = startMs + 1840_000;
  const samples = [
    { t: startMs + 1000, gameTime: 0.5, events: [{ name: "GameStart", time: 0.1 }] },
    { t: poll, gameTime: 1839.7, events: [{ name: "GameEnd", time: 1838.2 }] },
  ];
  const end = poll - 1500 - 5000; // the event's second, less the clock slack

  it("starts at the game's end, for three minutes, or none without a seen end", () => {
    expect(HUD_END_WINDOW_MS).toBe(3 * 60_000);
    expect(gameEndWindow(samples)).toEqual({ from: end, to: end + HUD_END_WINDOW_MS });
    expect(gameEndWindow(samples.slice(0, 1))).toBeNull();
  });

  it("after a crash, also ends where the next recorded game began", () => {
    expect(recoveredHudWindow(session, samples, [session])).toEqual({ from: end, to: end + HUD_END_WINDOW_MS });
    // A game recorded within the window (the end is at 16:47:20).
    const next = "2026-10-21T16-49-02Z-KogMaw";
    expect(recoveredHudWindow(session, samples, [next, session, "replay-EUW1_8007351716-ae7cec694844"])).toEqual({
      from: end,
      to: Date.parse("2026-10-21T16:49:02Z"),
    });
  });

  it("gives none when the recording stopped before the game ended", () => {
    expect(recoveredHudWindow(session, samples.slice(0, 1), [session])).toBeNull();
    expect(recoveredHudWindow("not-a-session", samples, [])).toBeNull();
  });
});

describe("camp clocks setting", () => {
  const settings = (...values: (string | null)[]) => {
    const snap = (value: string | null) => (value === null ? null : { readAt: "", modifiedAt: "", hud: { MinimapEnableAllTimers: value }, general: {} });
    return { version: "hud-settings-0.1" as const, file: "", start: snap(values[0]), end: snap(values[1] ?? null) };
  };

  it("is on or off when the snapshots agree, changed when they differ, unknown without one", () => {
    expect(campClocksSetting(settings("1", "1"))).toBe("ON");
    expect(campClocksSetting(settings("0", null))).toBe("OFF");
    expect(campClocksSetting(settings("0", "1"))).toBe("CHANGED");
    expect(campClocksSetting(settings(null, null))).toBeNull();
    expect(campClocksSetting(null)).toBeNull();
  });
});

describe("interface scale setting", () => {
  const settings = (...scales: (string | null)[]) => {
    const snap = (scale: string | null) => (scale === null ? null : { readAt: "", modifiedAt: "", hud: { GlobalScale: scale }, general: {} });
    return { version: "hud-settings-0.1" as const, file: "", start: snap(scales[0]), end: snap(scales[1] ?? null) };
  };

  it("takes the larger of the two snapshots, null without one", () => {
    expect(hudGlobalScale(settings("0.4400", "0.4400"))).toBe(0.44);
    // Raised during the game: game.cfg has it only at the end.
    expect(hudGlobalScale(settings("0.2800", "1.0000"))).toBe(1);
    expect(hudGlobalScale(settings(null, "0.5000"))).toBe(0.5);
    expect(hudGlobalScale(settings(null, null))).toBeNull();
    expect(hudGlobalScale(null)).toBeNull();
  });
});

describe("minimap side setting", () => {
  const settings = (...flips: (string | null)[]) => {
    const snap = (flip: string | null) =>
      flip === null
        ? null
        : { readAt: "", modifiedAt: "", hud: { FlipMiniMap: flip }, general: {} };
    return { version: "hud-settings-0.1" as const, file: "", start: snap(flips[0]), end: snap(flips[1] ?? null) };
  };

  it("follows FlipMiniMap when the snapshots agree", () => {
    expect(minimapSideSetting(settings("0", "0"))).toBe("RIGHT");
    expect(minimapSideSetting(settings("1", null))).toBe("LEFT");
  });

  it("gives no side when the setting changed during the game or is unknown", () => {
    expect(minimapSideSetting(settings("0", "1"))).toBeNull();
    expect(minimapSideSetting(settings(null, null))).toBeNull();
    expect(minimapSideSetting(null)).toBeNull();
  });
});

describe("team frames side setting", () => {
  const settings = (...values: (string | undefined)[]) => {
    const snap = (v: string | undefined) => ({ readAt: "", modifiedAt: "", hud: (v === undefined ? {} : { ShowTeamFramesOnLeft: v }) as Record<string, string>, general: {} });
    return { version: "hud-settings-0.1" as const, file: "", start: snap(values[0]), end: snap(values[1]) };
  };
  it("puts the frames on the left when a snapshot says so, else in the row", () => {
    expect(teamFramesOnLeftSetting(settings("0", "1"))).toBe(true);
    expect(teamFramesOnLeftSetting(settings("0", "0"))).toBe(false);
    expect(teamFramesOnLeftSetting(settings(undefined, undefined))).toBe(false);
    expect(teamFramesOnLeftSetting(null)).toBe(false);
  });
});
