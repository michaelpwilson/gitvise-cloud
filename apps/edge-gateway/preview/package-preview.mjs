// How a commit with no preview in its workflow file is started: from its package.json. The supervisor uses this only
// when the gateway asks for it, which it does for a pull request's preview, so every pull request of an ordinary Node
// project gets a preview with nothing to configure. It has no dependencies, like the supervisor.

const APP_PORT = 3000;

/**
 * The preview command for a package.json: install, run `build` when the package has one, then `start`. The app is
 * told its port through PORT, which the supervisor sets to 3000. The command is fixed text: nothing from the file is
 * placed in it, and npm runs the scripts by name.
 */
export function packagePreview(source) {
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { error: 'package.json is not valid JSON' };
  }
  const scripts = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed.scripts : undefined;
  const start = typeof scripts === 'object' && scripts !== null ? scripts.start : undefined;
  if (typeof start !== 'string' || start.trim().length === 0) {
    return { error: 'package.json has no start script' };
  }
  return { command: 'npm install --no-audit --no-fund && npm run build --if-present && npm start', port: APP_PORT };
}
