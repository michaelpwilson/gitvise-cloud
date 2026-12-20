import { GalelightError } from '@galelight/core';

/** Wraps unknown failures from a Cloudflare binding without leaking non-GitVise error types. */
export function upstreamError(message: string, cause?: unknown): GalelightError {
  const suffix = cause instanceof Error ? `: ${cause.message}` : '';
  return new GalelightError('UPSTREAM_FAILURE', `${message}${suffix}`);
}

export function invalid(message: string): GalelightError {
  return new GalelightError('INVALID_REQUEST', message);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
