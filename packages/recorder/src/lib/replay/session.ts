// The Windows session a replay capture runs in. Over Remote Desktop, or once
// that connection is closed, a replay plays on a screen nobody at the PC
// watches: from 2026-11-04 to 08 League windows the research queue opened
// were closed one after the other on a remote screen. The queue waits for the
// PC's own screen (replay-capture.ts waitUntilIdle, launch-guard.ts); a
// player's own replay import does not ask.

/** The session; `unread` when Windows did not say. */
export type SessionState = { remote: boolean; disconnected: boolean; unread?: boolean };

/**
 * The session from user32's SM_REMOTESESSION and the WTS connect state
 * ("<metric> <state>", replay-client.ts): 0 is active, 4 disconnected. A line
 * that cannot be read is `unread`: the queue then waits rather than open
 * League on a screen nobody may see.
 */
export function parseSession(line: string): SessionState {
  const m = /^(-?\d+) (-?\d+)$/.exec(line.trim());
  if (!m) return { remote: false, disconnected: false, unread: true };
  return { remote: Number(m[1]) !== 0, disconnected: Number(m[2]) === 4 };
}

/** Why the queue may open nothing on this session, or null. */
export function sessionRefusal(session: SessionState): string | null {
  if (session.unread) return "Windows did not say whether the PC's own screen is in use (the session check failed): League and replays wait";
  if (session.disconnected)
    return "Windows is disconnected (Remote Desktop closed): League and replays wait for the PC's own screen. To leave the PC recording after Remote Desktop, return the session to it (tscon, doc/REPLAY.md)";
  if (session.remote) return "Windows is used over Remote Desktop: League and replays wait for the PC's own screen";
  return null;
}
