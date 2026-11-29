// The video limit applied while the player has saved none (video-limit.ts).
// The installed app sets DEFAULT_VIDEO_LIMIT_ENV for its server and recorder
// (scripts/desktop/main.ts), so its players keep the 20 latest games' videos
// by default (chosen 2026-10-27). Without it, as with a checkout's server or
// recorder on the team's collector PCs, whose full videos are research data
// until they are in the bucket, nothing is deleted until a limit is saved.
// A file of its own, so the launcher sets it without loading the recorder.

export const DEFAULT_VIDEO_LIMIT = 20;
export const DEFAULT_VIDEO_LIMIT_ENV = "RIFTRECALL_DEFAULT_VIDEO_LIMIT";

/** The limit applied while the player has saved none, or null (all games). */
export function defaultVideoLimit(env: Record<string, string | undefined> = process.env): number | null {
  const games = Number(env[DEFAULT_VIDEO_LIMIT_ENV]);
  return Number.isInteger(games) && games > 0 ? games : null;
}
