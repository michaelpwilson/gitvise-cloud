import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { after, test } from 'node:test';
import { askFirstPage, portOpen, readinessCheck } from './readiness.mjs';

/** A check over a clock and an app that the test drives. `answers` is what each GET / gets: a status, or a promise. */
function world(answers) {
  const w = { time: 0, open: true, asked: 0 };
  w.check = readinessCheck({
    open: async () => w.open,
    ask: async () => answers[Math.min(w.asked++, answers.length - 1)],
    now: () => w.time,
    answerWaitMs: 5,
  });
  w.at = (time) => {
    w.time = time;
    return w.check();
  };
  return w;
}

const READY = { status: 200, body: { ready: true } };
const WAITING = { status: 503, body: { ready: false, reason: 'no answer yet' } };
const erring = (firstPageStatus) => ({ status: 503, body: { ready: false, reason: 'first page error', firstPageStatus } });
const failed = (firstPageStatus) => ({ status: 503, body: { ready: false, reason: 'first page error', firstPageStatus, failed: true } });
const never = new Promise(() => {});

test('an answer under 500 is ready: a page, a redirect, a refusal, no first page', async () => {
  for (const status of [200, 204, 302, 401, 403, 404, 499]) assert.deepEqual(await world([status]).at(0), READY, String(status));
});

test('a closed port is not ready and the app is not asked', async () => {
  const w = world([200]);
  w.open = false;
  assert.deepEqual(await w.at(60_000), WAITING);
  assert.equal(w.asked, 0);
});

test('an app that answers 503 while it starts and then 200 is ready', async () => {
  const w = world([503, 503, 200]);
  assert.deepEqual(await w.at(0), erring(503));
  assert.deepEqual(await w.at(3_000), erring(503));
  assert.deepEqual(await w.at(6_000), READY);
});

test('5xx for 20 seconds in a row is a failed app, and stays one without asking again', async () => {
  const w = world([500]);
  assert.deepEqual(await w.at(0), erring(500));
  assert.deepEqual(await w.at(19_000), erring(500));
  assert.deepEqual(await w.at(20_000), failed(500));
  assert.deepEqual(await w.at(30_000), failed(500));
  assert.equal(w.asked, 3);
});

test('once ready the app is not asked again', async () => {
  const w = world([200, 500]);
  await w.at(0);
  assert.deepEqual(await w.at(60_000), READY);
  assert.equal(w.asked, 1);
});

test('the app is asked at most once a second', async () => {
  const w = world([500]);
  for (let time = 0; time < 3_000; time += 100) await w.at(time);
  assert.equal(w.asked, 3);
});

test('no answer is waited for 20 seconds, with one request open, and then the open port is enough', async () => {
  const w = world([never]);
  assert.deepEqual(await w.at(0), WAITING);
  assert.deepEqual(await w.at(19_000), WAITING);
  assert.deepEqual(await w.at(20_000), READY);
  assert.equal(w.asked, 1);
});

test('a connection that ends without an answer is the same as none, and breaks a row of 5xx', async () => {
  const w = world([500, undefined, undefined]);
  await w.at(0);
  assert.deepEqual(await w.at(3_000), WAITING);
  assert.deepEqual(await w.at(21_000), READY);
});

test('a request left open after a 5xx does not hold the preview for ever', async () => {
  const w = world([503, never]);
  await w.at(0);
  await w.at(3_000);
  assert.deepEqual(await w.at(23_000), READY);
});

const servers = [];
after(() => servers.forEach((server) => { server.closeAllConnections?.(); server.close(); }));
const listen = (server) => new Promise((resolve) => { servers.push(server); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

test('GET / names the app localhost, does not follow a redirect, and does not wait for the body', async () => {
  const seen = [];
  const port = await listen(createServer((request, response) => {
    seen.push([request.method, request.url, request.headers.host]);
    response.writeHead(302, { location: '/elsewhere' });
    response.write('a body that never ends');
  }));
  assert.equal(await askFirstPage(port, 2_000), 302);
  assert.deepEqual(seen, [['GET', '/', 'localhost:3000']]);
});

test('GET / is bounded in time, and something that is not HTTP is no answer', async () => {
  assert.equal(await askFirstPage(await listen(createServer(() => {})), 100), undefined);
  assert.equal(await askFirstPage(await listen(createTcp((socket) => socket.end('hello\n'))), 2_000), undefined);
});

test('the port is open or it is not', async () => {
  const port = await listen(createTcp(() => {}));
  assert.equal(await portOpen(port), true);
  assert.equal(await portOpen(1), false);
});
