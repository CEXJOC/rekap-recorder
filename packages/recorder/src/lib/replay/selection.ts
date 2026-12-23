import type { Raster } from "../map/perception/raster";
import type { Box } from "./queue";
import { changedBox, changedShare, panelBox } from "./panel";

/** Times the champion's name is asked for before the replay's own name is. */
export const CHAMPION_TRIES = 4;
const NAME_TRIES = 2;

export type PlayerSelection = {
  /** The name the game answered, "" when it selected nobody. */
  selection: string;
  /** The name it accepted: a player's name stays in memory, never in a log or a file. */
  selectBy: string;
  by: "champion" | "replay name" | null;
  tries: number;
};

/**
 * Selects a player, asking again while the game answers nobody. It often
 * refuses the first request and accepts the same champion in the next replay:
 * with one request, 38 of 306 recordings of patches 16.22 and 16.24 lack the
 * player's panel, against 11 of 664 on 16.20, when a second name followed
 * (2026-12-22). Whether the wait or the other name helped is not known, so
 * both are tried, the champion first.
 */
export async function selectPlayer(
  championName: string,
  ask: (name: string) => Promise<string>,
  replayName: () => Promise<string | null>,
): Promise<PlayerSelection> {
  let tries = 0;
  if (championName)
    for (let i = 0; i < CHAMPION_TRIES; i++) {
      tries++;
      const selection = await ask(championName);
      if (selection) return { selection, selectBy: championName, by: "champion", tries };
    }
  const name = await replayName().catch(() => null);
  if (name)
    for (let i = 0; i < NAME_TRIES; i++) {
      tries++;
      const selection = await ask(name);
      if (selection) return { selection, selectBy: name, by: "replay name", tries };
    }
  return { selection: "", selectBy: "", by: null, tries };
}

/**
 * The name the open replay shows for a team's champion (/liveclientdata/playerlist).
 * The champion is matched by its internal name: the displayed one is
 * translated ("Wukong" for MonkeyKing). Null unless exactly one player fits.
 */
export function replayPlayerName(players: unknown, teamId: number, championName: string): string | null {
  if (!Array.isArray(players) || !championName) return null;
  const team = teamId === 100 ? "ORDER" : "CHAOS";
  const raw = `game_character_displayname_${championName}`.toLowerCase();
  const found = players.filter((p) => p?.team === team && String(p?.rawChampionName ?? "").toLowerCase() === raw);
  const name: unknown = found.length === 1 ? found[0].riotIdGameName : null;
  return typeof name === "string" && name.trim() ? name : null;
}

export type SelectionSample = { at: number; without: Raster; withPanel: Raster };

/** Samples arrive newest first, paired at the same game second. A selection
 * drop in the final frame must not discard a panel visible just before it. */
export function findSelectedPanel(
  samples: Iterable<{ at: number; without: Raster; withPanel: Raster }>,
  searchArea: Box,
  strips: Record<string, Box>,
  minimum: { width: number; height: number },
  maxStripChange: number,
) {
  for (const sample of samples) {
    const { without, withPanel } = sample;
    if (without.width !== withPanel.width || without.height !== withPanel.height) continue;
    const changed = changedBox(without, withPanel, searchArea);
    if (!changed || changed.width < minimum.width || changed.height < minimum.height) continue;
    const changedInStrips = Object.fromEntries(
      Object.entries(strips).map(([name, box]) => [name, Number(changedShare(without, withPanel, box).toFixed(4))]),
    );
    if (Object.values(changedInStrips).some((share) => share > maxStripChange)) continue;
    return { ...sample, changed, changedInStrips, box: panelBox(changed, without) };
  }
  return null;
}
