import { GitViseSandbox } from '@galelight/adapter-cloudflare';

/**
 * The check container. It behaves exactly as the sandbox does: a lease, a commit hydrated into /workspace, one
 * command run with no network. Only its image differs, which wrangler.jsonc sets: the gitvise repository's
 * dependencies are already in /workspace, so the commit lands on top of them.
 */
export class GitViseCheckSandbox extends GitViseSandbox {
  // A check holds a 2 GB dependency tree. Keeping the container a little longer saves starting it again for the
  // second check of a sprint.
  override sleepAfter = '5m';
}
