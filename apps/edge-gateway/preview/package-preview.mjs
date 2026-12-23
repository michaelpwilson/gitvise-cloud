// What a preview container runs for a commit: the workflow file's `preview`, or, when the file declares none, the
// package.json's start script. The package.json is used only when the gateway asks for it, which it does for a pull
// request's preview, so every pull request of an ordinary Node project gets a preview with nothing to configure. It has
// no dependencies, like the supervisor.

const APP_PORT = 3000;
const RUN_MAX_CHARS = 4_000;
const NO_PREVIEW = 'the workflow file has no preview';
/** A build script that is Vite's own, after at most a type check, so an argument added to it reaches Vite. */
const PLAIN_VITE_BUILD = /^(?:tsc(?: -b| --noEmit)? && )?vite build$/;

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
  // A preview is served under a path, and a Vite build asks for its files from the root unless told otherwise.
  const build = typeof scripts.build === 'string' && PLAIN_VITE_BUILD.test(scripts.build.trim()) ? 'npm run build -- --base=./' : 'npm run build --if-present';
  return { command: `npm install --no-audit --no-fund && ${build} && npm start`, port: APP_PORT };
}

/**
 * The preview part of a workflow file: its top-level `preview` command and `port`. Everything else in the file is the
 * build's business, so a file without a `preview` line declares none, whatever it holds.
 */
function workflowPreview(source) {
  const fields = new Map();
  for (const line of source.split(/\r?\n/)) {
    const match = /^(preview|port)[ \t]*:(.*)$/.exec(line);
    if (match === null) continue;
    if (fields.has(match[1])) return { error: `workflow repeats ${match[1]}` };
    fields.set(match[1], unquote(match[2].trim()));
  }
  const preview = fields.get('preview');
  if (preview === undefined) return undefined;
  if (fields.get('port') !== String(APP_PORT)) return { error: `preview port must be ${APP_PORT}` };
  if (preview.length === 0 || preview.length > RUN_MAX_CHARS) return { error: 'preview must be one command' };
  return { command: preview, port: APP_PORT };
}

function unquote(value) {
  if (value.length >= 2 && (value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0])) {
    return value.slice(1, -1);
  }
  return value;
}

/** The command to start, or why there is none. `workflow` and `manifest` are undefined when the commit lacks them. */
export function previewFrom({ workflow, manifest, packageScripts, path }) {
  const declared = workflow === undefined ? undefined : workflowPreview(workflow);
  if (declared !== undefined) return declared;
  if (packageScripts && manifest !== undefined) return packagePreview(manifest);
  return { error: workflow === undefined ? `no ${path} in the commit` : NO_PREVIEW };
}
