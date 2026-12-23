/** AES-256-GCM as customer secrets are sealed: the IV, the tag and the ciphertext are kept as separate base64 parts. */

/** Decodes base64 or base64url. */
export function bytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
}

/** Opens one sealed value. Throws on a wrong key, a changed part, or additional data other than it was sealed with. */
export async function openAesGcm(
  secretsKey: string,
  sealed: { readonly iv: string; readonly tag: string; readonly ciphertext: string },
  additionalData?: Uint8Array,
): Promise<string> {
  const key = await crypto.subtle.importKey('raw', bytes(secretsKey), 'AES-GCM', false, ['decrypt']);
  const data = new Uint8Array([...bytes(sealed.ciphertext), ...bytes(sealed.tag)]);
  const algorithm = { name: 'AES-GCM', iv: bytes(sealed.iv), ...(additionalData === undefined ? {} : { additionalData }) };
  return new TextDecoder().decode(await crypto.subtle.decrypt(algorithm, key, data));
}
