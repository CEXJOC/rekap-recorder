import { describe, expect, it } from "vitest";
import { blank, crop, keepOnly, type Raster } from "./raster";

// The per-pixel copy crop() used before its row copies (2026-10-25).
function cropByPixel(r: Raster, x: number, y: number, width: number, height: number): Raster {
  const out = { width, height, data: new Uint8Array(width * height * 3) };
  for (let row = 0; row < height; row++) {
    const sy = y + row;
    if (sy < 0 || sy >= r.height) continue;
    for (let col = 0; col < width; col++) {
      const sx = x + col;
      if (sx < 0 || sx >= r.width) continue;
      const s = (sy * r.width + sx) * 3,
        d = (row * width + col) * 3;
      out.data[d] = r.data[s];
      out.data[d + 1] = r.data[s + 1];
      out.data[d + 2] = r.data[s + 2];
    }
  }
  return out;
}

describe("raster", () => {
  it("fills a blank raster with its colour, black by default", () => {
    expect([...blank(2, 1).data]).toEqual([0, 0, 0, 0, 0, 0]);
    expect([...blank(2, 1, [1, 2, 3]).data]).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it("crops as the per-pixel copy did, inside, across and outside the edges", () => {
    const r = { width: 7, height: 5, data: Uint8Array.from({ length: 7 * 5 * 3 }, (_, i) => (i * 37) % 251) };
    for (const [x, y, w, h] of [
      [0, 0, 7, 5],
      [2, 1, 3, 3],
      [-2, -1, 5, 4],
      [4, 3, 6, 6],
      [-3, 2, 14, 2],
      [9, 0, 2, 2],
      [0, -6, 3, 2],
      [1.5, 0.5, 3, 2],
    ])
      expect(crop(r, x, y, w, h), `${x},${y} ${w}x${h}`).toStrictEqual(cropByPixel(r, x, y, w, h));
  });

  it("keeps an area and blacks out the rest, clipped to the image", () => {
    const r = { width: 4, height: 3, data: Uint8Array.from({ length: 4 * 3 * 3 }, (_, i) => i + 1) };
    const pixel = (k: Raster, x: number, y: number) => [...k.data.subarray((y * 4 + x) * 3, (y * 4 + x) * 3 + 3)];
    const kept = keepOnly(r, { x: 1, y: 1, width: 9, height: 1 });
    expect([kept.width, kept.height]).toEqual([4, 3]);
    for (let y = 0; y < 3; y++)
      for (let x = 0; x < 4; x++) expect(pixel(kept, x, y), `${x},${y}`).toEqual(y === 1 && x >= 1 ? pixel(r, x, y) : [0, 0, 0]);
    expect([...keepOnly(r, { x: 5, y: 0, width: 2, height: 3 }).data].every((v) => v === 0)).toBe(true);
  });
});
