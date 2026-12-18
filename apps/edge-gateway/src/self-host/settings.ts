import type { GatewayEnv } from '../env';

type SelfHostSettings = Pick<GatewayEnv, 'SELF_HOST_WORKSPACE_ID' | 'SELF_HOST_REPOSITORY_ID' | 'SELF_HOST_DAILY_TOKEN_CEILING'>;

export type SelfHostContainerEnv = {
  readonly SELF_HOST_WORKSPACE_ID?: string;
  readonly SELF_HOST_REPOSITORY_ID?: string;
  readonly SELF_HOST_DAILY_TOKEN_CEILING?: string;
};

function present(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

/**
 * The self-hosting settings apps/api needs. Unset and blank values are left out, so apps/api sees
 * either a real value or nothing. With no ceiling apps/api's loop refuses to spend.
 */
export function selfHostContainerEnv(env: SelfHostSettings): SelfHostContainerEnv {
  const values = {
    SELF_HOST_WORKSPACE_ID: present(env.SELF_HOST_WORKSPACE_ID),
    SELF_HOST_REPOSITORY_ID: present(env.SELF_HOST_REPOSITORY_ID),
    SELF_HOST_DAILY_TOKEN_CEILING: present(env.SELF_HOST_DAILY_TOKEN_CEILING),
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as SelfHostContainerEnv;
}
