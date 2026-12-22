/**
 * The build queues whose steps run in apps/api. A step has no executor on the gateway: the gateway signs it,
 * forwards it to the apps/api container, and records the result the container returns. `agent-qa` and
 * `agent-review` are the QA and review steps Elena runs; without them a handoff to Elena fails with no chat line.
 *
 * apps/api trusts what a signed step says, so only apps/api may queue one. A tenant's flow is refused these
 * queues (see `scopeFlowSpec`). This module imports nothing, so tenancy and the forwarder can both use it.
 */
export const API_BUILD_QUEUES = [
  'agent-react-frontend',
  'agent-db-schema',
  'agent-rust-backend',
  'agent-qa',
  'agent-review',
] as const;
