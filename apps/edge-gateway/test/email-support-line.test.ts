import { supportEmail } from '@galelight/company';
import { describe, expect, it } from 'vitest';
import { confirmationMessage, existingAccountMessage, recoveryMessage } from '../src/email/transactional';

/** Every e-mail the gateway sends ends with where to write for help, from the one settings file the app reads. */

const EMAILS = {
  confirmation: (support?: string | null) =>
    confirmationMessage({ to: 'a@example.test', firstName: 'Ada', link: 'https://gitvise.test/c', expiresInHours: 24 }, support),
  'existing account': (support?: string | null) =>
    existingAccountMessage({ to: 'a@example.test', signInLink: 'https://gitvise.test/login', resetLink: 'https://gitvise.test/forgot' }, support),
  recovery: (support?: string | null) => recoveryMessage({ to: 'a@example.test', link: 'https://gitvise.test/r', expiresInMinutes: 30 }, support),
};

describe.each(Object.entries(EMAILS))('the %s e-mail', (_, message) => {
  it('ends with the support address from the settings file, in text and HTML', () => {
    const address = supportEmail()!;
    expect(address).toContain('@');
    const { text, html } = message();
    expect(text.endsWith(`\n\nQuestions? Write to ${address}`)).toBe(true);
    expect(html.endsWith(`<p>Questions? Write to <a href="mailto:${address}">${address}</a></p>`)).toBe(true);
    expect(`${text}${html}`).not.toMatch(/\bLtd\b/);
  });

  it('escapes the address in HTML', () => {
    const { html } = message('a"<b>@example.test');
    expect(html).toContain('href="mailto:a&quot;&lt;b&gt;@example.test">a&quot;&lt;b&gt;@example.test</a>');
    expect(html).not.toContain('<b>');
  });

  it('has no such line while there is no address', () => {
    const { text, html } = message(null);
    expect(`${text}${html}`).not.toContain('Questions?');
    expect(`${text}${html}`).not.toContain('mailto:');
  });
});
