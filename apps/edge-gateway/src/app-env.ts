import type { RequestTimer } from '@galelight/core';
import type { GatewayEnv } from './env';
import type { Principal } from './auth/types';

/**
 * Hono environment shared by the app and its sub-routers. `principal` is set by the auth middleware, and `timer` by the
 * timing middleware that runs before every route.
 */
export type AppEnv = {
  Bindings: GatewayEnv;
  Variables: {
    principal: Principal;
    timer: RequestTimer;
    /** Set when a billing request named another organization and the person is an owner or admin of it. */
    otherOrgBilling?: true;
  };
};
