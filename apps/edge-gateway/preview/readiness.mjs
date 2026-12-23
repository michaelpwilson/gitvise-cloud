// Whether a preview's app is ready: its port is open and its first page is not an error. An open port alone is not
// enough, because an app can listen and answer every request with 500.
import { request } from 'node:http';
import { connect } from 'node:net';

/** How long a first page may keep answering 5xx before the app is failed, or not answer before the port is enough. */
const FIRST_PAGE_WAIT_MS = 20_000;
/** GET / can have effects in an app, so it is asked no oftener than this. */
const ASK_EVERY_MS = 1_000;
/** How long one /ready waits for the answer. The request stays open after it. */
const ANSWER_WAIT_MS = 2_000;
/** What the app is called when it is asked, as the gateway serves it (preview-serve.ts). */
const APP_HOST = 'localhost:3000';

export function portOpen(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(2_000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => resolve(false));
  });
}

/** The status of GET /, or undefined when there was none in time. No redirect is followed and no body is read. */
export function askFirstPage(port, timeoutMs = FIRST_PAGE_WAIT_MS) {
  return new Promise((resolve) => {
    const asked = request({ host: '127.0.0.1', port, path: '/', agent: false, headers: { host: APP_HOST, accept: 'text/html,*/*', 'accept-encoding': 'identity' } });
    const timer = setTimeout(() => done(undefined), timeoutMs);
    const done = (status) => {
      clearTimeout(timer);
      asked.destroy();
      resolve(status);
    };
    asked.on('response', (response) => done(response.statusCode));
    asked.on('upgrade', (response, socket) => {
      socket.destroy();
      done(response.statusCode);
    });
    asked.on('error', () => done(undefined));
    asked.end();
  });
}

const yes = () => ({ status: 200, body: { ready: true } });
const no = (reason, more = {}) => ({ status: 503, body: { ready: false, reason, ...more } });

/**
 * What `/ready` answers for one run of an app, asked again and again. A verdict, ready or failed, is kept: the app is
 * not asked after it. A failed first page stays a 503, which a gateway that does not know it waits out, and `failed`
 * tells one that does.
 */
export function readinessCheck({ open, ask, now = Date.now, answerWaitMs = ANSWER_WAIT_MS }) {
  let verdict;
  let openedAt;
  let askedAt = -Infinity;
  let asking;
  /** When the current row of 5xx answers began, and its last status. */
  let erringSince;
  let errorStatus;

  const answered = (status) => {
    asking = undefined;
    if (status !== undefined && status < 500) {
      verdict = yes();
      return;
    }
    if (status === undefined) {
      erringSince = undefined;
      return;
    }
    erringSince ??= now();
    errorStatus = status;
    if (now() - erringSince >= FIRST_PAGE_WAIT_MS) verdict = no('first page error', { firstPageStatus: status, failed: true });
  };

  return async function check() {
    if (verdict !== undefined) return verdict;
    if (!(await open())) {
      erringSince = undefined;
      return no('no answer yet');
    }
    openedAt ??= now();
    if (asking === undefined && now() - askedAt >= ASK_EVERY_MS) {
      askedAt = now();
      asking = Promise.resolve(ask()).then(answered, () => answered(undefined));
    }
    if (asking !== undefined) {
      let timer;
      await Promise.race([asking, new Promise((resolve) => (timer = setTimeout(resolve, answerWaitMs)))]);
      clearTimeout(timer);
    }
    if (verdict !== undefined) return verdict;
    // A first page that is slow to answer, a first compile for one, does not hold the preview back for longer.
    const unanswered = asking !== undefined && now() - askedAt >= FIRST_PAGE_WAIT_MS;
    if (unanswered || (erringSince === undefined && now() - openedAt >= FIRST_PAGE_WAIT_MS)) return (verdict = yes());
    return erringSince === undefined ? no('no answer yet') : no('first page error', { firstPageStatus: errorStatus });
  };
}
