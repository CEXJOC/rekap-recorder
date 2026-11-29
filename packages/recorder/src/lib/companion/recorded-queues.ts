import type { LiveClient } from "../live/session";
import { REVIEW_QUEUES } from "../review-queues";

// Only Solo/Duo, Flex and Draft games are recorded (decided 2026-10-11):
// ARAM, Arena, quickplay, customs and practice are not reviewed.
const RECORDED = new Set<number>(REVIEW_QUEUES.map((queue) => queue.id));

/**
 * Only an explicitly allowed League client queue ID permits recording.
 * Live Client mode/map data cannot identify a supported queue.
 */
export function recordedGame(queueId: number | null) {
  return queueId !== null && RECORDED.has(queueId);
}

/** A Live Client payload's players and champions: two games never share them. */
export function liveGameKey(raw: unknown) {
  const players = (raw as { allPlayers?: unknown } | null)?.allPlayers;
  if (!Array.isArray(players)) return "";
  return players
    .map((p: { riotId?: unknown; summonerName?: unknown; championName?: unknown }) => `${String(p.riotId ?? p.summonerName ?? "")}:${String(p.championName ?? "")}`)
    .sort()
    .join("|");
}

/**
 * Hides games of other queues from the recorder: their payloads read as "no
 * game", so no session starts. Unknown queues are retried on each live poll;
 * a known decision is cached for its game until the game stops answering or
 * another game answers: after a long finalization the next game can already
 * be running when polling resumes, with no empty poll between the two (an
 * ARAM recorded with the previous ranked game's decision, 2026-10-29).
 */
export function recordedQueuesOnly(
  live: LiveClient,
  queueId: () => Promise<number | null>,
  log: (line: string) => void = () => {},
  // Told why when the League client cannot be asked at all (the game is then
  // not recorded, 2026-10-26), and null once it answers or the game is over.
  unreachable: (reason: string | null) => void = () => {},
): LiveClient {
  let decision: boolean | null = null;
  let decidedFor = "";
  let waitingLogged = false;
  let reported = false;
  const recovered = () => {
    if (reported) unreachable(null);
    reported = false;
  };
  return {
    ...live,
    getJson: async (timeout) => {
      const raw = await live.getJson(timeout).catch((error) => {
        decision = null;
        waitingLogged = false;
        recovered();
        throw error;
      });
      if (raw === null) {
        decision = null;
        waitingLogged = false;
        recovered();
        return raw;
      }
      const game = liveGameKey(raw);
      if (decision !== null && game !== decidedFor) {
        decision = null;
        waitingLogged = false;
      }
      if (decision === null) {
        let reason: string | null = null;
        const queue = await queueId().catch((error) => {
          reason = error instanceof Error ? error.message : String(error);
          return null;
        });
        if (queue === null) {
          if (!waitingLogged)
            log(`Waiting for the League client queue ID before recording${reason ? ` (${reason})` : ""}.`);
          waitingLogged = true;
          if (reason && !reported) unreachable(reason);
          reported ||= reason !== null;
          return null;
        }
        recovered();
        decision = recordedGame(queue);
        decidedFor = game;
        if (!decision)
          log(
            `Not recording this game: queue ${queue} is not Solo/Duo, Flex or Draft.`,
          );
      }
      return decision ? raw : null;
    },
  };
}
