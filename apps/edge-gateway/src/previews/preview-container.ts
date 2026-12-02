import { Container } from '@cloudflare/containers';
import type { GatewayEnv } from '../env';

/**
 * The supervisor's control port inside a preview container. The gateway uploads the workspace here and starts the
 * preview through it. It is not the app's port, so the app can bind its own.
 */
export const PREVIEW_SUPERVISOR_PORT = 8080;

/** The port a repository's default-branch preview serves on. The workflow file's `port` must match it. */
export const PREVIEW_APP_PORT = 3000;

/**
 * One preview container per repository (`PREVIEW_CONTAINER`, named by preview id). It runs the supervisor image in
 * ./preview, which unpacks the workspace and runs the preview command. A preview with no traffic for ten minutes
 * sleeps, and the next request wakes it.
 */
export class PreviewContainer extends Container<GatewayEnv> {
  override defaultPort = PREVIEW_SUPERVISOR_PORT;
  override sleepAfter = '10m';
}
