import { microsoftSignIn } from './oidc';

/** Who, if anyone, a provider's answer may sign in. Where nothing says yes, the answer is no. */

export type SsoRefusal =
  | 'domain'
  | 'no_email'
  | 'link_first'
  | 'removed'
  | 'not_member'
  | 'other_organization'
  | 'seats'
  | 'link_mismatch';

/** Printable ASCII with one `@`: nothing whose lower case could become somebody else's address. */
const ADDRESS = /^[!-?A-~]+@[!-?A-~]+$/;
const GOOGLE = 'https://accounts.google.com';

/** The address, only when this issuer's token proves it. Lower-cased. */
export function provenEmail(
  issuer: string,
  claims: Readonly<Record<string, unknown>>,
  verifiedDomains: readonly string[],
): { email: string } | { refuse: 'domain' | 'no_email' } {
  const raw = claims['email'];
  if (typeof raw !== 'string' || raw.length > 254 || !ADDRESS.test(raw)) return { refuse: 'no_email' };
  const email = raw.toLowerCase();
  if (!verifiedDomains.includes(email.slice(email.indexOf('@') + 1))) return { refuse: 'domain' };

  const url = new URL(issuer);
  if (url.origin === GOOGLE) {
    if (claims['email_verified'] !== true) return { refuse: 'no_email' };
    const hosted = claims['hd'];
    if (typeof hosted !== 'string' || !verifiedDomains.includes(hosted.toLowerCase())) return { refuse: 'domain' };
  } else if (microsoftSignIn(url.hostname)) {
    // Entra lets a directory's administrator write any address. `xms_edov` says the domain's owner verified it.
    const tenant = url.pathname.split('/')[1]?.toLowerCase();
    const tid = claims['tid'];
    if (typeof tid !== 'string' || tid.toLowerCase() !== tenant) return { refuse: 'no_email' };
    if (![true, 'true', 1, '1'].includes(claims['xms_edov'] as boolean)) return { refuse: 'no_email' };
  } else if (claims['email_verified'] !== undefined && claims['email_verified'] !== true) {
    return { refuse: 'no_email' };
  }
  return { email };
}

export type SsoDecision =
  | { kind: 'sign_in' | 'link'; userId: string }
  | { kind: 'create' }
  | { kind: 'refuse'; reason: SsoRefusal };

export interface Standing {
  readonly userId: string;
  readonly removed: boolean;
  readonly isMember: boolean;
  readonly inOtherSharedOrg: boolean;
}

function membershipRefusal(who: Standing): SsoRefusal | undefined {
  if (who.removed) return 'removed';
  if (!who.isMember) return 'not_member';
  return who.inOtherSharedOrg ? 'other_organization' : undefined;
}

export function decideSso(input: {
  identity: Standing | null;
  accountWithEmail: string | null;
  linking: (Standing & { readonly email: string }) | null;
  email: string;
  members: number;
  seats: number;
}): SsoDecision {
  const { identity, linking } = input;
  const refuse = (reason: SsoRefusal): SsoDecision => ({ kind: 'refuse', reason });
  if (identity?.removed) return refuse('removed');
  if (linking !== null) {
    const refusal =
      membershipRefusal(linking) ??
      (linking.email !== input.email || (identity !== null && identity.userId !== linking.userId) ? 'link_mismatch' : undefined);
    return refusal ? refuse(refusal) : { kind: 'link', userId: linking.userId };
  }
  if (identity !== null) {
    const refusal = membershipRefusal(identity);
    return refusal ? refuse(refusal) : { kind: 'sign_in', userId: identity.userId };
  }
  if (input.accountWithEmail !== null) return refuse('link_first');
  return input.members >= input.seats ? refuse('seats') : { kind: 'create' };
}
