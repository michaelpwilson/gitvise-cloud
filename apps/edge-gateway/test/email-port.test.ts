import { supportEmail } from '@galelight/company';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayEnv } from '../src/env';
import { registerAccount } from './support/auth';
import { httpEnv, testEnv, uniqueId } from './support/bindings';
import { callInternal } from './support/internal';

const PATH = '/internal/ports/email/send';

interface Sent {
  readonly to: string;
  readonly from: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

function world(send?: () => Promise<unknown>) {
  const sent: Sent[] = [];
  const env = httpEnv({
    EMAIL: { send: send ?? (async (message: Sent) => (sent.push(message), { messageId: uniqueId('msg') })) } as unknown as GatewayEnv['EMAIL'],
  });
  return { env, sent };
}

const mail = (to: unknown, extra: Record<string, unknown> = {}) => ({ to, subject: 'A passkey was added', text: 'A passkey was added.\nIf this was not you, write to us.\n\n<Ada>', ...extra });
const run = (sql: string, ...values: unknown[]) => testEnv.D1.prepare(sql).bind(...values).run();

describe('the account email port', () => {
  it('sends to the address it looks up, from the usual sender, with HTML made from the text', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    const response = await callInternal(PATH, mail({ userId: account.userId }), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: account.email, subject: 'A passkey was added', from: 'Galelight <no-reply@mail.gitvise.com>' });
    expect(sent[0]?.html).toBe('<p>A passkey was added.<br>If this was not you, write to us.</p><p>&lt;Ada&gt;</p>');
  });

  it('sends the HTML it is given, and sends to the support address from the settings file', async () => {
    const { env, sent } = world();
    expect((await callInternal(PATH, mail('support', { html: '<p>job 1</p>' }), env)).status).toBe(200);
    expect(sent[0]).toMatchObject({ to: supportEmail(), html: '<p>job 1</p>' });
  });

  it.each([
    ['an address as text', 'someone@example.test'],
    ['an address beside the id', { userId: 'usr-1', email: 'someone@example.test' }],
    ['an address instead of an id', { email: 'someone@example.test' }],
    ['no recipient', undefined],
    ['an id that is not one', { userId: 'a b' }],
  ])('answers 400 for %s', async (_name, to) => {
    const { env, sent } = world();
    expect((await callInternal(PATH, mail(to), env)).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['a line break in the subject', { subject: 'a\nBcc: x@example.test' }],
    ['a carriage return in the subject', { subject: 'a\rb' }],
    ['no subject', { subject: '' }],
    ['a long subject', { subject: 'a'.repeat(201) }],
    ['no text', { text: undefined }],
    ['a long text', { text: 'a'.repeat(20_001) }],
    ['long HTML', { html: 'a'.repeat(100_001) }],
  ])('answers 400 for %s', async (_name, extra) => {
    const { env, sent } = world();
    expect((await callInternal(PATH, mail('support', extra), env)).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['is not there', null],
    ['has not confirmed the address', 'UPDATE users SET email_verified_at = NULL WHERE id = ?1'],
    ['is a bot', 'UPDATE users SET is_bot = 1 WHERE id = ?1'],
    ['has been emptied', "UPDATE users SET email = 'deleted+' || id || '@invalid' WHERE id = ?1"],
  ])('answers 404 for a person who %s', async (_name, change) => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    if (change !== null) await run(change, account.userId);
    const userId = change === null ? 'usr-nobody' : account.userId;
    expect((await callInternal(PATH, mail({ userId }), env)).status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it('sends one person at most 20 an hour', async () => {
    const { env, sent } = world();
    const account = await registerAccount(env);
    for (let i = 0; i < 20; i += 1) expect((await callInternal(PATH, mail({ userId: account.userId }), env)).status).toBe(200);
    expect((await callInternal(PATH, mail({ userId: account.userId }), env)).status).toBe(429);
    expect(sent).toHaveLength(20);
    const other = await registerAccount(env);
    expect((await callInternal(PATH, mail({ userId: other.userId }), env)).status).toBe(200);
  });

  it('answers 503 without the binding', async () => {
    const env = httpEnv({ EMAIL: undefined });
    expect((await callInternal(PATH, mail('support'), env)).status).toBe(503);
  });

  it('answers 502 when sending fails, and logs neither the address nor the content', async () => {
    const { env } = world(async () => Promise.reject(new Error('refused: A passkey was added for someone')));
    const account = await registerAccount(env);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await callInternal(PATH, mail({ userId: account.userId }), env);
      expect(response.status).toBe(502);
      expect(logged).toHaveBeenCalledWith('an account email was not sent: Error');
      const everything = JSON.stringify(logged.mock.calls) + (await response.text());
      for (const secret of [account.email, 'passkey']) expect(everything).not.toContain(secret);
    } finally {
      logged.mockRestore();
    }
  });

  it('takes only the gateway signature', async () => {
    const { env, sent } = world();
    const response = await (await import('../src/app')).app.request(
      PATH,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mail('support')) },
      env,
    );
    expect(response.status).toBe(401);
    expect(sent).toHaveLength(0);
  });
});
