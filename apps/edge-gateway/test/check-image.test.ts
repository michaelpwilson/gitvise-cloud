import { describe, expect, it } from 'vitest';
import { CHECK_IMAGE, sandboxForImage } from '../src/checks/check-image';

describe('sandboxForImage', () => {
  const sandbox = { name: 'sandbox' };
  const checks = { name: 'checks' };

  it('sends a check run to the check container and everything else to the sandbox', () => {
    expect(sandboxForImage(CHECK_IMAGE, sandbox, checks)).toBe(checks);
    expect(sandboxForImage('gitvise-ci-default', sandbox, checks)).toBe(sandbox);
    expect(sandboxForImage('anything-else', sandbox, checks)).toBe(sandbox);
  });

  it('refuses a check run on a deployment with no check container, and never runs it in the plain sandbox', () => {
    expect(() => sandboxForImage(CHECK_IMAGE, sandbox, undefined)).toThrow('the check container is not deployed here');
  });
});
