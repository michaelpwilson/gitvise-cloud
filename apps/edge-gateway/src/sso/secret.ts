import { bytes, openAesGcm } from '../aes-gcm';

/**
 * A team's OIDC client secret, sealed with `SECRETS_ENCRYPTION_KEY` as `sso1.<iv>.<tag>.<data>`. The organization and
 * the connection are the additional data, so a sealed value moved to another row does not open.
 */

const VERSION = 'sso1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface SecretBinding {
  readonly orgId: string;
  readonly connectionId: string;
}

/** True for a key that is 32 bytes of base64, the only kind a secret is sealed with. */
export function usableSecretsKey(key: string | undefined): key is string {
  try {
    return key !== undefined && bytes(key).length === 32;
  } catch {
    return false;
  }
}

const additionalData = ({ orgId, connectionId }: SecretBinding) => new TextEncoder().encode(`sso:${orgId}:${connectionId}`);

const base64url = (value: Uint8Array) => btoa(String.fromCharCode(...value)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

export async function sealSecret(key: string, plaintext: string, bind: SecretBinding): Promise<string> {
  if (!usableSecretsKey(key)) throw new Error('the secrets key is not usable');
  const imported = await crypto.subtle.importKey('raw', bytes(key), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: additionalData(bind) },
      imported,
      new TextEncoder().encode(plaintext),
    ),
  );
  return [VERSION, base64url(iv), base64url(sealed.slice(-TAG_BYTES)), base64url(sealed.slice(0, -TAG_BYTES))].join('.');
}

export async function openSecret(key: string, sealed: string, bind: SecretBinding): Promise<string> {
  const [version, iv, tag, ciphertext, extra] = sealed.split('.');
  if (!usableSecretsKey(key) || version !== VERSION || iv === undefined || tag === undefined || ciphertext === undefined || extra !== undefined) {
    throw new Error('the sealed secret could not be opened');
  }
  // A shortened tag would be easier to forge.
  if (bytes(iv).length !== IV_BYTES || bytes(tag).length !== TAG_BYTES) throw new Error('the sealed secret could not be opened');
  return openAesGcm(key, { iv, tag, ciphertext }, additionalData(bind));
}
