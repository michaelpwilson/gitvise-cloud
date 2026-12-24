import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../app-env';
import { hmacHex, randomHex, timingSafeEqualText } from '../crypto';

/**
 * A browser that has signed in to an account before. Anybody can ask for sign-in codes for any address, and an address
 * is sent only a few, so a stranger could keep its owner out. A browser that proves it signed in before is counted on
 * its own instead (see ../routes/email-code.ts).
 *
 * The cookie is `<device id>.<mac>[.<mac>...]`, one MAC for each account that signed in here, over the id and that
 * account's address. It names no address, gives no access, and stays when the person signs out.
 */
export const DEVICE_COOKIE = 'gv_device';
export const DEVICE_TTL_SECONDS = 365 * 24 * 60 * 60;
const MAX_ACCOUNTS = 5;
const SHAPE = /^[0-9a-f]{32}(?:\.[0-9a-f]{64}){1,5}$/;

/** Set after a sign-in succeeded, beside the session. */
export async function rememberDevice(c: Context<AppEnv>, secret: string, userId: string): Promise<void> {
  const user = await c.env.D1.prepare('SELECT email FROM users WHERE id = ?1').bind(userId).first<{ email: string }>();
  if (user === null) return;
  const held = parts(c);
  const id = held?.id ?? randomHex(16);
  const mac = await macFor(secret, id, user.email);
  const macs = [mac, ...(held?.macs ?? []).filter((other) => other !== mac)].slice(0, MAX_ACCOUNTS);
  setCookie(c, DEVICE_COOKIE, [id, ...macs].join('.'), {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/api/auth',
    maxAge: DEVICE_TTL_SECONDS,
  });
}

/** The device's id when this browser has signed in to the account with this address, else undefined. */
export async function knownDevice(c: Context<AppEnv>, secret: string, address: string): Promise<string | undefined> {
  const held = parts(c);
  if (held === undefined) return undefined;
  const mac = await macFor(secret, held.id, address);
  return held.macs.some((other) => timingSafeEqualText(other, mac)) ? held.id : undefined;
}

function parts(c: Context<AppEnv>): { id: string; macs: string[] } | undefined {
  const value = getCookie(c, DEVICE_COOKIE);
  if (value === undefined || !SHAPE.test(value)) return undefined;
  const [id = '', ...macs] = value.split('.');
  return { id, macs };
}

/** The prefix keeps this apart from everything else the session key signs. */
function macFor(secret: string, id: string, address: string): Promise<string> {
  return hmacHex(secret, `known-device:${id}:${address.toLowerCase()}`);
}
