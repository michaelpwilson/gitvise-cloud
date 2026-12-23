/**
 * The end of a failed app's output, as the pull request's page may show it. The app is the pull request's own code, so
 * its output is not trusted: escape sequences and control characters are removed, and what looks like an environment
 * value or a credential is masked. It goes to apps/api in the report and nowhere else, not to our logs.
 */

export const PREVIEW_DETAIL_MAX_CHARS = 4_000;
export const PREVIEW_DETAIL_MAX_LINES = 40;

/** Only the end of the output is read, which bounds the cost. */
const READ_CHARS = 20_000;

/** CSI, OSC and the other escape sequences. */
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[ -/]*[0-~])/g;
/** Control characters but the newline, and the marks that reorder text on a screen. */
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const MASK = '[removed]';

const SECRETS: readonly (readonly [RegExp, string])[] = [
  // NAME=value, as a shell or a .env file writes it, and NAME: 'value', as Node prints an environment.
  [/(^|[\s"'`;])((?:[A-Z_][A-Z0-9_]+|npm_config_[^\s=]{1,200})=)("[^"\n]*"|'[^'\n]*'|[^\s"']+)/gm, `$1$2${MASK}`],
  [/(^[ \t]*['"]?[A-Z_][A-Z0-9_]+['"]?: )('[^'\n]*'|"[^"\n]*")/gm, `$1${MASK}`],
  // This platform's keys and tokens, and the common ones of others.
  [/\b(?:gv[a-z]{0,8}_(?:[a-z]{1,8}_)?|gh[opsur]_|github_pat_|npm_|sk-|AKIA)[A-Za-z0-9_-]{12,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{1,2000}\.[A-Za-z0-9_-]{1,4000}\.[A-Za-z0-9_-]{1,2000}/g, MASK],
  [/\b(Bearer|Basic|token) +[A-Za-z0-9._~+/=-]{12,}/gi, `$1 ${MASK}`],
  // A user and password in an address, a preview's own link, and a secret in a query.
  [/\/\/[^/\s:@]{0,200}:[^/\s@]{1,500}@/g, `//${MASK}@`],
  [/(\/(?:pr|repo)-preview\/[^/\s]{1,100}\/)[^/\s"']+/g, `$1${MASK}`],
  [/([?&][A-Za-z_-]{0,40}(?:token|key|secret|sig|signature|password)=)[^&\s"']+/gi, `$1${MASK}`],
];

/**
 * The last whole lines of `output` that fit, with the exit code after them. Undefined when there is neither. `lead` is
 * ours, goes first and counts toward what fits.
 */
export function previewDetail(output: string, exitCode?: number, lead?: string): string | undefined {
  const tail = output.slice(-READ_CHARS);
  // A line the cut above went through is left out.
  const whole = output.length > tail.length && output[output.length - tail.length - 1] !== '\n' ? tail.slice(tail.indexOf('\n') + 1 || tail.length) : tail;
  const clean = SECRETS.reduce(
    (text, [pattern, with_]) => text.replace(pattern, with_),
    whole.replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(CONTROLS, ''),
  ).trimEnd();
  const lines = clean === '' ? [] : clean.split('\n');
  const last = exitCode === undefined ? [] : [`exit code ${exitCode}`];
  const first = lead === undefined ? [] : [lead];
  let chars = [...first, ...last].join('\n').length;
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0 && kept.length + first.length + last.length < PREVIEW_DETAIL_MAX_LINES; i -= 1) {
    chars += lines[i]!.length + 1;
    if (chars > PREVIEW_DETAIL_MAX_CHARS) break;
    kept.push(lines[i]!);
  }
  const detail = [...first, ...kept.reverse(), ...last].join('\n');
  return detail === '' ? undefined : detail;
}
