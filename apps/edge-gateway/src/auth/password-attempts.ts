import type { Context } from 'hono';
import type { AppEnv } from '../app-env';
import { sha256Hex } from '../crypto';
import { tooManyRequests } from '../rate-limit';

/**
 * Slows password guessing against one account, whatever addresses the guesses come from. The per-address limit
 * (see ../rate-limit.ts) cannot do that: someone with many addresses gets ten guesses a minute from each.
 *
 * Attempts are counted for each email address in a 15-minute window that starts at the first attempt and is not
 * moved by later ones. The first four attempts are not held up. From the fifth on, each attempt that is checked
 * starts a pause for that email address, and until it ends every attempt is refused unchecked with 429 and
 * `Retry-After`. The pause is 30 seconds after the fifth attempt and doubles with each one after it, up to five
 * minutes. That is about ten checked guesses in 15 minutes, under a thousand a day, for one account.
 *
 * Nothing here locks an account:
 * - A pause is at most five minutes, and the count is gone 15 minutes after its first attempt.
 * - A refused attempt is not counted and does not lengthen a pause, so nobody can hold a pause open by trying.
 * - A correct password clears the count and the pause.
 * - Only password sign-in is paused. A passkey, GitHub sign-in and a password reset do not read these counters.
 *
 * While guesses keep arriving, the owner's own attempt may land in a pause and has to be sent again after it.
 *
 * The counters are named by a hash of the email address as typed, lower-cased. They are kept the same way whether or
 * not an account has that address, so the answers do not say which addresses have accounts. They live in
 * GatewayKvEntry objects, like the gateway's other counters, and expire on their own.
 */
export const ATTEMPTS_BEFORE_PAUSE = 5;
export const ATTEMPT_WINDOW_MS = 15 * 60_000;
export const FIRST_PAUSE_MS = 30_000;
export const LONGEST_PAUSE_MS = 5 * 60_000;

/** The pause that the `attempt`-th attempt in a window starts. Zero for the attempts that are not held up. */
export function pauseAfterAttempt(attempt: number): number {
  if (attempt < ATTEMPTS_BEFORE_PAUSE) return 0;
  const doublings = Math.min(attempt - ATTEMPTS_BEFORE_PAUSE, 10);
  return Math.min(LONGEST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** doublings);
}

/** The names of the two entries kept for an email address. Exported for tests, which end a window early through them. */
export async function passwordAttemptEntries(email: string): Promise<{ readonly count: string; readonly pause: string }> {
  const account = (await sha256Hex(email.trim().toLowerCase())).slice(0, 40);
  return { count: `gateway:password-attempts:${account}`, pause: `gateway:password-pause:${account}` };
}

export interface PasswordAttempt {
  /** Set when the attempt must not be checked. The caller returns it as it is. */
  readonly refusal?: Response;
  /** Call when the password was right. Clears the count and the pause. */
  succeeded(): Promise<void>;
}

/**
 * Counts one password attempt for an email address, before the password is checked. The count and the pause are each
 * taken in one step inside a Durable Object, so attempts sent at the same moment cannot all slip past.
 */
export async function beginPasswordAttempt(c: Context<AppEnv>, email: string): Promise<PasswordAttempt> {
  const names = await passwordAttemptEntries(email);
  const count = c.env.KV_ENTRIES.getByName(names.count);
  const pause = c.env.KV_ENTRIES.getByName(names.pause);
  const succeeded = async (): Promise<void> => {
    await Promise.all([count.delete(), pause.delete()]);
  };

  const attempt = await count.increment(1, ATTEMPT_WINDOW_MS);
  const pauseMs = pauseAfterAttempt(attempt);
  if (pauseMs === 0) return { succeeded };

  // `ifAbsent` makes this a claim: of the attempts that arrive while no pause is running, one is checked.
  if (await pause.put('1', { ttlMs: pauseMs, ifAbsent: true })) return { succeeded };

  // Refused unchecked, so it is taken back off the count. The window given here only matters if the count expired
  // between the two calls.
  await count.increment(-1, ATTEMPT_WINDOW_MS);
  const message = 'Too many sign-in attempts for this account. Wait a little and try again, or reset your password.';
  return { refusal: tooManyRequests(c, message, Math.min(LONGEST_PAUSE_MS, await pause.remainingMs())), succeeded };
}
