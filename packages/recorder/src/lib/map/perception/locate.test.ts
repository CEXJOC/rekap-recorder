import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { locateMinimap, locateMinimapOnScreen, minimapReference, SURE_MINIMAP_SCORE } from "./locate";
import { blank, Raster, resample, toRaster } from "./raster";

// Noisy 960×540 screens (a different noise each frame, like a moving game),
// or flat ones, with the minimap terrain pasted at (x, y), or none.
function screens(x: number | null, y: number, size: number, count = 3, flat = false): Raster[] {
  let seed = 11;
  const next = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const map = toRaster(resample(minimapReference(), size, size));
  return Array.from({ length: count }, () => {
    const frame = blank(960, 540);
    for (let i = 0; i < frame.data.length; i++) frame.data[i] = flat ? 50 : 40 + 60 * next();
    if (x !== null)
      for (let row = 0; row < size; row++)
        frame.data.set(
          map.data.subarray(row * size * 3, (row + 1) * size * 3),
          ((y + row) * 960 + x) * 3,
        );
    return frame;
  });
}

const near = (found: { x: number; y: number; size: number }, x: number, y: number, size: number) => {
  expect(Math.abs(found.x - x)).toBeLessThanOrEqual(2);
  expect(Math.abs(found.y - y)).toBeLessThanOrEqual(2);
  expect(Math.abs(found.size - size)).toBeLessThanOrEqual(3);
};

describe("minimap on screen", () => {
  it("finds a bottom-right minimap of any size", () => {
    for (const size of [144, 152, 182]) {
      const { found } = locateMinimapOnScreen(screens(952 - size, 532 - size, size), { minScore: 0.4 });
      expect(found?.side).toBe("RIGHT");
      near(found!, 952 - size, 532 - size, size);
    }
  });

  it("finds the exact square, whatever its size", () => {
    for (const size of [172, 173, 174, 175, 176, 177]) {
      const { found } = locateMinimapOnScreen(screens(951 - size, 531 - size, size), { minScore: 0.4 });
      expect(found).toMatchObject({ x: 951 - size, y: 531 - size, size });
    }
  });

  it("keeps the square of the search's own steps for replay recordings", () => {
    // Beside them, the square found before the search had its last step.
    for (const [size, before] of [[172, 172], [173, 172], [175, 174], [177, 176]]) {
      const [frame] = screens(951 - size, 531 - size, size, 1);
      const found = locateMinimap(frame, { minSize: 65, maxSize: 324, exact: false });
      expect(found).toMatchObject({ x: 951 - size, y: 531 - size, size: before });
    }
    expect(readFileSync(new URL("../../../../scripts/replay/replay-capture.ts", import.meta.url), "utf8")).toMatch(/locateMinimap\([^;]*exact: false/);
  });

  it("finds a minimap flipped to the bottom-left, with or without the setting", () => {
    for (const first of ["LEFT", "RIGHT"] as const) {
      const { found } = locateMinimapOnScreen(screens(8, 380, 150), { first, minScore: 0.4 });
      expect(found?.side).toBe("LEFT");
      near(found!, 8, 380, 150);
    }
  });

  it("searches the other side when the first has no candidate at all", () => {
    // A flat bottom-right gives the locator nothing to score.
    const { found } = locateMinimapOnScreen(screens(8, 380, 150, 3, true), { minScore: 0.4 });
    expect(found?.side).toBe("LEFT");
    near(found!, 8, 380, 150);
  });

  it("does not keep a weak match in the first corner over the minimap in the other", () => {
    // Bottom-right: the terrain under heavy fixed noise, scoring between
    // minScore and SURE_MINIMAP_SCORE like a game scene could; bottom-left:
    // the minimap.
    const weak = (frames: Raster[]) => {
      let seed = 5;
      const next = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      const map = toRaster(resample(minimapReference(), 150, 150));
      const noisy = map.data.map((v) => Math.max(0, Math.min(255, Math.round(v + 400 * (next() - 0.5)))));
      for (const frame of frames)
        for (let row = 0; row < 150; row++) frame.data.set(noisy.subarray(row * 450, (row + 1) * 450), ((380 + row) * 960 + 800) * 3);
      return frames;
    };
    const alone = locateMinimapOnScreen(weak(screens(null, 0, 0)), { minScore: 0.4 });
    expect(alone.found?.side).toBe("RIGHT");
    expect(alone.best).toBeGreaterThanOrEqual(0.4);
    expect(alone.best).toBeLessThan(SURE_MINIMAP_SCORE);
    const { found } = locateMinimapOnScreen(weak(screens(8, 380, 150)), { first: "RIGHT", minScore: 0.4 });
    expect(found?.side).toBe("LEFT");
    near(found!, 8, 380, 150);
  });

  it("still finds the right-hand minimap when the setting says left", () => {
    const { found } = locateMinimapOnScreen(screens(800, 380, 150), { first: "LEFT", minScore: 0.4 });
    expect(found?.side).toBe("RIGHT");
    near(found!, 800, 380, 150);
  });

  it("finds nothing on screens without a minimap, with the best score seen", () => {
    const { found, best } = locateMinimapOnScreen(screens(null, 0, 0), { minScore: 0.4 });
    expect(found).toBeNull();
    expect(best).toBeLessThan(0.4);
  });
});
