// Reading the Riot match and timeline files of a game folder. Saved
// gzip-compressed (match.json.gz, timeline.json.gz: about a tenth of the
// size); plain .json files, such as those of the dataset pipeline, are read
// too. Writing, with the team's pseudonymization, is game-files.ts: this file
// imports nothing from src/lib/share, so the own-replay import and the
// extraction fingerprints (strength-table.ts, value-rows-files.ts) do not
// follow the sharing code.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const hasGameFile = (dir: string, name: string) =>
  existsSync(path.join(dir, name)) || existsSync(path.join(dir, `${name}.gz`));

export function readGameFile<T>(dir: string, name: string): T {
  const plain = path.join(dir, name);
  if (existsSync(plain)) return JSON.parse(readFileSync(plain, "utf8")) as T;
  return JSON.parse(
    gunzipSync(readFileSync(`${plain}.gz`)).toString("utf8"),
  ) as T;
}
