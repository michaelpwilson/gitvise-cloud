import { supportEmail } from '@galelight/company';
import { GalelightError } from '@galelight/core';

/**
 * The minimal send surface the gateway needs. Cloudflare Email Service's `SendEmail` binding satisfies it. Tests pass
 * a fake that records messages, so no test needs a real sender.
 */
export interface TransactionalMailer {
  send(message: { to: string; from: string; subject: string; text: string; html: string }): Promise<unknown>;
}

interface Message {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/** Ends an email with where to write for help, in the app's wording (apps/api email-layout). Nothing while no address is set. */
function withSupportLine(message: Message, support: string | null): Message {
  if (support === null) return message;
  const address = escapeHtml(support);
  return {
    ...message,
    text: `${message.text}\n\nQuestions? Write to ${support}`,
    html: `${message.html}<p>Questions? Write to <a href="mailto:${address}">${address}</a></p>`,
  };
}

export interface ConfirmationEmail {
  readonly to: string;
  readonly firstName: string;
  readonly link: string;
  readonly expiresInHours: number;
}

/** The text of the email that confirms a new account. Plain text and HTML carry the same link. */
export function confirmationMessage(input: ConfirmationEmail, support = supportEmail()): Message {
  const subject = 'Confirm your Galelight email';
  const text = [
    `Hi ${input.firstName},`,
    '',
    'Confirm your email address to finish creating your Galelight account:',
    input.link,
    '',
    `This link expires in ${input.expiresInHours} hours. If you did not sign up, you can ignore this email.`,
  ].join('\n');
  const html = [
    `<p>Hi ${escapeHtml(input.firstName)},</p>`,
    '<p>Confirm your email address to finish creating your Galelight account:</p>',
    `<p><a href="${escapeHtml(input.link)}">Confirm my email</a></p>`,
    `<p>This link expires in ${input.expiresInHours} hours. If you did not sign up, you can ignore this email.</p>`,
  ].join('');
  return withSupportLine({ subject, text, html }, support);
}

/** Sends the confirmation email. Throws `UPSTREAM_FAILURE` when no sender is bound or the send fails. */
export async function sendConfirmationEmail(
  mailer: TransactionalMailer | undefined,
  from: string,
  input: ConfirmationEmail,
): Promise<void> {
  await sendSignupEmail(mailer, from, input.to, confirmationMessage(input));
}

export interface ExistingAccountEmail {
  readonly to: string;
  readonly signInLink: string;
}

/**
 * The text of the email sent when someone registers with an address that already has an account. It carries no
 * confirmation link and nothing the person registering typed, so it cannot be used to put words in a stranger's inbox.
 */
export function existingAccountMessage(input: ExistingAccountEmail, support = supportEmail()): Message {
  const subject = 'You already have a Galelight account';
  const opening =
    'Someone, probably you, tried to create a Galelight account with this email address. It already has an account, so no new one was made.';
  const closing = 'If this was not you, you can ignore this email. Nothing has changed.';
  const text = [
    opening,
    '',
    'Sign in with your passkey or a code by email:',
    input.signInLink,
    '',
    closing,
  ].join('\n');
  const html = [
    `<p>${escapeHtml(opening)}</p>`,
    `<p>Sign in with your passkey or a code by email: <a href="${escapeHtml(input.signInLink)}">Sign in</a></p>`,
    `<p>${escapeHtml(closing)}</p>`,
  ].join('');
  return withSupportLine({ subject, text, html }, support);
}

/**
 * Sends the email for an address that already has an account. It fails exactly as `sendConfirmationEmail` does, with
 * the same message, so a failed send does not say which of the two emails it was.
 */
export async function sendExistingAccountEmail(
  mailer: TransactionalMailer | undefined,
  from: string,
  input: ExistingAccountEmail,
): Promise<void> {
  await sendSignupEmail(mailer, from, input.to, existingAccountMessage(input));
}

async function sendSignupEmail(
  mailer: TransactionalMailer | undefined,
  from: string,
  to: string,
  message: Message,
): Promise<void> {
  if (mailer === undefined) {
    throw new GalelightError('UPSTREAM_FAILURE', 'email sending is not configured');
  }
  await mailer.send({ to, from, ...message }).catch((error: unknown) => {
    throw new GalelightError(
      'UPSTREAM_FAILURE',
      `confirmation email could not be sent: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}

export interface SignInCodeEmail {
  readonly to: string;
  readonly code: string;
  readonly expiresInMinutes: number;
}

/** The text of the sign-in code email. The code is in the body only: a subject shows on a locked screen. */
export function signInCodeMessage(input: SignInCodeEmail, support = supportEmail()): Message {
  const subject = 'Signing in to Galelight';
  const closing = `The code works once, in the browser you asked from, for ${input.expiresInMinutes} minutes. If you did not ask for it, you can ignore this email and nothing changes. Nobody at Galelight will ask you for it.`;
  const text = ['Your Galelight sign-in code:', input.code, '', closing].join('\n');
  const html = [
    '<p>Your Galelight sign-in code:</p>',
    `<p style="font-size:24px;letter-spacing:4px"><strong>${escapeHtml(input.code)}</strong></p>`,
    `<p>${escapeHtml(closing)}</p>`,
  ].join('');
  return withSupportLine({ subject, text, html }, support);
}

export interface NoAccountEmail {
  readonly to: string;
  readonly signUpLink: string;
}

/** Sent instead of a code when no account uses the address, so the screen can answer the same either way. */
export function noAccountMessage(input: NoAccountEmail, support = supportEmail()): Message {
  const subject = 'Signing in to Galelight';
  const opening = 'Someone, probably you, asked to sign in to Galelight with this email address. No account uses it.';
  const closing = 'If this was not you, you can ignore this email.';
  const text = [opening, '', 'Create an account:', input.signUpLink, '', closing].join('\n');
  const html = [
    `<p>${escapeHtml(opening)}</p>`,
    `<p><a href="${escapeHtml(input.signUpLink)}">Create an account</a></p>`,
    `<p>${escapeHtml(closing)}</p>`,
  ].join('');
  return withSupportLine({ subject, text, html }, support);
}

export async function sendSignInCodeEmail(mailer: TransactionalMailer, from: string, input: SignInCodeEmail): Promise<void> {
  await mailer.send({ to: input.to, from, ...signInCodeMessage(input) });
}

export async function sendNoAccountEmail(mailer: TransactionalMailer, from: string, input: NoAccountEmail): Promise<void> {
  await mailer.send({ to: input.to, from, ...noAccountMessage(input) });
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
