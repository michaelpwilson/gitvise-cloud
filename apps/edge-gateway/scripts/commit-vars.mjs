/**
 * The `--var` arguments that tell a deployed gateway which commits it was built from. The deploy in the gitvise
 * repository (scripts/deploy-cloudflare.mjs) reads both checkouts and passes them here in the environment:
 *   GALELIGHT_APP_COMMIT      the gitvise checkout, which the apps/api image is built from
 *   GALELIGHT_GATEWAY_COMMIT  this repository
 * `/api/health` reports them (src/deployed-version.ts). An unset commit passes nothing, and the gateway then says it
 * does not know, which the readiness suite refuses to run against.
 */
const COMMIT = /^[0-9a-f]{7,40}(-dirty)?$/;

const VARS = [
  ['GALELIGHT_APP_COMMIT', 'APP_COMMIT'],
  ['GALELIGHT_GATEWAY_COMMIT', 'GATEWAY_COMMIT'],
];

export function commitVarArgs(env) {
  const args = [];
  for (const [from, to] of VARS) {
    const value = env[from];
    if (value === undefined || value === '') continue;
    if (!COMMIT.test(value)) {
      throw new Error(`${from} is not a commit (7 to 40 hex characters, optionally ending -dirty)`);
    }
    args.push('--var', `${to}:${value}`);
  }
  return args;
}
