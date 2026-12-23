// Supervisor for one repository's default-branch preview. The gateway drives it over HTTP on port 8080:
//   POST /workspace   the commit as a tar archive. Replaces /workspace.
//   POST /start       {"workflowFilePath": "...", "packageScripts": false}. Runs that file's preview. With
//                     packageScripts, a commit whose workflow file is absent or declares no preview is started from its
//                     package.json instead (package-preview.mjs). Replaces any run.
//   GET  /ready       200 once the app answers on port 3000, 503 while it does not, 500 if the app exited.
//   GET  /logs        the last part of the app's output.
//   GET  /health      200 while the supervisor is up.
// It has no dependencies. Node 22 runs it as it is.
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { createServer } from 'node:http';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { previewFrom } from './package-preview.mjs';

const WORKSPACE = '/workspace';
const SUPERVISOR_PORT = 8080;
const APP_PORT = 3000;
const LOG_MAX_CHARS = 200_000;

let child = undefined;
let exitCode = undefined;
let logs = '';

function appendLog(text) {
  logs = (logs + text).slice(-LOG_MAX_CHARS);
}

function stopChild() {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      // The group is already gone.
    }
  }
  child = undefined;
  exitCode = undefined;
}

async function unpack(request) {
  await rm(WORKSPACE, { recursive: true, force: true });
  await mkdir(WORKSPACE, { recursive: true });
  await new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-x', '-C', WORKSPACE], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    tar.stderr.on('data', (chunk) => (stderr += chunk));
    tar.on('error', reject);
    tar.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${stderr.slice(0, 300)}`))));
    request.pipe(tar.stdin);
  });
}

/** The preview to run (package-preview.mjs): the workflow file's, or with `packageScripts` the package.json's. */
async function previewOf(workflowFilePath, packageScripts) {
  const read = (path) => readFile(`${WORKSPACE}/${path}`, 'utf8').catch(() => undefined);
  return previewFrom({ workflow: await read(workflowFilePath), manifest: await read('package.json'), packageScripts, path: workflowFilePath });
}

async function start(workflowFilePath, packageScripts) {
  const parsed = await previewOf(workflowFilePath, packageScripts);
  if (parsed.error !== undefined) return { status: 422, body: { error: parsed.error } };
  stopChild();
  logs = '';
  const next = spawn('sh', ['-c', parsed.command], {
    cwd: WORKSPACE,
    detached: true,
    env: { ...process.env, PORT: String(APP_PORT), HOST: '0.0.0.0', CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  next.stdout.on('data', (chunk) => appendLog(chunk.toString('utf8')));
  next.stderr.on('data', (chunk) => appendLog(chunk.toString('utf8')));
  next.on('exit', (code) => {
    if (child === next) exitCode = code ?? 1;
  });
  child = next;
  return { status: 200, body: { started: true } };
}

function ready() {
  if (child === undefined) return Promise.resolve({ status: 503, body: { ready: false, reason: 'not started' } });
  if (exitCode !== undefined) return Promise.resolve({ status: 500, body: { ready: false, exitCode, logs: logs.slice(-2000) } });
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port: APP_PORT }, () => {
      socket.destroy();
      resolve({ status: 200, body: { ready: true } });
    });
    socket.setTimeout(2_000, () => {
      socket.destroy();
      resolve({ status: 503, body: { ready: false, reason: 'no answer yet' } });
    });
    socket.on('error', () => resolve({ status: 503, body: { ready: false, reason: 'no answer yet' } }));
  });
}

function sendJson(response, result) {
  response.writeHead(result.status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(result.body));
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', 'http://supervisor');
    if (request.method === 'GET' && url.pathname === '/health') return sendJson(response, { status: 200, body: { ok: true } });
    if (request.method === 'GET' && url.pathname === '/ready') return sendJson(response, await ready());
    if (request.method === 'GET' && url.pathname === '/logs') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return response.end(logs);
    }
    if (request.method === 'POST' && url.pathname === '/workspace') {
      await unpack(request);
      stopChild();
      return sendJson(response, { status: 200, body: { unpacked: true } });
    }
    if (request.method === 'POST' && url.pathname === '/start') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const path = typeof body.workflowFilePath === 'string' ? body.workflowFilePath : '.gitvise/workflows.yml';
      return sendJson(response, await start(path, body.packageScripts === true));
    }
    return sendJson(response, { status: 404, body: { error: 'no such route' } });
  } catch (error) {
    return sendJson(response, { status: 500, body: { error: error instanceof Error ? error.message : 'failed' } });
  }
});

server.listen(SUPERVISOR_PORT, '0.0.0.0', () => {
  console.log(`preview supervisor listening on ${SUPERVISOR_PORT}`);
});
