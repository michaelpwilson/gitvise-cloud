import { GalelightError } from '@galelight/core';

/** Reads a JSON body. A malformed body is a client error, not a server error. */
export async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new GalelightError('INVALID_REQUEST', 'body must be valid JSON');
  }
}

/** Shape of an emailed login. Lower-cased so one address cannot register twice under different cases. */
export function emailValue(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new GalelightError('INVALID_REQUEST', 'email must be a valid address');
  }
  return value.trim().toLowerCase();
}

/** True for a D1 or SQLite uniqueness violation, which is how a concurrent duplicate registration shows up. */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
