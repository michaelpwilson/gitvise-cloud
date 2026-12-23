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

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// Bookworm's pip refuses to install outside a virtual environment unless told it may, and puts a package's programs in
// ~/.local/bin. A step's environment is built from the agent's fixed list, so both have to be there, not only in the image.
test('a step may pip install, and finds the programs it installed after the system ones', () => {
  const agent = source('container/agent.mjs');
  const base = /const BASE_ENV = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(agent)[1];
  assert.match(base, /PIP_BREAK_SYSTEM_PACKAGES: '1'/);
  assert.match(base, /PATH: '\/usr\/local\/bin:\/usr\/bin:\/bin:\/home\/node\/\.local\/bin'/);
  for (const dockerfile of ['Dockerfile', 'check/Dockerfile']) {
    assert.match(source(dockerfile), /^ENV (?:[^\n]*\\\n)*[^\n]*PIP_BREAK_SYSTEM_PACKAGES=1/m, dockerfile);
  }
});

// The sealed install reads no PIP_ variable: it runs pip isolated, with a PATH of its own.
test('the sealed install is not touched by either', () => {
  assert.match(source('container/install.mjs'), /const PIP = \['-m', 'pip', '--isolated'/);
  const argv = source('../../packages/adapter-cloudflare/src/sandbox/install-argv.ts');
  assert.match(argv, /PATH: '\/usr\/local\/bin:\/usr\/bin:\/bin',/);
});

// A customer's step says `python` and `pip`. Debian's python3 alone answers to neither.
for (const dockerfile of ['Dockerfile', 'check/Dockerfile']) {
  test(`${dockerfile} answers to python and pip`, () => {
    const installed = aptPackages(dockerfile);
    for (const name of ['python3', 'python-is-python3', 'python3-pip']) {
      assert.ok(installed.includes(name), `${dockerfile} does not install ${name}`);
    }
  });
}
