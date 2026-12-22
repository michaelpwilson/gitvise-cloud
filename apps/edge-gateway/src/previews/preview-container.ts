import { Container } from '@cloudflare/containers';
import type { GatewayEnv } from '../env';

/**
 * The supervisor's control port inside a preview container. The gateway uploads the workspace here and starts the
 * preview through it. It is not the app's port, so the app can bind its own.
 */
export const PREVIEW_SUPERVISOR_PORT = 8080;

/** The port a preview serves on. A workflow file's `port` must match it, and a package.json preview is told it through PORT. */
export const PREVIEW_APP_PORT = 3000;

/**
 * One preview container per repository (`PREVIEW_CONTAINER`, named by preview id), and one per open pull request
 * (named `pr-<pull request id>`, see pull-request-preview.ts). It runs the supervisor image in ./preview, which unpacks
 * the workspace and runs the preview command. A preview with no traffic for ten minutes sleeps. Its disk goes with it,
 * so a pull request's preview is built again by its next push or reopen, not by a visit.
 */
export class PreviewContainer extends Container<GatewayEnv> {
  override defaultPort = PREVIEW_SUPERVISOR_PORT;
  override sleepAfter = '10m';
}
