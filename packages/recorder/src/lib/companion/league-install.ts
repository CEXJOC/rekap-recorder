import { readFileSync } from "node:fs";
import path from "node:path";

// Where League is installed on this PC. The recorder reads the client's
// lockfile there (the queue that decides whether a game is recorded) and the
// game's Config/game.cfg (the interface settings). A tester with League
// outside C:\Riot Games recorded nothing (2026-10-26): the lockfile was never
// found, so the recorder waited for the queue the whole game.

export const DEFAULT_LEAGUE_DIR = "C:\\Riot Games\\League of Legends";

/** The Riot Client's record of League's install folder on this PC. */
export const leagueProductSettings = (programData = process.env.ProgramData || "C:\\ProgramData") =>
  path.join(programData, "Riot Games", "Metadata", "league_of_legends.live", "league_of_legends.live.product_settings.yaml");

/** `product_install_full_path` of the Riot Client's product settings, or null. */
export function installPathOf(settings: string) {
  const value = /^product_install_full_path:\s*"?([^"\r\n]+?)"?\s*$/m.exec(settings)?.[1];
  return value ? path.win32.normalize(value) : null;
}

/** LEAGUE_INSTALL_DIR, else the folder the Riot Client installed League in, else Riot's default. */
export function leagueInstallDir(env: Record<string, string | undefined> = process.env, read = (file: string) => readFileSync(file, "utf8")) {
  const configured = env.LEAGUE_INSTALL_DIR?.trim();
  if (configured) return configured;
  try {
    return installPathOf(read(leagueProductSettings(env.ProgramData || undefined))) ?? DEFAULT_LEAGUE_DIR;
  } catch {
    return DEFAULT_LEAGUE_DIR;
  }
}

export const DEFAULT_RIOT_CLIENT = "C:\\Riot Games\\Riot Client\\RiotClientServices.exe";

/** The Riot Client's record of its own installs (`rc_default`, `rc_live`). */
export const riotClientInstalls = (programData = process.env.ProgramData || "C:\\ProgramData") =>
  path.join(programData, "Riot Games", "RiotClientInstalls.json");

/**
 * RIOT_CLIENT_PATH, else the Riot Client the Riot Client recorded, else Riot's
 * default: the replay queue starts League through it, on a PC with Riot Games
 * on D: too.
 */
export function riotClientPath(env: Record<string, string | undefined> = process.env, read = (file: string) => readFileSync(file, "utf8")) {
  const configured = env.RIOT_CLIENT_PATH?.trim();
  if (configured) return configured;
  try {
    const installs = JSON.parse(read(riotClientInstalls(env.ProgramData || undefined))) as Record<string, unknown>;
    const found = [installs.rc_default, installs.rc_live].find((v): v is string => typeof v === "string" && /\.exe$/i.test(v));
    return found ? path.win32.normalize(found) : DEFAULT_RIOT_CLIENT;
  } catch {
    return DEFAULT_RIOT_CLIENT;
  }
}

/**
 * The installed game's version ("16.22.8348910+branch…"), read from its files
 * while the League client is closed; null when not found.
 */
export function installedGameVersion(dir = leagueInstallDir(), read = (file: string) => readFileSync(file, "utf8")): string | null {
  try {
    const version = (JSON.parse(read(path.join(dir, "Game", "content-metadata.json"))) as { version?: unknown }).version;
    return typeof version === "string" && /^\d+\.\d+/.test(version) ? version : null;
  } catch {
    return null;
  }
}
