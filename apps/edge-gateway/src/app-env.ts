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
    /** The signed-in person's role in the organization a billing request is about, as the database has it now. */
    billingRole?: string;
    /** Set when a billing request named an organization other than the session's own. */
    otherOrgBilling?: true;
    /** Why the API key just presented was refused, when the caller may be told. */
    keyRefusal?: string;
  };
};
