// The companion: waits for a League game, records the Live Client Data API
// (src/lib/live/session.ts) and the screen (capture.ts), and when the game
// ends goes back to waiting for the next one while it finalizes the session
// folder in the background and hands it to the post-game hooks (local
// review, match download, minimap analysis: post-game.ts). Post-game review
// only: nothing is shown in game,
// and the game process is never touched (official local API + Desktop
// Duplication, like OBS or ShadowPlay). See doc/COMPANION.md.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { liveGamesOnly } from "./live-games-only";
import { recordedQueuesOnly } from "./recorded-queues";
import { claimCompanionLock } from "./companion-lock";
import {
  createLiveClient,
  EndReason,
  endMessage,
  LiveSessionInfo,
  readSamples,
  recordLiveSession,
  Stopper,
  type LiveClient,
} from "../live/session";
import { gameOver, gameStartMs, sameGame, sawGameEnd } from "../live/game-over";
import { LiveSample } from "../live/types";
import {
  CaptureRecording,
  captureNoticeText,
  finalizeVideo,
  gameClockStarted,
  probeEncoder,
  readRecording,
  ScreenInfo,
  ScreenRecorder,
  segmentFile,
  type VideoWait,
} from "./capture";
import { SPREAD_WARNING_SECONDS } from "./clock";
import { isStaleControl, parseStopRequest } from "./control";
import { CaptureArea, EncoderName } from "./encoder";
import {
  describeHudSnapshot,
  gameEndWindow,
  HUD_FILE,
  hudGlobalScale,
  readHudSettings,
  readHudSnapshot,
  recordHudSettings,
  recoveredHudWindow,
} from "./hud-settings";
import { finishLiveMasked, knownProfile, liveMaskedJson } from "./live-masked";
import { lcuRequest } from "./league-client";
import { leagueInstallDir } from "./league-install";
import { applyVideoLimit, KEPT_FILE, recordingVideos } from "./video-limit";
import { analysisSegmentFile, FRONT_HEARTBEAT_MS, type AnalysisTrackProfile } from "./analysis-track";
import { MASKED_FILE, writeMaskedScreen } from "./masked-screen";
import { SENT_AGAIN, type FolderRunner, type LiveGame, type PostGame } from "./post-game";
import { grabFrame, minimapArea } from "./minimap-area";
import { lowerPriority } from "./process";
import { gameDisplay } from "./game-display";
import { notInFrontSpans, watchGameFront } from "./game-front";
import { gapSeconds } from "./segments";
import type { WaitReason } from "./post-game";
import {
  analysisCanContinue,
  CompanionEvent,
  initialMachine,
  shouldAnalyze,
  transition,
} from "./state";
import {
  initialStatus,
  pidAlive,
  readJson,
  runningInstance,
  StatusWriter,
} from "./status";

export type Log = (message: string) => void;
export const timestamped: Log = (message) =>
  console.log(`[${new Date().toISOString()}] ${message}`);

export type VideoOptions = {
  enabled: boolean;
  /** ffmpeg binary (ffmpeg-static by default). */
  ffmpeg: string | null;
  fps: number;
  /** ddagrab output_idx. */
  monitor: number;
  autoMonitor?: boolean;
  /** Tried first; the usual fallback order follows. */
  encoder?: EncoderName;
  /** Record only the minimap square, found on screen at game start. */
  minimapOnly: boolean;
  /** The minimap square, when given instead of found (--area). */
  area?: CaptureArea;
  /** After the game, also write masked.mp4: only the surfaces Rekap reads (masked-screen.ts). */
  masked?: boolean;
  /**
   * Also record the masked track during the game (live-masked.ts), at the
   * minimap of the latest game with the same settings; full-screen NVENC only.
   * For now beside masked.mp4, to compare the analyses of both.
   */
  maskedLive?: boolean;
  /** Both masked tracks without any loss (masked-screen.ts MASKED_NO_LOSS_VERSION): about four times larger. */
  maskedNoLoss?: boolean;
  /** Experimental; never selected automatically for analysis. */
  analysisProfile?: AnalysisTrackProfile;
};

/** How often --minimap-only looks for the minimap until it is on screen. */
const LOCATE_EVERY_MS = 5_000;

/**
 * Seconds between two looks for a working encoder in a game's first minutes,
 * when none answered as it started (the switch to full screen, a busy PC):
 * about three minutes in all, then the game stays without video.
 */
const ENCODER_AGAIN_SECONDS = [5, 10, 20, 40, 60, 60];

/**
 * A game the analysis server cannot take is sent again after 5 minutes, then
 * twice as long each time, at most 6 hours apart. At each start, a runner that
 * retries (post-game.ts) also gets the ten newest games of the last 14 days
 * with a video and no analysis, recorded since SERVER_SINCE_FILE.
 */
const RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 6 * 3_600_000;
const retryAfter = (tries: number) => Math.min(RETRY_MS * 2 ** tries, MAX_RETRY_MS);
const AT_START_DAYS = 14;
const AT_START_GAMES = 10;

/** A recording's start from its folder name (2026-11-02T21-46-49Z-Viktor), or NaN. */
const startedMs = (name: string) => Date.parse(name.slice(0, 20).replace(/T(\d\d)-(\d\d)-(\d\d)Z$/, "T$1:$2:$3Z"));

/**
 * In the recorder's folder: `{ since }`, written once, the first time this PC
 * queued games at start for the server's runner. A game recorded before was
 * recorded under texts that did not say it leaves: never sent by that pass,
 * only by « Relancer l'analyse ». Sending them is the founders' decision.
 */
export const SERVER_SINCE_FILE = "server-analysis-since.json";

/** The time in SERVER_SINCE_FILE, written now when missing or unreadable; Infinity when it cannot be written. */
function serverSince(statusDir: string, log: Log) {
  const file = join(statusDir, SERVER_SINCE_FILE);
  try {
    const since = Date.parse(JSON.parse(readFileSync(file, "utf8")).since);
    if (Number.isFinite(since)) return since;
  } catch {
    // Missing or damaged: from now.
  }
  const now = Date.now();
  try {
    writeFileSync(file, `${JSON.stringify({ since: iso(now) })}\n`);
    return now;
  } catch (error) {
    log(`Cannot write ${file}: ${errorText(error)}; no game queued at start.`);
    return Infinity;
  }
}

/** The last run in an analysis log failed for good, not to be sent again. */
function failedForGood(log: string) {
  try {
    const tail = readFileSync(log, "utf8").slice(-8192);
    const last = tail.slice(tail.lastIndexOf("=== "));
    return /exit code [1-9]/.test(last) && !last.includes(SENT_AGAIN);
  } catch {
    return false;
  }
}

const describeArea = (a: CaptureArea) =>
  `${a.width}x${a.height} at (${a.x}, ${a.y})`;

/**
 * The minimap square of the current screen, or null. Locating takes about a
 * second of this process's time, once per game.
 */
async function locateOnScreen(ffmpeg: string, monitor: number) {
  const found = minimapArea(await grabFrame(ffmpeg, monitor));
  return found
    ? {
        area: {
          x: found.x,
          y: found.y,
          width: found.width,
          height: found.height,
        },
        score: found.score,
      }
    : null;
}

export type CompanionOptions = {
  url: URL;
  interval: number;
  endAfter: number;
  disconnectGraceMs?: number;
  /** Session folders (.data/live). */
  outDir: string;
  label: string;
  /** status.json and control.json (.data/companion). */
  statusDir: string;
  video: VideoOptions;
  /** Repository root, for scripts/companion/game-display.ps1. */
  root: string;
  /** Review, match download and analysis; none means record only. */
  postGame: PostGame;
  /** Process start (ms); stop requests older than this are ignored. */
  startedAtMs: number;
  expectedRiotId?: string;
  log?: Log;
};

const iso = (ms: number) => new Date(ms).toISOString();
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** A recorded game without its Riot files is asked again at each start for this long, at most RIOT_AGAIN_PER_START a start. */
const RIOT_AGAIN_DAYS = 14;
const RIOT_AGAIN_PER_START = 5;

/** A recording folder's start time from its name (2026-11-02T21-46-49Z-Viktor), or NaN. */
const folderStartMs = (name: string) => Date.parse(name.slice(0, 20).replace(/T(\d\d)-(\d\d)-(\d\d)Z$/, "T$1:$2:$3Z"));

/** What the League client says the player is doing (its gameflow phase); null when it cannot be asked. */
const leaguePhase = async () => {
  const session = await lcuRequest<{ phase?: unknown }>("/lol-gameflow/v1/session").catch(() => null);
  return typeof session?.phase === "string" ? session.phase : null;
};

/** The game mode the Live Client gave as the game started (meta.json), when readable. */
function recordedGameMode(dir: string): string | undefined {
  try {
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { payload?: { gameData?: { gameMode?: unknown } } };
    const mode = meta.payload?.gameData?.gameMode;
    return typeof mode === "string" ? mode : undefined;
  } catch {
    return undefined;
  }
}

function describeScreen(screen: ScreenInfo): string[] {
  const offset =
    screen.clockOffsetSeconds === null
      ? "no clock offset (no samples during the video)"
      : `game time = video time ${screen.clockOffsetSeconds >= 0 ? "+" : "-"} ${Math.abs(screen.clockOffsetSeconds).toFixed(2)} s (spread ${screen.clockOffsetSpread?.toFixed(2)} s)`;
  const lines = [
    `Video ${screen.file}: ${screen.width}x${screen.height}, ${screen.durationSeconds?.toFixed(1)} s, ${screen.encoder}; ${offset}.`,
  ];
  if ((screen.clockOffsetSpread ?? 0) > SPREAD_WARNING_SECONDS)
    lines.push(
      "  The clock offset is not constant (pause, reconnect or capture stall): video/game alignment is approximate.",
    );
  if (screen.gaps.length)
    lines.push(
      `  Capture restarted ${screen.gaps.length} time(s): ${gapSeconds(screen.gaps).toFixed(1)} s of the video show a frozen frame (${screen.gaps.map((g) => `${g.startSeconds.toFixed(1)}–${g.endSeconds.toFixed(1)} s`).join(", ")}).`,
    );
  if (screen.extraFiles?.length)
    lines.push(
      `  Separate capture files: ${screen.extraFiles.map((f) => f.file).join(", ")}.`,
    );
  if (screen.error) lines.push(`  ${screen.error}`);
  return lines;
}

/** The game's interface settings into the session's hud.json; never stops a recording. */
function noteHudSettings(
  dir: string,
  phase: "start" | "end",
  log: Log,
  writtenWithin?: { from: number; to: number },
) {
  try {
    const snapshot = recordHudSettings(dir, phase, { writtenWithin });
    if (phase === "start")
      log(
        snapshot
          ? `Interface settings: ${describeHudSnapshot(snapshot)}.`
          : "Interface settings unknown: game.cfg not found (set LEAGUE_INSTALL_DIR).",
      );
    return snapshot;
  } catch (error) {
    log(`Could not save ${HUD_FILE}: ${errorText(error)}`);
    return null;
  }
}

/** How often the end snapshot looks for the game's write of game.cfg. */
const HUD_END_POLL_MS = 5_000;

/**
 * The end snapshot, once the game has written game.cfg after its end (it
 * does when it closes, possibly after the remux): polled until the end of
 * gameEndWindow, a stop or the next game's start. Without that write, end
 * stays null, never a value the game wrote before or a later game wrote.
 */
async function noteHudEnd(dir: string, samples: LiveSample[], stopper: Stopper, nextGame: () => boolean, log: Log) {
  const window = gameEndWindow(samples);
  if (!window) return log("Interface settings at the end unknown: the game's end was not seen.");
  while (!stopper.stopped && !nextGame()) {
    if (noteHudSettings(dir, "end", log, window)) return;
    if (Date.now() >= window.to) break;
    await stopper.sleep(HUD_END_POLL_MS);
  }
  log(`Interface settings at the end unknown: game.cfg not written after ${basename(dir)} ended.`);
}

/** How long the end of a game waits for its live analysis's last bytes. */
const LIVE_END_WAIT_MS = 20_000;

type Game = {
  info: LiveSessionInfo;
  samples: LiveSample[];
  capture: Promise<ScreenRecorder | null>;
  /** Whether League's window is in front, logged while the game records (game-front.ts). */
  front: { stop: () => void } | null;
};

/** A game whose capture has stopped and whose video is still to be made. */
type Ended = { game: Game; recording: CaptureRecording | null };

/** A recording ready for its review: `hasVideo`, its video was made; `older`, recovered at a later start. */
type Recorded = { dir: string; samples: LiveSample[]; gameMode?: string; hasVideo: boolean; older?: boolean };

/** Between two looks at whether the game of a recording that stopped early is over. */
const OVER_EVERY_MS = 15_000;
/** The League client answers in a few milliseconds, or is not waited for. */
const LEAGUE_ANSWER_MS = 3_000;

export async function runCompanion(options: CompanionOptions): Promise<number> {
  const log = options.log ?? timestamped;
  const { video, statusDir } = options;
  const statusPath = join(statusDir, "status.json");
  const controlPath = join(statusDir, "control.json");
  mkdirSync(statusDir, { recursive: true });
  mkdirSync(options.outDir, { recursive: true });

  // Exclusive, unlike status.json: two companions started together cannot both run.
  const lock = claimCompanionLock(join(statusDir, "companion.lock"), {
    isAlive: pidAlive,
    ageMs: (file) => {
      try {
        return Date.now() - statSync(file).mtimeMs;
      } catch {
        return null;
      }
    },
  });
  if ("holder" in lock) {
    console.error(
      `Another companion is already running (pid ${lock.holder.pid}, started ${lock.holder.startedAt}). Stop it first (Ctrl+C in its window, or the app's stop button).`,
    );
    return 1;
  }
  process.once("exit", lock.release);
  const other = runningInstance(readJson(statusPath), {
    now: Date.now(),
    selfPid: process.pid,
    isAlive: pidAlive,
  });
  if (other) {
    lock.release();
    console.error(
      `Another companion is already running (pid ${other.pid}, ${other.state}, updated ${other.updatedAt}). Stop it first (Ctrl+C in its window, or the app's stop button).`,
    );
    return 1;
  }

  let statusErrorShown = false;
  const status = new StatusWriter(
    statusPath,
    {
      ...initialStatus(process.pid),
      ...(process.env.RIFTRECALL_AUTO_ACCOUNT
        ? { automatic: true, accountId: process.env.RIFTRECALL_AUTO_ACCOUNT }
        : {}),
      ...(process.env.RIFTRECALL_RECORDER_OWNER
        ? { owner: process.env.RIFTRECALL_RECORDER_OWNER }
        : {}),
    },
    {
      onError: (error) => {
        if (!statusErrorShown)
          log(`Cannot write ${statusPath}: ${errorText(error)}`);
        statusErrorShown = true;
      },
    },
  );
  status.start();
  lowerPriority();
  if (isStaleControl(readJson(controlPath), options.startedAtMs))
    rmSync(controlPath, { force: true });

  let machine = initialMachine();
  const dispatch = (event: CompanionEvent) => {
    const before = machine.state;
    machine = transition(machine, event);
    if (machine.state !== before) {
      log(`State: ${before} -> ${machine.state}`);
      status.update({ state: machine.state });
    }
  };
  const fail = (message: string) => {
    log(message);
    status.update({ lastError: message });
  };

  // Games whose video could not be made since this start; the next one tries again (finalizeVideo).
  const waitingVideos: VideoWait[] = [];
  const noteWaiting = (wait: VideoWait) => {
    waitingVideos.push(wait);
    const bytes = waitingVideos.reduce((sum, { why, bytes }) => sum + (why === "disk" ? bytes : 0), 0);
    status.update({ videosWaiting: { games: waitingVideos.length, freeGb: bytes ? Math.ceil(bytes / 1024 ** 3) : null } });
  };

  const poll = new Stopper(); // ends the Live Client polling loop
  const background = new Stopper(); // post-game background work
  const { postGame } = options;
  const mapEnabled = Boolean(postGame.analysis);
  const runner = postGame.analysis?.runner ?? null;
  const analysisQueue: string[] = [];
  // Games the analysis server could not take: when each is sent again and why, and its tries so far.
  const later = new Map<string, { at: number; why: WaitReason }>();
  const tries = new Map<string, number>();
  // The page shows the next try and its reason.
  const noteLater = () => {
    const next = [...later.values()].sort((a, b) => a.at - b.at)[0];
    status.update({ analysisRetryAt: next ? iso(next.at) : null, analysisRetryWhy: next?.why ?? null });
  };
  let analysis: Promise<void> | null = null;
  // Ended games whose video is being made, oldest first, one at a time in the
  // background while the next game is waited for or recorded.
  const unfinished: Ended[] = [];
  let finalizing: Promise<void> | null = null;
  // The sessions a crashed or killed companion left, finished in the background
  // while the Live Client is polled: a recorder restarted during a game records
  // the rest of it at once instead of after their videos (recall-review brief).
  let recovering: Promise<void> = Promise.resolve();
  let current: Game | null = null;
  // Recordings that stopped before their game was over (live/game-over.ts): no report and no analysis until it is.
  const held: Recorded[] = [];
  let heldCheckedAt = 0;
  const endedStarts: number[] = []; // when each game seen to its end had started
  let releasing: Promise<void> | null = null;
  let gamesStarted = 0; // a game's end snapshot stops looking once the next one starts
  let stopByControl = false;
  let captures: ScreenRecorder[] = [];
  /** Games sent while they are played, by session folder (post-game.ts live). */
  const liveGames = new Map<string, LiveGame>();
  let pumpRequests = () => {};

  const requestStop = (analyze: boolean, source: string) => {
    if (machine.stopping) return;
    log(
      `Stop requested (${source})${analyze ? ", minimap analysis first" : ""}; finishing up…`,
    );
    dispatch({ type: "STOP_REQUESTED", analyze });
    // Ctrl+C in a Windows console also reaches ffmpeg, which then exits by
    // itself: that is part of this stop, not a capture failure.
    for (const capture of captures) capture.expectStop();
    poll.stop();
    background.stop();
    if (!analyze) runner?.interrupt();
  };

  // Control file from the web app (it cannot send Ctrl+C on Windows).
  const controlTimer = setInterval(() => {
    if (machine.stopping) return;
    releaseHeld();
    pumpRequests();
    enforceVideoLimit();
    runIdleWork();
    if (!existsSync(controlPath)) return;
    const request = parseStopRequest(
      readJson(controlPath),
      options.startedAtMs,
    );
    if (!request) return;
    stopByControl = true;
    requestStop(request.analyze, "control.json");
  }, 1000);

  const onSignal = () => {
    if (!machine.stopping) return requestStop(false, "Ctrl+C");
    // Second Ctrl+C: leave now. Unfinished .mkv files are recovered next start.
    for (const capture of captures) capture.kill();
    runner?.interrupt();
    status.close({
      state: "stopped",
      lastError:
        "Stopped immediately; an unfinished recording is recovered on the next start.",
    });
    console.log("\nStopped.");
    process.exit(130);
  };
  // SIGHUP: the console window was closed (Windows then allows ~10 s; what
  // is not finished by then is recovered on the next start).
  const signals = ["SIGINT", "SIGBREAK", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);

  // Screen encoder: probed once now, again at game start and in its first minutes if nothing worked.
  let encoder: EncoderName | null = null;
  const probe = async () => {
    if (!video.enabled) return null;
    if (!video.ffmpeg) {
      fail(
        "ffmpeg-static has no binary for this platform; recording without video.",
      );
      return null;
    }
    const result = await probeEncoder(video.ffmpeg, {
      fps: video.fps,
      monitor: video.monitor,
      preferred: video.encoder,
    });
    if (result.listError) log(`  ${result.listError}; trying every encoder.`);
    for (const attempt of result.attempts)
      log(
        `  encoder ${attempt.encoder}: ${attempt.ok ? "ok" : `unavailable (${attempt.error})`} [${attempt.ms} ms]`,
      );
    if (!result.encoder)
      fail(
        "No working H.264 encoder/screen capture (see the log); recording the game data without video.",
      );
    else status.update({ encoder: result.encoder });
    return result.encoder;
  };

  // --minimap-only: the minimap is not on screen during the loading screen,
  // so it is looked for every few seconds until found or the game ends.
  const findArea = async (ffmpeg: string): Promise<CaptureArea | null> => {
    if (video.area) return video.area;
    let tries = 0;
    while (machine.state === "recording" && !machine.stopping) {
      try {
        const found = await locateOnScreen(ffmpeg, video.monitor);
        if (found) {
          log(
            `Minimap found: ${describeArea(found.area)} (match ${found.score.toFixed(2)}); recording only that square.`,
          );
          return found.area;
        }
      } catch (error) {
        if (tries === 0)
          log(
            `Could not grab a frame to find the minimap: ${errorText(error)}`,
          );
      }
      if (tries++ === 0)
        log("Minimap not on screen yet; looking again every 5 s.");
      await new Promise((done) => setTimeout(done, LOCATE_EVERY_MS));
    }
    return null;
  };

  // No encoder answered as the game started: asked again while it is played, and the page says which.
  const probeAgain = async () => {
    const playing = () => machine.state === "recording" && !machine.stopping;
    for (const [tries, seconds] of ENCODER_AGAIN_SECONDS.entries()) {
      status.update({ lastError: "La vidéo de cette game n’a pas encore pu démarrer : Rekap réessaie pendant ses premières minutes." });
      const at = Date.now() + seconds * 1000;
      while (playing() && Date.now() < at) await poll.sleep(500);
      if (!playing()) return null;
      const found = await probe();
      if (found) {
        status.update({ lastError: null });
        log(`Screen capture answers now (${tries + 1} more tries): the video starts late in the game.`);
        return found;
      }
    }
    fail("Cette game est enregistrée sans vidéo : la capture d’écran n’a pas répondu pendant ses premières minutes. Si cela revient, redémarre le PC.");
    return null;
  };

  const startCapture = async (dir: string) => {
    if (!video.enabled || !video.ffmpeg) return null;
    if (video.autoMonitor) {
      let detected: number | null = null;
      while (machine.state === "recording" && !machine.stopping) {
        detected = await gameDisplay(options.root);
        if (detected !== null) break;
        status.update({
          lastError:
            "Écran LoL introuvable. Affiche la fenêtre du jeu ; l’enregistrement commencera dès qu’elle sera détectée.",
        });
        await poll.sleep(5000);
      }
      if (detected === null) return null;
      if (video.monitor !== detected) encoder = null;
      video.monitor = detected;
      status.update({ lastError: null });
      log(`League screen detected: output ${detected}.`);
    }
    encoder ??= await probe();
    if (!encoder) encoder = await probeAgain();
    if (!encoder || machine.state !== "recording" || machine.stopping)
      return null;
    const area = video.minimapOnly ? await findArea(video.ffmpeg) : undefined;
    if (area === null || machine.state !== "recording" || machine.stopping)
      return null;
    if (video.analysisProfile && (encoder !== "h264_nvenc" || area))
      log("Experimental analysis track skipped: full-screen NVENC is required.");
    // The masked track in game, where the minimap's place is known (live-masked.ts).
    let liveProfile: AnalysisTrackProfile | undefined;
    if (video.maskedLive && encoder === "h264_nvenc" && !area) {
      const hud = readHudSnapshot();
      const known = knownProfile(options.outDir, hud, basename(dir));
      if (known) {
        const scale = Number(hud?.hud.GlobalScale);
        liveProfile = { source: known.source, minimap: known.minimap, track: "masked", globalScale: Number.isFinite(scale) && scale >= 0 && scale <= 1 ? scale : null, ...(video.maskedNoLoss && { noLoss: true }) };
        log(`Masked track recorded in game${video.maskedNoLoss ? " without loss" : ""}: the minimap of ${known.from} (${known.minimap.width} px at ${known.minimap.x},${known.minimap.y}).`);
      } else log("Masked track in game skipped: no earlier game with these minimap settings; it is made after the game.");
    }
    const recorder = new ScreenRecorder(
      video.ffmpeg,
      {
        encoder,
        fps: video.fps,
        monitor: video.monitor,
        ...(area ? { area } : {}),
        ...(liveProfile ? { analysisProfile: liveProfile } : video.analysisProfile && encoder === "h264_nvenc" && !area ? { analysisProfile: video.analysisProfile } : {}),
      },
      dir,
      log,
      // A gap that ends before the game clock starts, in the loading screen,
      // is logged only: no second of the game shows a frozen frame (2026-10-29).
      (notice) => {
        if (gameClockStarted(current?.samples ?? [])) status.update({ lastError: captureNoticeText(notice) });
      },
    );
    captures.push(recorder);
    recorder.start();
    // The game sent while it is played, once its in-game track is recorded (post-game.ts live).
    // Off by default: only the command line's --masked-live turns it on, and the installed app never passes it.
    if (liveProfile && postGame.live)
      try {
        liveGames.set(dir, postGame.live.start({ dir, track: join(dir, analysisSegmentFile(segmentFile(1))), masked: liveMaskedJson(liveProfile, liveProfile.globalScale ?? null), log }));
      } catch (error) {
        log(`Live analysis not started: ${errorText(error)}`);
      }
    return recorder;
  };

  const idleStatus = () =>
    status.update({
      session: null,
      champion: null,
      gameTime: null,
      startedAt: null,
    });

  const runAnalyses = () => {
    if (analysis) return;
    analysis = (async () => {
      // A video being made goes first: the next analysis starts once it is saved.
      while (runner && postGame.analysis && analysisQueue.length && analysisCanContinue(machine) && !unfinished.length) {
        const { logName } = postGame.analysis;
        const dir = analysisQueue.shift()!;
        status.update({analysisSession: basename(dir),lastError:null});
        if (machine.state === "analyzing")
          status.update({
            session: basename(dir),
            champion: null,
            gameTime: null,
          });
        log(`Minimap analysis of ${dir} (log: ${logName})…`);
        // An analysis that cannot even run is a failed one: the recorder goes on.
        const failed = (error: unknown): Awaited<ReturnType<FolderRunner["run"]>> => ({ code: null, interrupted: false, error: errorText(error) });
        const result = await runner.run(dir).catch(failed);
        status.update({analysisSession: null});
        if (result.interrupted) break;
        if (result.retry) {
          // Moved back into the queue by the control timer once due (pumpRequests).
          const tried = tries.get(dir) ?? 0;
          tries.set(dir, tried + 1);
          later.set(dir, { at: Date.now() + retryAfter(tried), why: result.retry });
          noteLater();
          log(`The analysis server cannot take ${basename(dir)} now (${result.error}); sent again at ${iso(later.get(dir)!.at)}.`);
        } else tries.delete(dir);
        if (result.code === 0) log("Minimap analysis finished.");
        else if (!result.retry)
          fail(
            `Minimap analysis failed (${result.error ?? `exit code ${result.code}`}); see ${join(dir, logName)}.`,
          );
        dispatch({
          type: "ANALYSIS_FINISHED",
          more: analysisQueue.length > 0,
        });
      }
      if (machine.state === "waiting" || machine.state === "analyzing")
        idleStatus();
    })().finally(() => {
      analysis = null;
    });
  };

  // The player's video limit (video-limit.ts: the 20 latest games by
  // default), checked once a minute while no game is recorded, finalized or
  // analysed: masking a video before deleting it takes a minute or two, and a
  // game starting stops it at once.
  let limiting: Promise<void> | null = null;
  // The recorder stopping kills its ffmpeg runs (awaited before the lock goes).
  const limitStop = new AbortController();
  let limitCheckedAt = 0;
  // Any game the League client runs answers the Live Client API (polled every
  // second while waiting), recorded or not: ARAM, customs, a replay (Codex).
  let gameAnsweredAt = 0;
  let answeredStartMs: number | null = null;
  const gameRunning = () => current !== null || machine.stopping || Date.now() - gameAnsweredAt < 30_000;
  // Recordings whose video stays (no kept track possible): asked once a run.
  const limitKept = new Set<string>();
  // Folders an analysis or a finalization holds, asked again before each step.
  const queuedFolders = () =>
    new Set([...analysisQueue, ...later.keys(), runner?.current ?? "", ...unfinished.map((u) => u.game.info.dir), ...held.map((h) => h.dir)].map((dir) => basename(dir)));
  // The post-game idle work (the game upload), once a minute, never with the
  // video limit: both run ffmpeg.
  let idling: Promise<void> | null = null;
  let idleCheckedAt = 0;
  const runIdleWork = () => {
    const idle = postGame.idle;
    if (!idle || idling || limiting || analysis || finalizing || gameRunning() || Date.now() - idleCheckedAt < 60_000) return;
    idleCheckedAt = Date.now();
    idling = idle({
      liveDir: options.outDir,
      companionDir: statusDir,
      ffmpeg: video.ffmpeg,
      busy: queuedFolders,
      playing: gameRunning,
      signal: limitStop.signal,
      log,
    })
      .catch((error) => log(`Idle work failed: ${errorText(error)}`))
      .finally(() => {
        idling = null;
      });
  };
  const enforceVideoLimit = () => {
    if (limiting || idling || analysis || finalizing || gameRunning() || !video.ffmpeg || Date.now() - limitCheckedAt < 60_000) return;
    limitCheckedAt = Date.now();
    // Asked again before each deletion: an analysis may be requested meanwhile.
    const busy = () => new Set([...queuedFolders(), ...limitKept]);
    limiting = applyVideoLimit({
      liveDir: options.outDir,
      companionDir: statusDir,
      busy,
      ffmpeg: video.ffmpeg,
      playing: gameRunning,
      signal: limitStop.signal,
      onFreed: postGame.videoFreed,
    })
      .then((limited) => {
        if (limited.freed.length)
          log(`Video limit: deleted the video of ${limited.freed.length} older game(s), ${(limited.freedBytes / 1024 ** 3).toFixed(1)} GB freed; their ${KEPT_FILE} stays.`);
        for (const { id, reason } of limited.kept) {
          limitKept.add(id);
          log(`Video limit: kept the video of ${id} (${reason}).`);
        }
      })
      .catch((error) => log(`Video limit failed: ${errorText(error)}`))
      .finally(() => {
        limiting = null;
      });
  };

  pumpRequests = () => {
    if (!postGame.analysis || !runner?.available) return;
    const requested = postGame.analysis.takeRequests();
    // A waiting game goes back into the queue once due, or at once when asked for.
    const due = [...later].filter(([dir, { at }]) => at <= Date.now() || requested.includes(dir)).map(([dir]) => dir);
    for (const dir of due) later.delete(dir);
    if (due.length) noteLater();
    for (const dir of [...due.filter((d) => !existsSync(join(d, "map.json"))), ...requested]) {
      if (!analysisQueue.includes(dir) && runner.current !== dir) analysisQueue.push(dir);
    }
    if (analysisQueue.length && machine.state !== "finalizing") {
      dispatch({type:"ANALYSIS_REQUESTED"});
      runAnalyses();
    }
  };

  const isOver = async (samples: readonly LiveSample[]) => {
    if (sawGameEnd(samples) || endedStarts.some((start) => samples.length > 0 && sameGame(start, gameStartMs(samples.at(-1)!)))) return true;
    const phase = await Promise.race([leaguePhase(), delay(LEAGUE_ANSWER_MS, null)]);
    return gameOver(samples, { phase, startedAtMs: Date.now() - gameAnsweredAt < 30_000 ? answeredStartMs : null });
  };
  const writeReview = (dir: string, samples: LiveSample[]) => {
    if (!postGame.review || !samples.length || existsSync(join(dir, postGame.review.file))) return;
    try {
      postGame.review.write(dir, samples);
      log(`Saved report.md and report.json in ${dir}`);
    } catch (error) {
      fail(`Could not write the report: ${errorText(error)}`);
    }
  };
  // What follows a recorded game once it is over: its report, Riot's match and its place in the analysis queue.
  const reviewRecorded = ({ dir, samples, gameMode, hasVideo, older }: Recorded) => {
    writeReview(dir, samples);
    if (postGame.afterGame && samples.length && !(older && existsSync(join(dir, "match.json"))))
      void postGame
        .afterGame({ dir, gameMode, first: samples[0], stopper: background, log, ...(older && { older }) })
        .catch((error) => log(`Post-game step failed: ${errorText(error)}`));
    const wanted = { mapEnabled, scriptExists: runner?.available ?? false, hasVideo };
    if (shouldAnalyze(machine, wanted) && !(older && existsSync(join(dir, "map.json"))) && !analysisQueue.includes(dir) && runner?.current !== dir)
      analysisQueue.push(dir);
  };
  const hold = (recorded: Recorded) => {
    held.push(recorded);
    log(`The game of ${basename(recorded.dir)} may still be played: its report and analysis wait for its end.`);
  };
  const releaseHeld = () => {
    if (!held.length || releasing || Date.now() - heldCheckedAt < OVER_EVERY_MS) return;
    heldCheckedAt = Date.now();
    releasing = (async () => {
      for (const recorded of [...held]) {
        if (!(await isOver(recorded.samples)) || machine.stopping) continue;
        held.splice(held.indexOf(recorded), 1);
        reviewRecorded(recorded);
      }
    })()
      .catch((error) => log(`Could not tell whether the game is over: ${errorText(error)}`))
      .finally(() => {
        releasing = null;
      });
  };

  // The end of a recording, in the foreground: stops its capture and, its
  // game over, writes its report (seconds), then queues the video and goes
  // back to the Live Client, so a game started meanwhile is recorded from
  // its start.
  const endGame = async (game: Game, reason: EndReason) => {
    dispatch({ type: "GAME_ENDED" });
    const { dir } = game.info;
    log(endMessage(reason, options.endAfter));
    if (reason === "GAME_END" && game.samples.length) {
      endedStarts.push(gameStartMs(game.samples.at(-1)!));
      heldCheckedAt = 0;
    }
    const startedBefore = gamesStarted;
    void noteHudEnd(dir, game.samples, background, () => gamesStarted !== startedBefore, log);
    game.front?.stop();
    const capture = await game.capture;
    const recording = capture ? await capture.stop() : null;
    captures = captures.filter((c) => c !== capture);
    // The live game's last bytes, while its track is still the capture's file (finishGame remuxes it).
    const live = liveGames.get(dir);
    liveGames.delete(dir);
    if (live && game.samples.length)
      await Promise.race([live.end({ first: game.samples[0], gameMode: game.info.gameMode, reason }), delay(LIVE_END_WAIT_MS)]).catch((error) => log(`Live analysis end failed: ${errorText(error)}`));
    if (await isOver(game.samples)) writeReview(dir, game.samples);
    unfinished.push({ game, recording });
    runFinalizations();
  };

  const runFinalizations = () => {
    if (finalizing) return;
    finalizing = (async () => {
      // One video at a time: the recovered sessions' first.
      await recovering;
      while (unfinished.length) await finishGame(unfinished[0]);
    })()
      .catch((error) => {
        // Not expected (finishGame catches the video's failures). What is
        // left keeps its screen.recording.json and is recovered next start.
        unfinished.length = 0;
        fail(`Could not finish the game: ${errorText(error)}`);
        dispatch({ type: "FINALIZED", analyze: false });
      })
      .finally(() => {
        finalizing = null;
        status.update({ finalizingSession: null });
      });
  };

  // The masked track recorded in game, checked and kept beside masked.mp4
  // (live-masked.ts), for a game that just ended and for a recovered one.
  const finishLiveTrack = async (ffmpeg: string, dir: string, recording: CaptureRecording, durationSeconds: number | null | undefined) => {
    const profile = recording.analysisProfile;
    if (profile?.track !== "masked" || !durationSeconds) return;
    await finishLiveMasked({
      ffmpeg,
      dir,
      files: recording.segments.flatMap((s) => (s.analysisFile ? [s.analysisFile] : [])),
      profile,
      globalScale: profile.globalScale ?? null,
      durationSeconds,
    })
      .then((result) => log("written" in result ? `Saved ${result.written}, recorded in game.` : `Masked track in game dropped: ${result.dropped}.`))
      .catch((error) => log(`Masked track in game failed: ${errorText(error)}`));
  };

  // In the background: the video (checked, aligned with the game clock),
  // then the post-game hooks and the analysis queue, as before 2026-10-29.
  const finishGame = async ({ game, recording }: Ended) => {
    const { dir } = game.info;
    status.update({ finalizingSession: game.info.name });
    let hasVideo = false;
    if (recording && video.ffmpeg) {
      try {
        let waits = false;
        const screen = await finalizeVideo({
          ffmpeg: video.ffmpeg,
          dir,
          recording,
          samples: game.samples,
          log,
          onWaiting: (wait) => {
            waits = true;
            noteWaiting(wait);
          },
        });
        if (!screen) {
          if (!waits) fail("The screen capture produced no video.");
        } else {
          hasVideo = true;
          for (const line of describeScreen(screen)) log(line);
          // A video that waits has its own line on the page.
          if (screen.error && !waits) status.update({ lastError: screen.error });
          await finishLiveTrack(video.ffmpeg, dir, recording, screen.durationSeconds);
          if (video.masked && !screen.area && screen.width && screen.height && screen.durationSeconds)
            await writeMaskedScreen({
              ffmpeg: video.ffmpeg,
              input: join(dir, screen.file),
              output: join(dir, MASKED_FILE),
              screen: { width: screen.width, height: screen.height, durationSeconds: screen.durationSeconds },
              globalScale: hudGlobalScale(readHudSettings(dir)),
              hidden: notInFrontSpans(dir, screen.startedAtMs, screen.durationSeconds),
              noLoss: video.maskedNoLoss,
            })
              .then((result) => {
                if ("skipped" in result) return log(`No ${MASKED_FILE}: ${result.skipped}`);
                log(`Saved ${MASKED_FILE} (${result.regions.map((r) => r.name).join(", ")} kept)${result.tooLarge ? ", compressed: without loss it was too large to send" : ""}.`);
              })
              .catch((error) => fail(`Masked video failed: ${errorText(error)}`));
        }
      } catch (error) {
        fail(`Video finalization failed: ${errorText(error)}`);
      }
    }
    status.update({ lastSession: game.info.name });
    const scriptExists = runner?.available ?? false;
    if (postGame.analysis && hasVideo && !scriptExists)
      log(`${postGame.analysis.name} not found; skipping minimap analysis.`);
    const recorded = { dir, samples: game.samples, gameMode: game.info.gameMode, hasVideo };
    if (await isOver(game.samples)) reviewRecorded(recorded);
    else hold(recorded);
    unfinished.shift();
    // Only one analysis worker runs; new recordings join its queue.
    const analyze =
      analysisQueue.length > 0 &&
      shouldAnalyze(machine, { mapEnabled, scriptExists, hasVideo: true });
    dispatch({ type: "FINALIZED", analyze, more: unfinished.length > 0 });
    if (unfinished.length) return;
    // Also while the next game records: the worker is economical in game.
    if (analyze) runAnalyses();
    if (machine.state === "waiting" || machine.state === "stopped") idleStatus();
  };

  // After recover, for a runner that retries (the server's): a game it could not take before the
  // recorder stopped waits nowhere else. Newest first; a game recorded before SERVER_SINCE_FILE, or
  // whose last run failed for good, is left to « Relancer l'analyse ».
  const queueUnanalysed = () => {
    const analysisHook = postGame.analysis;
    if (!runner?.retries || !runner.available || !analysisHook) return;
    if (!shouldAnalyze(machine, { mapEnabled, scriptExists: true, hasVideo: true })) return;
    // Recorded since this PC first did this, in the last 14 days.
    const since = Math.max(Date.now() - AT_START_DAYS * 86_400_000, serverSince(statusDir, log));
    const busy = queuedFolders();
    const ids = recordingVideos(options.outDir)
      .filter((r) => r.bytes > 0 && !r.analysed && startedMs(r.id) >= since && !busy.has(r.id))
      .map((r) => r.id)
      .filter((id) => {
        const dir = join(options.outDir, id);
        return dir !== current?.info.dir && !readRecording(dir) && !failedForGood(join(dir, analysisHook.logName));
      })
      .sort()
      .reverse()
      .slice(0, AT_START_GAMES);
    if (ids.length) log(`Queued ${ids.length} recent game(s) without an analysis.`);
    for (const id of ids) analysisQueue.push(join(options.outDir, id));
    pumpRequests();
  };

  // Finish sessions a crashed or killed companion left behind.
  const recover = async () => {
    let names: string[] = [];
    try {
      names = readdirSync(options.outDir).filter((name) =>
        statSync(join(options.outDir, name)).isDirectory(),
      );
    } catch {
      return;
    }
    // Games whose video is saved here go on as finishGame's do: Riot's match
    // and the analysis. Before 2026-11-03 a game whose PC went off during its
    // finalization waited for « Lancer l'analyse », without its Riot match.
    const saved: Recorded[] = [];
    for (const name of names) {
      const dir = join(options.outDir, name);
      const recording = readRecording(dir);
      const hasSamples = existsSync(join(dir, "samples.ndjson"));
      const needsReport =
        Boolean(postGame.review) &&
        hasSamples &&
        !existsSync(join(dir, postGame.review!.file));
      if (!recording && !needsReport) continue;
      log(`Recovering the unfinished session ${name}…`);
      // Beside a game that may be recording now, as a game's own video is made (finishGame).
      status.update({ finalizingSession: name });
      try {
        const samples = hasSamples ? readSamples(dir).samples : [];
        if (needsReport && (await isOver(samples))) writeReview(dir, samples);
        // A game's recording whose report waited for the game's end when the recorder stopped.
        if (!recording && existsSync(join(dir, "screen.mp4"))) saved.push({ dir, samples, gameMode: recordedGameMode(dir), hasVideo: true, older: true });
        if (recording && video.ffmpeg) {
          let waits = false;
          const screen = await finalizeVideo({
            ffmpeg: video.ffmpeg,
            dir,
            recording,
            samples,
            log,
            onWaiting: (wait) => {
              waits = true;
              noteWaiting(wait);
            },
          });
          if (screen) {
            for (const line of describeScreen(screen)) log(line);
            await finishLiveTrack(video.ffmpeg, dir, recording, screen.durationSeconds);
            // Still waiting after an earlier start: its review and analysis followed that one.
            if (!waits || !recording.waiting) saved.push({ dir, samples, gameMode: recordedGameMode(dir), hasVideo: true, older: true });
          }
          if (recording.waiting && !waits && !existsSync(join(dir, "screen.mp4")))
            fail(`La vidéo de la game ${name} n’a pas pu être créée après plusieurs essais. Son enregistrement brut reste dans son dossier.`);
        }
        const window = recoveredHudWindow(name, samples, names);
        if (!window) log("Interface settings at the end unknown: the recording stopped before the game ended.");
        else if (!noteHudSettings(dir, "end", log, window))
          log("Interface settings at the end unknown: game.cfg was not written right after this game.");
      } catch (error) {
        fail(`Could not recover ${name}: ${errorText(error)}`);
      }
      status.update({ finalizingSession: null, lastSession: name });
    }
    // Recovered later, maybe after other games: Riot's match is looked for around its own start.
    for (const recorded of saved) {
      if (await isOver(recorded.samples)) reviewRecorded(recorded);
      else hold(recorded);
    }
    if (postGame.afterGame) void askRiotAgain(new Set(saved.map((s) => s.dir))).catch((error) => log(`Asking Riot again failed: ${errorText(error)}`));
    pumpRequests();
  };

  // Games whose Riot files never came (the recorder quit or the PC went off before Riot published
  // them): the newest of the last 14 days with a video and no match.json, one after the other, each
  // looked up once. `asked` holds the games recover just asked.
  const askRiotAgain = async (asked: ReadonlySet<string>) => {
    const since = Date.now() - RIOT_AGAIN_DAYS * 86_400_000;
    const ids = recordingVideos(options.outDir)
      .filter((r) => r.bytes > 0 && folderStartMs(r.id) >= since)
      .map((r) => r.id)
      .sort()
      .reverse();
    let left = RIOT_AGAIN_PER_START;
    for (const id of ids) {
      if (!left || background.stopped) return;
      const dir = join(options.outDir, id);
      if (asked.has(dir) || existsSync(join(dir, "match.json")) || readRecording(dir) || !existsSync(join(dir, "samples.ndjson"))) continue;
      const first = readSamples(dir).samples[0];
      if (!first) continue;
      left--;
      await postGame.afterGame!({ dir, gameMode: recordedGameMode(dir), first, stopper: background, log, older: true, lookOnce: true }).catch((error) =>
        log(`Post-game step failed: ${errorText(error)}`),
      );
    }
  };

  const answering = createLiveClient(options.url);
  // Notes every answer, before the replay and queue filters (gameRunning).
  const liveClient: LiveClient = {
    ...answering,
    getJson: async (timeout) => {
      const raw = await answering.getJson(timeout);
      if (raw !== null) {
        gameAnsweredAt = Date.now();
        const gameTime = (raw as { gameData?: { gameTime?: unknown } }).gameData?.gameTime;
        answeredStartMs = typeof gameTime === "number" ? gameStartMs({ t: gameAnsweredAt, gameTime }) : null;
      }
      return raw;
    },
  };
  const replayClient = createLiveClient(new URL("https://127.0.0.1:2999/replay/game"));
  // Only Solo/Duo, Flex and Draft games: the League client names the queue.
  const leagueQueue = async () => {
    const session = await lcuRequest<{ gameData?: { queue?: { id?: number } } }>("/lol-gameflow/v1/session");
    const id = session?.gameData?.queue?.id;
    // Customs and practice report 0 or -1: a real answer, never recorded.
    return typeof id === "number" ? id : null;
  };
  // A game the client cannot be asked about is not recorded: the home page says so.
  const client = recordedQueuesOnly(liveGamesOnly(liveClient, replayClient), leagueQueue, log, (reason) =>
    status.update({
      lastError:
        reason &&
        `Game détectée, mais Rekap ne trouve pas le client League (dossier ${leagueInstallDir()}) : sans lui, impossible de vérifier le mode de jeu, donc cette game n’est pas enregistrée. Garde le client League ouvert ; s’il l’est et que League est installé ailleurs, mets son dossier dans LEAGUE_INSTALL_DIR (%APPDATA%\\Rekap\\.env).`,
    }),
  );
  let exitCode = 0;
  try {
    log(
      `Rekap companion (pid ${process.pid}). Post-game review only: nothing is shown in game.`,
    );
    recovering = recover().then(queueUnanalysed).catch((error) => fail(`Could not recover the unfinished sessions: ${errorText(error)}`));
    if (video.enabled && !video.autoMonitor && !machine.stopping) {
      log("Checking screen capture and encoders…");
      encoder = await probe();
      if (encoder)
        log(
          `Screen capture ready: ${encoder}, ${video.fps} fps, monitor ${video.monitor}${video.minimapOnly ? `, minimap only (${video.area ? describeArea(video.area) : "found at game start"})` : ""}.`,
        );
    } else if (!video.enabled) log("Video recording is off (--no-video).");
    // Not "everything stays": once the player agreed, the masked track, the
    // analysis and the pseudonymized game data are sent (recording-upload.ts).
    log(
      `Waiting for a League game at ${options.url.origin} (Ctrl+C to stop). The video stays on this computer.`,
    );
    while (!poll.stopped) {
      let reason: EndReason = "INTERRUPTED";
      current = null;
      try {
        const result = await recordLiveSession(
          {
            client,
            interval: options.interval,
            endAfter: options.endAfter,
            disconnectGraceMs: options.disconnectGraceMs ?? 120_000,
            outDir: options.outDir,
            label: options.label,
            expectedRiotId: options.expectedRiotId,
            stopper: poll,
            log,
          },
          {
            onStart: (info, first) => {
              dispatch({ type: "GAME_STARTED" });
              gamesStarted++;
              status.update({
                session: info.name,
                champion: info.champion,
                startedAt: iso(info.startedAtMs),
                gameTime: first.gameTime,
                lastError: null,
              });
              const capture = startCapture(info.dir).catch((error) => {
                fail(`Screen capture failed to start: ${errorText(error)}`);
                return null;
              });
              noteHudSettings(info.dir, "start", log);
              // The masked track recorded in game is black while League is not in front (capture.ts setFront).
              const tracked = Boolean(video.maskedLive);
              const front = video.enabled
                ? watchGameFront(options.root, info.dir, {
                    log,
                    ...(tracked && { everyMs: 100, heartbeatMs: FRONT_HEARTBEAT_MS, onChange: (inFront: boolean) => void capture.then((recorder) => recorder?.setFront(inFront)) }),
                  })
                : null;
              current = { info, samples: [], capture, front };
            },
            onSample: (sample) => {
              current?.samples.push(sample);
              if (current) liveGames.get(current.info.dir)?.tick();
              status.update({ gameTime: sample.gameTime });
            },
          },
        );
        if (result) reason = result.reason;
      } catch (error) {
        fail(`Recording error: ${errorText(error)}`);
        if (!current) await poll.sleep(5000);
      }
      const game = current as Game | null;
      if (game) await endGame(game, reason);
    }
    // Every ended game's video is made before exiting, the recovered ones too, then the analysis.
    await recovering;
    if (finalizing) {
      log("Saving the video of the last game…");
      await finalizing;
    }
    if (analysis) {
      if (machine.analyzeOnStop)
        log("Waiting for the minimap analysis to finish…");
      await analysis;
    }
  } catch (error) {
    exitCode = 1;
    fail(`Companion error: ${errorText(error)}`);
  } finally {
    clearInterval(controlTimer);
    limitStop.abort();
    await limiting;
    await idling;
    for (const signal of signals) process.off(signal, onSignal);
    client.close();
    background.stop();
    if (stopByControl) rmSync(controlPath, { force: true });
    status.close({
      state: "stopped",
      session: null,
      champion: null,
      gameTime: null,
      startedAt: null,
    });
    log("Companion stopped.");
    lock.release();
  }
  return exitCode;
}

/**
 * Records `seconds` of desktop with the same pipeline as a game, for checking
 * capture, encoder and file size without League running.
 */
export async function runCaptureTest(options: {
  video: VideoOptions;
  dir: string;
  seconds: number;
  log?: Log;
}): Promise<ScreenInfo | null> {
  const log = options.log ?? timestamped;
  const { video } = options;
  if (!video.ffmpeg) throw new Error("ffmpeg-static has no binary here.");
  rmSync(options.dir, { recursive: true, force: true });
  mkdirSync(options.dir, { recursive: true });
  noteHudSettings(options.dir, "start", log);
  const { encoder, attempts, listError } = await probeEncoder(video.ffmpeg, {
    fps: video.fps,
    monitor: video.monitor,
    preferred: video.encoder,
  });
  if (listError) log(`  ${listError}; trying every encoder.`);
  for (const attempt of attempts)
    log(
      `  encoder ${attempt.encoder}: ${attempt.ok ? "ok" : `unavailable (${attempt.error})`} [${attempt.ms} ms]`,
    );
  if (!encoder) throw new Error("No working H.264 encoder/screen capture.");
  let area = video.area;
  if (video.minimapOnly && !area) {
    const found = await locateOnScreen(video.ffmpeg, video.monitor);
    if (!found)
      throw new Error(
        "Minimap not found on screen: open a game or a replay, or pass --area x,y,size.",
      );
    area = found.area;
  }
  if (area) log(`Recording only ${describeArea(area)}.`);
  const stopper = new Stopper();
  const onSignal = () => stopper.stop();
  process.on("SIGINT", onSignal);
  const recorder = new ScreenRecorder(
    video.ffmpeg,
    {
      encoder,
      fps: video.fps,
      monitor: video.monitor,
      ...(area ? { area } : {}),
      ...(video.analysisProfile && encoder === "h264_nvenc" && !area ? {analysisProfile: video.analysisProfile} : {}),
    },
    options.dir,
    log,
  );
  log(
    `Recording ${options.seconds} s of monitor ${video.monitor} with ${encoder} (Ctrl+C ends early)…`,
  );
  recorder.start();
  await stopper.sleep(options.seconds * 1000);
  const recording = await recorder.stop();
  process.off("SIGINT", onSignal);
  return finalizeVideo({
    ffmpeg: video.ffmpeg,
    dir: options.dir,
    recording,
    samples: [],
    log,
  });
}
