/** The dead-letter queue of the swarm queue, in production and in staging. */
export function isSwarmDeadLetterQueue(queue: string): boolean {
  return queue === 'gitvise-swarm-tasks-dlq' || queue === 'gitvise-swarm-tasks-staging-dlq';
}
