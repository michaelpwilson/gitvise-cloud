import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/** What the apt step of an image installs. */
function aptPackages(dockerfile) {
  const source = readFileSync(new URL(`../${dockerfile}`, import.meta.url), 'utf8').replace(/\\\n/g, ' ');
  const match = /apt-get install -y --no-install-recommends ([^&]+)/.exec(source);
  assert.ok(match, `${dockerfile} has no apt install step`);
  return match[1].trim().split(/\s+/);
}

// A customer's step says `python` and `pip`. Debian's python3 alone answers to neither.
for (const dockerfile of ['Dockerfile', 'check/Dockerfile']) {
  test(`${dockerfile} answers to python and pip`, () => {
    const installed = aptPackages(dockerfile);
    for (const name of ['python3', 'python-is-python3', 'python3-pip']) {
      assert.ok(installed.includes(name), `${dockerfile} does not install ${name}`);
    }
  });
}
