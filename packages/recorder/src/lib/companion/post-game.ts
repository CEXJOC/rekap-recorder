// What the companion does with a finished game besides recording it. The
// recorder (capture, Live Client polling, session folders) is the part meant
// to become public (doc/tasks/open-recorder.md); the local review, the Riot
// match download and the minimap analysis stay private and are passed in here
// by scripts/companion/companion.ts. Without hooks the companion only records.
import type { EndReason, Stopper } from "../live/session";
import type { LiveSample } from "../live/types";

type Log = (message: string) => void;

/**
 * Runs one folder at a time; MapAnalysisRunner is the private one. A runner
 * that `retries` (the server's, client.ts) answers `retry`, with why, for a
 * game to send again later, and ends that run's log line with SENT_AGAIN; the
 * recorder then also queues, at each start, the recent games without an
 * analysis recorded since it first did (SERVER_SINCE_FILE).
 */
export type FolderRunner = {
  readonly available: boolean;
  readonly current: string | null;
  readonly retries?: boolean;
  run(dir: string): Promise<{ code: number | null; interrupted: boolean; error?: string; retry?: WaitReason }>;
  interrupt(): void;
};

export const SENT_AGAIN = "sent again later";

/** Why a game waits: no tester code yet, the server busy (429), full (507), or not answering. */
export const WAIT_REASONS = ["no-code", "busy", "full", "no-answer"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

export type PostGame = {
  /** Writes the local review next to the session; `file` marks it as written. */
  review?: { file: string; write(dir: string, samples: LiveSample[]): void };
  /** Background work once the folder is final, cancelled when the companion stops. */
  afterGame?(game: {
    dir: string;
    gameMode?: string;
    first: LiveSample;
    stopper: Stopper;
    log: Log;
    /** A game recovered at the next start, perhaps after others: not among the last few. */
    older?: boolean;
    /** Asked again at a start, long after the game: looks once, without waiting for Riot to publish it. */
    lookOnce?: boolean;
  }): Promise<void>;
  /**
   * Work checked once a minute while no game is recorded, finalized or
   * analysed and the video limit is not running (the game upload,
   * recording-upload.ts). `playing` turns true when a game starts: the work
   * stops at once. `busy` holds folders queued for analysis.
   */
  idle?(work: {
    liveDir: string;
    companionDir: string;
    ffmpeg: string | null;
    busy: () => ReadonlySet<string>;
    playing: () => boolean;
    signal: AbortSignal;
    log: Log;
  }): Promise<void>;
  /** A game whose full videos the video limit deleted: copies of it kept elsewhere go too. */
  videoFreed?(recordingId: string): void;
  /** Folder analysis queued after each game and on request. */
  analysis?: {
    runner: FolderRunner;
    /** Shown when the runner is unavailable. */
    name: string;
    /** Log file the runner writes in the folder. */
    logName: string;
    /** Folders the web app asked to analyse since the last call. */
    takeRequests(): string[];
  };
  /**
   * A game sent while it is played (doc/tasks/analysis-during-game.md):
   * `start` once its in-game masked track is recorded (`track`, described by
   * `masked`); the game's `tick` at each sample; `end` as soon as its capture
   * stopped, before its video is made, with why the recording ended. The hook
   * decides what leaves.
   */
  live?: {
    start(game: { dir: string; track: string; masked: Record<string, unknown>; log: Log }): LiveGame;
  };
};

/** One game sent while it is played (PostGame.live). */
export type LiveGame = {
  tick(): void;
  end(game: { first: LiveSample; gameMode?: string; reason: EndReason }): Promise<void>;
};
