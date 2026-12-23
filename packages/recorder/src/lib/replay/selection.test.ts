import { describe, expect, it } from "vitest";
import { blank, type Raster } from "../map/perception/raster";
import { CHAMPION_TRIES, findSelectedPanel, replayPlayerName, selectPlayer } from "./selection";

const search = { x: 0, y: 40, width: 150, height: 80 };
const panel = { x: 10, y: 60, width: 80, height: 40 };
const strips = { scoreboard: { x: 150, y: 0, width: 50, height: 30 } };
const minimum = { width: 60, height: 30 };
const without = blank(200, 120, [120, 120, 120]);

function fill(frame: Raster, box: typeof panel, value: number) {
  for (let y = box.y; y < box.y + box.height; y++)
    for (let x = box.x; x < box.x + box.width; x++)
      frame.data.fill(value, (y * frame.width + x) * 3, (y * frame.width + x) * 3 + 3);
}

function selected() {
  const frame = blank(200, 120, [120, 120, 120]);
  fill(frame, panel, 20);
  return frame;
}

describe("replay selection calibration", () => {
  it("uses a same-time earlier pair when the final frame drops the selection", () => {
    const visible = selected();
    const result = findSelectedPanel([
      { at: 600, without, withPanel: without },
      { at: 599.5, without, withPanel: visible },
      { at: 599, without, withPanel: selected() },
    ], search, strips, minimum, 0.005);
    expect(result).toMatchObject({ at: 599.5, changed: panel, changedInStrips: { scoreboard: 0 } });
    expect(result?.withPanel).toBe(visible);
  });

  it("keeps the final pair when it already passes", () => {
    const result = findSelectedPanel([
      { at: 600, without, withPanel: selected() },
      { at: 599.5, without, withPanel: selected() },
    ], search, strips, minimum, 0.005);
    expect(result?.at).toBe(600);
  });

  it("rejects a panel that changes another retained interface strip", () => {
    const unsafe = selected();
    fill(unsafe, strips.scoreboard, 0);
    expect(findSelectedPanel([{ at: 600, without, withPanel: unsafe }], search, strips, minimum, 0.005)).toBeNull();
  });

  it("does not fabricate a panel from absent, tiny or mismatched frames", () => {
    const tiny = selected();
    fill(tiny, panel, 120);
    fill(tiny, { x: 10, y: 60, width: 10, height: 10 }, 20);
    expect(findSelectedPanel([
      { at: 600, without, withPanel: without },
      { at: 599.5, without, withPanel: tiny },
      { at: 599, without, withPanel: blank(100, 120) },
    ], search, strips, minimum, 0.005)).toBeNull();
  });
});

describe("selecting the player", () => {
  /** A game that answers `name` from its `from`th request on, and nobody before or otherwise. */
  function game(name: string, from: number, answer = "Someone") {
    const asked: string[] = [];
    let requests = 0;
    return {
      asked,
      ask: async (request: string) => {
        asked.push(request);
        return request === name && ++requests >= from ? answer : "";
      },
    };
  }
  const nameNotRead = async (): Promise<string | null> => {
    throw new Error("the replay's names were read");
  };

  it("asks once when the game answers at once", async () => {
    const { ask, asked } = game("Ezreal", 1);
    expect(await selectPlayer("Ezreal", ask, nameNotRead)).toEqual({ selection: "Someone", selectBy: "Ezreal", by: "champion", tries: 1 });
    expect(asked).toEqual(["Ezreal"]);
  });

  it("asks for the champion again before reading any player's name", async () => {
    let read = 0;
    const { ask } = game("Ezreal", CHAMPION_TRIES);
    const found = await selectPlayer("Ezreal", ask, async () => (read++, "Someone"));
    expect(found).toMatchObject({ selectBy: "Ezreal", by: "champion", tries: CHAMPION_TRIES });
    expect(read).toBe(0);
  });

  it("falls back to the name the replay shows, and re-selects by the name that worked", async () => {
    const { ask } = game("Someone", 2);
    expect(await selectPlayer("Ezreal", ask, async () => "Someone")).toEqual({
      selection: "Someone",
      selectBy: "Someone",
      by: "replay name",
      tries: CHAMPION_TRIES + 2,
    });
  });

  it("gives up without a name, and when the replay does not answer", async () => {
    const nobody = { selection: "", selectBy: "", by: null, tries: CHAMPION_TRIES };
    expect(await selectPlayer("Ezreal", async () => "", async () => null)).toEqual(nobody);
    expect(await selectPlayer("Ezreal", async () => "", nameNotRead)).toEqual(nobody);
  });
});

describe("the name a replay shows", () => {
  const player = (team: string, champion: string, riotIdGameName: string, championName = champion) => ({
    team,
    championName,
    rawChampionName: `game_character_displayname_${champion}`,
    riotIdGameName,
  });
  const players = [
    player("ORDER", "Jax", "Blue top"),
    player("ORDER", "MonkeyKing", "Blue jungle", "Wukong"),
    player("CHAOS", "Chogath", "Red top", "Cho'Gath"),
  ];

  it("finds the player by team and internal champion name", () => {
    expect(replayPlayerName(players, 100, "MonkeyKing")).toBe("Blue jungle");
    expect(replayPlayerName(players, 200, "ChoGath")).toBe("Red top");
  });

  it("names nobody on the other team, twice, without a name or without a list", () => {
    expect(replayPlayerName(players, 200, "Jax")).toBeNull();
    expect(replayPlayerName([...players, player("ORDER", "Jax", "Again")], 100, "Jax")).toBeNull();
    expect(replayPlayerName([player("ORDER", "Jax", " ")], 100, "Jax")).toBeNull();
    expect(replayPlayerName([player("ORDER", "Jax", "Blue top")], 100, "")).toBeNull();
    expect(replayPlayerName({ errorCode: "NOT_FOUND" }, 100, "Jax")).toBeNull();
    expect(replayPlayerName([null, {}], 100, "Jax")).toBeNull();
  });
});
