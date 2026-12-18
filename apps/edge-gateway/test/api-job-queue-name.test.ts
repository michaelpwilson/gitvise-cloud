import { describe, expect, it } from 'vitest';
import { isApiJobsQueue } from '../src/queues/api-job-message';

describe('isApiJobsQueue', () => {
  it('recognises the apps/api job queue in production and in staging', () => {
    expect(isApiJobsQueue('gitvise-api-jobs')).toBe(true);
    expect(isApiJobsQueue('gitvise-api-jobs-staging')).toBe(true);
  });

  it('does not take the swarm queue, a dead-letter queue, or a lookalike for it', () => {
    for (const name of ['gitvise-swarm-tasks', 'gitvise-swarm-tasks-staging', 'gitvise-api-jobs-dlq', 'gitvise-api-jobs-staging-dlq', 'gitvise-api-jobs-other', '']) {
      expect(isApiJobsQueue(name)).toBe(false);
    }
  });
});
