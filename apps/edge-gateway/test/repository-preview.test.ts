import { describe, expect, it } from 'vitest';
import { previewJobOf } from '../src/previews/repository-preview';

const good = {
  repoId: '7c9e4dd8-174a-473e-b6d8-56ed2e6ddef6',
  previewId: '2c1f6a3e-9b7d-4e8a-8f10-5d6c7b8a9e0f',
  owner: 'user-usrd58ed',
  repoName: 'gv-smoke-mx6c0qfx',
  commitSha: 'a94fc3f0123456789abcdef0123456789abcdef0',
  workflowFilePath: '.gitvise/workflows.yml',
};

describe('previewJobOf', () => {
  it('accepts a repository preview job', () => {
    expect(previewJobOf(good)).toEqual({
      repoId: good.repoId,
      previewId: good.previewId,
      commitSha: good.commitSha,
      workflowFilePath: good.workflowFilePath,
    });
  });

  it('refuses a commit that is not a full sha', () => {
    expect(previewJobOf({ ...good, commitSha: 'a94fc3f' })).toBeUndefined();
  });

  it('refuses a repo id that is not a uuid', () => {
    expect(previewJobOf({ ...good, repoId: 'not-a-uuid' })).toBeUndefined();
  });

  it('refuses a missing workflow path', () => {
    expect(previewJobOf({ ...good, workflowFilePath: '' })).toBeUndefined();
  });

  it('refuses data that is not an object', () => {
    expect(previewJobOf(undefined)).toBeUndefined();
    expect(previewJobOf('job')).toBeUndefined();
  });
});
