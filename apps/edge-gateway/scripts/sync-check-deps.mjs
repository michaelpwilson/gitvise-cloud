// Copies what `npm ci` needs from the gitvise repository into ./check/deps, so the check image can install that
// repository's dependencies at build time. The Dockerfile cannot reach the sibling repository: its build context
// is this app. Only manifests are copied, never source.
//
// Source: GITVISE_REPO_SOURCE, or ../../../gitvise.

import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The files an install reads: the root manifest and lockfile, and the manifest of each package the lockfile links. */
export function manifestsOf(lock) {
  const linked = Object.values(lock.packages ?? {})
    .filter((entry) => entry.link === true && typeof entry.resolved === 'string')
    .map((entry) => entry.resolved);
  for (const path of linked) {
    if (path.startsWith('/') || path.split('/').some((part) => part === '..' || part === '.' || part === '')) {
      throw new Error(`package-lock.json links a package outside the repository: ${path}`);
    }
  }
  return ['package.json', 'package-lock.json', ...[...new Set(linked)].sort().map((path) => `${path}/package.json`)];
}

async function main() {
  const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const source = resolve(process.env.GITVISE_REPO_SOURCE ?? join(appRoot, '../../../gitvise'));
  const destination = join(appRoot, 'check', 'deps');
  let lock;
  try {
    lock = JSON.parse(await readFile(join(source, 'package-lock.json'), 'utf8'));
  } catch {
    console.error(`package-lock.json not found in ${source}. Set GITVISE_REPO_SOURCE to override.`);
    process.exit(1);
  }
  await rm(destination, { recursive: true, force: true });
  for (const file of manifestsOf(lock)) {
    await mkdir(dirname(join(destination, file)), { recursive: true });
    await cp(join(source, file), join(destination, file));
  }
  console.log(`[sync-check-deps] copied ${manifestsOf(lock).length} manifests from ${source}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
