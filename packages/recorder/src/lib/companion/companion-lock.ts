// One companion per PC. The app's automation asks for one every 2 s, and a
// companion takes a few seconds to load before it writes status.json: on
// 2026-10-11 two ran at once, each with its own analysis. The status check
// alone could not stop that, so a companion first creates this lock file,
// exclusively; of two started at the same instant only one gets it.
import { readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";

/** A running companion renews its lock this often. */
export const COMPANION_LOCK_BEAT_MS = 15_000;
/** A lock not renewed for this long was left by a companion that is gone. */
export const COMPANION_LOCK_FRESH_MS = 90_000;

type Holder = { pid: number; startedAt: string };
type LockOptions = { isAlive: (pid: number) => boolean; ageMs: (file: string) => number | null };

/** How long ago a lock file was written or renewed, or null without one. */
export function lockFileAgeMs(file: string) {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * The live companion holding the lock, read without taking it, or null. The
 * app asks before starting one: its status.json can be unreadable for a
 * moment while the companion replaces it (Windows), and each start then
 * loaded a second companion that left at once, twice in a game (2026-10-29).
 */
export function companionLockHolder(file: string, options: LockOptions): Holder | null {
  let holder: Holder | null = null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Holder>;
    if (typeof parsed.pid === "number") holder = { pid: parsed.pid, startedAt: String(parsed.startedAt ?? "unknown") };
  } catch {
    return null;
  }
  const age = options.ageMs(file);
  return holder && options.isAlive(holder.pid) && age !== null && age <= COMPANION_LOCK_FRESH_MS ? holder : null;
}

/**
 * Takes the lock, or returns the companion that holds it. A lock whose
 * process is dead, or that was not renewed lately, is taken over at once.
 */
export function claimCompanionLock(
  file: string,
  options: LockOptions & {
    pid?: number;
    now?: () => number;
  },
): { holder: Holder } | { release: () => void } {
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now;
  const mine = `${JSON.stringify({ pid, startedAt: new Date(now()).toISOString() })}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, mine, { flag: "wx" });
      const beat = setInterval(() => {
        try {
          const t = new Date(now());
          utimesSync(file, t, t);
        } catch {}
      }, COMPANION_LOCK_BEAT_MS);
      beat.unref?.();
      return {
        release() {
          clearInterval(beat);
          try {
            if (readFileSync(file, "utf8") === mine) unlinkSync(file);
          } catch {}
        },
      };
    } catch {
      // Held: by a live companion, or left behind.
    }
    const holder = companionLockHolder(file, options);
    if (holder && holder.pid !== pid) return { holder };
    // Gone: removed, then created again exclusively, so of two companions
    // taking over the same stale lock only one gets it.
    try {
      unlinkSync(file);
    } catch {}
  }
  return { holder: { pid: 0, startedAt: "unknown" } };
}
