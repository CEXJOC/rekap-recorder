import { expect, it } from "vitest";
import path from "node:path";
import {
  DEFAULT_LEAGUE_DIR,
  DEFAULT_RIOT_CLIENT,
  installedGameVersion,
  installPathOf,
  leagueInstallDir,
  leagueProductSettings,
  riotClientInstalls,
  riotClientPath,
} from "./league-install";

// As the Riot Client writes it (C:\ProgramData\Riot Games\Metadata\league_of_legends.live\…).
const settings = (folder: string) =>
  `product_install_full_path: "${folder}"\r\nproduct_install_root: "D:/Riot Games/"\r\nshortcuts: {}\r\n`;

it("finds League where the Riot Client installed it, so a tester with League on D: is recorded", () => {
  const read = (file: string) => {
    expect(file).toBe(leagueProductSettings(String.raw`C:\ProgramData`));
    return settings("D:/Riot Games/League of Legends");
  };
  expect(leagueInstallDir({ ProgramData: String.raw`C:\ProgramData` }, read)).toBe(String.raw`D:\Riot Games\League of Legends`);
  expect(installPathOf(settings("E:/Jeux/League of Legends"))).toBe(String.raw`E:\Jeux\League of Legends`);
});

it("prefers LEAGUE_INSTALL_DIR, and falls back to Riot's default folder", () => {
  const read = () => settings("D:/Riot Games/League of Legends");
  expect(leagueInstallDir({ LEAGUE_INSTALL_DIR: String.raw`F:\LoL` }, read)).toBe(String.raw`F:\LoL`);
  expect(
    leagueInstallDir({}, () => {
      throw new Error("ENOENT");
    }),
  ).toBe(DEFAULT_LEAGUE_DIR);
  expect(leagueInstallDir({}, () => "shortcuts: {}\n")).toBe(DEFAULT_LEAGUE_DIR);
});

it("finds the Riot Client the Riot Client recorded, so the queue starts League on D: too", () => {
  const installs = JSON.stringify({ rc_default: "D:/Riot Games/Riot Client/RiotClientServices.exe", rc_live: "C:/x.exe" });
  const read = (file: string) => {
    expect(file).toBe(riotClientInstalls(String.raw`C:\ProgramData`));
    return installs;
  };
  expect(riotClientPath({ ProgramData: String.raw`C:\ProgramData` }, read)).toBe(String.raw`D:\Riot Games\Riot Client\RiotClientServices.exe`);
  expect(riotClientPath({ RIOT_CLIENT_PATH: String.raw`F:\Riot\RiotClientServices.exe` }, read)).toBe(String.raw`F:\Riot\RiotClientServices.exe`);
  expect(riotClientPath({}, () => "{}")).toBe(DEFAULT_RIOT_CLIENT);
  expect(
    riotClientPath({}, () => {
      throw new Error("ENOENT");
    }),
  ).toBe(DEFAULT_RIOT_CLIENT);
});

it("reads the installed game's version in the folder League is in", () => {
  const read = (file: string) => {
    expect(file).toBe(path.join("D:", "LoL", "Game", "content-metadata.json"));
    return JSON.stringify({ version: "16.22.8348910+branch.releases-16-22" });
  };
  expect(installedGameVersion(path.join("D:", "LoL"), read)).toBe("16.22.8348910+branch.releases-16-22");
  expect(installedGameVersion("x", () => JSON.stringify({ version: "unknown" }))).toBeNull();
  expect(
    installedGameVersion("x", () => {
      throw new Error("ENOENT");
    }),
  ).toBeNull();
});
