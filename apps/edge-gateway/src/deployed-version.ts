import type { GatewayEnv } from './env';

const COMMIT = /^[0-9a-f]{7,40}(-dirty)?$/;

function commitOf(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim().toLowerCase();
  return COMMIT.test(trimmed) ? trimmed : null;
}

/**
 * The commits this deploy was built from: `app` is the gitvise checkout (the apps/api container image), `gateway` is
 * this repository. The deploy passes both as plain vars. `-dirty` marks a checkout that had uncommitted changes.
 * Null when the deploy did not say, or said something that is not a commit.
 */
export function deployedVersion(env: Pick<GatewayEnv, 'APP_COMMIT' | 'GATEWAY_COMMIT'>): { app: string | null; gateway: string | null } {
  return { app: commitOf(env.APP_COMMIT), gateway: commitOf(env.GATEWAY_COMMIT) };
}
