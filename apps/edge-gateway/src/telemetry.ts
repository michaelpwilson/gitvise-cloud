import {
  formatTraceLogLine,
  isDebugTimingRequested,
  RequestTimer,
  resolveTraceId,
  SERVER_TIMING_HEADER,
  shouldLogTiming,
  TRACE_ID_HEADER,
} from '@galelight/core';

/**
 * The gateway's timer for one request. The trace ID is the caller's when it is well formed, so a browser request can be
 * followed from the web Worker through this gateway into apps/api. A missing or malformed ID is replaced with a new one.
 */
export function gatewayTimerFor(request: Request): RequestTimer {
  const url = new URL(request.url);
  return new RequestTimer({
    traceId: resolveTraceId(request.headers.get(TRACE_ID_HEADER), () => crypto.randomUUID()),
    method: request.method,
    path: url.pathname,
    debug: isDebugTimingRequested(url.searchParams.get('debugTiming')),
  });
}

/**
 * Adds `X-Trace-Id` and `Server-Timing` to a response, whoever built it. The upstream's own values are kept: its trace
 * ID when it sent one, and its `Server-Timing` entries first and unchanged, so apps/web still reads the API's four
 * metrics. The gateway's `edge` entries follow them. A WebSocket upgrade is returned as it is, since its handshake is
 * not a timed exchange.
 */
export function withGatewayTiming(response: Response, timer: RequestTimer): Response {
  if (response.status === 101 || response.webSocket) {
    return response;
  }
  const summary = timer.summarize(response.status);
  if (shouldLogTiming(summary)) {
    console.log(formatTraceLogLine(summary));
  }
  const headers = new Headers(response.headers);
  if (!headers.has(TRACE_ID_HEADER)) {
    headers.set(TRACE_ID_HEADER, timer.traceId);
  }
  headers.set(SERVER_TIMING_HEADER, mergeServerTiming(headers.get(SERVER_TIMING_HEADER), edgeTiming(summary)));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function edgeTiming(summary: ReturnType<RequestTimer['summarize']>): string {
  const entries = [`edge;dur=${milliseconds(summary.totalMs)}`];
  if (summary.upstreamCalls > 0) {
    entries.push(`edge-upstream;dur=${milliseconds(summary.upstreamMs)}`);
  }
  return entries.join(', ');
}

function mergeServerTiming(upstream: string | null, edge: string): string {
  return upstream === null || upstream.trim() === '' ? edge : `${upstream.trim()}, ${edge}`;
}

function milliseconds(value: number): string {
  return Math.max(0, value).toFixed(1);
}
