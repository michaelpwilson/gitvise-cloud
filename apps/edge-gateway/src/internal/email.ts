import { supportEmail } from '@galelight/company';
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../app-env';
import { escapeHtml } from '../email/transactional';
import { readJson } from '../http';
import { fromAddress, mailer } from '../routes/signup';
import { identifier, invalid, objectBody, stringField } from './validate';

/**
 * `POST /internal/ports/email/send`: the account emails of apps/api, which sends none itself on the hosted service.
 *
 *   { to: { userId } | 'support', subject, text, html? } -> 200 { sent: true }
 *
 * The caller names a person, never an address: the gateway looks it up, and only a person whose address is confirmed
 * has one here. A person being deleted keeps theirs until the deletion empties it. Neither address nor content is
 * logged.
 */
export const emailPortRoutes = new Hono<AppEnv>();

export const MAX_SUBJECT = 200;
export const MAX_TEXT = 20_000;
export const MAX_HTML = 100_000;
/** Emails one recipient is sent in an hour, so a fault in a caller does not fill an inbox. */
export const MAX_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;

emailPortRoutes.post('/ports/email/send', async (c) => {
  const body = objectBody(await readJson<unknown>(c.req.raw));
  const to = recipientOf(body['to']);
  const subject = stringField(body['subject'], 'subject', MAX_SUBJECT);
  // A line break in a subject can add headers of the sender's choosing.
  if (/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(subject)) throw invalid('subject must be one line');
  const text = stringField(body['text'], 'text', MAX_TEXT);
  const html = body['html'] === undefined ? paragraphs(text) : stringField(body['html'], 'html', MAX_HTML);

  const sender = mailer(c);
  if (sender === undefined) return refuse(c, 503, 'UNCONFIGURED', 'email is not configured');
  const address = to === 'support' ? supportEmail() : await addressOf(c.env.D1, to.userId);
  if (address === null) {
    return to === 'support'
      ? refuse(c, 503, 'UNCONFIGURED', 'there is no support address')
      : refuse(c, 404, 'NOT_FOUND', 'no confirmed address for that person');
  }
  const count = await c.env.KV_ENTRIES.getByName(`gateway:account-email:${to === 'support' ? 'support' : `user:${to.userId}`}`).increment(1, HOUR_MS);
  if (count > MAX_PER_HOUR) return refuse(c, 429, 'RATE_LIMITED', 'that recipient has been sent enough emails for now');

  try {
    await sender.send({ to: address, from: fromAddress(c), subject, text, html });
  } catch (error) {
    // The error's own message may quote the address or the content, so only its kind is logged.
    console.error(`an account email was not sent: ${error instanceof Error ? error.name : 'unknown error'}`);
    return refuse(c, 502, 'UPSTREAM_FAILURE', 'the email could not be sent');
  }
  return c.json({ sent: true });
});

function recipientOf(value: unknown): 'support' | { userId: string } {
  if (value === 'support') return 'support';
  const named = objectBody(value, 'to');
  if (Object.keys(named).join() !== 'userId') throw invalid("to must be { userId } or 'support'");
  return { userId: identifier(named['userId'], 'to.userId') };
}

async function addressOf(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT email FROM users
        WHERE id = ?1 AND is_bot = 0 AND email_verified_at IS NOT NULL AND email NOT LIKE '%@invalid'`,
    )
    .bind(userId)
    .first<{ email: string }>();
  return row === null || row.email === '' ? null : row.email;
}

function paragraphs(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((part) => `<p>${escapeHtml(part).replaceAll('\n', '<br>')}</p>`)
    .join('');
}

function refuse(c: Context<AppEnv>, status: 404 | 429 | 502 | 503, code: string, message: string): Response {
  return c.json({ code, message }, status);
}
