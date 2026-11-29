/**
 * 9Router API Server
 * 
 * Standalone LLM API server that uses the 9router codebase as a library.
 * Provides the same LLM proxy endpoints as the full Next.js app, without
 * the dashboard UI, for lighter resource usage.
 */

// Register the better-sqlite3 resolve hook FIRST: 9router's source files load
// `better-sqlite3` lazily, and this hook redirects them to this project's copy
// (pinned to a version with a Node 26 prebuilt binary) instead of the broken
// install inside the 9router repo.
import './src/sqlite-binding-hook.mjs';

import express from 'express';
import { createRequire } from 'module';

// Initialize open-sse proxy fetch patch (must be first)
import '9router/open-sse/index.js';

// Import public API from 9router
import {
  handleChat,
  initConsoleLogCapture,
  getConsoleLogs,
  getConsoleEmitter,
  clearConsoleLogs,
  getSettings,
  startHeadroomProxy,
  stopHeadroomProxy,
  DEFAULT_HEADROOM_URL,
  isLoopbackHeadroomUrl,
  probeProxyRunning,
} from './src/exports.js';

import {
  postMcpGateway,
  getMcpGateway,
  shutdownStdioChildren,
} from './src/mcpGateway.js';

// Headroom compression shim: re-implements the removed headroom-ai
// `/v1/compress` HTTP contract in-process, backed by the headroom-ai Python
// library. Installed AFTER the open-sse fetch patch (server.ts imports
// '9router/open-sse/index.js' first) so it composes on top of it.
import { initHeadroomCompressShim, stopCompressWorker } from './src/headroomCompressShim.js';

const require = createRequire(import.meta.url);
const packageJson = require('./package.json');

const app = express();
const PORT = process.env.PORT || 20127;

// Initialize console log capture for SSE streaming
initConsoleLogCapture();

// Headroom /v1/compress shim (must run after the open-sse fetch patch above)
initHeadroomCompressShim();

// CORS middleware — MUST run before the early-flush shim: it calls res.header(),
// which throws ERR_HTTP_HEADERS_SENT once a stream response has been committed.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Request-arrival instrumentation: Cloudflare's 100s clock starts when the edge
// receives the request, but Express only reaches the handlers after the body is
// uploaded and parsed. Log the arrival wall-clock and body-parse duration so a
// 524 can be split into "never reached origin" (no arrival line) vs "arrived and
// hung" (arrival line, no first_byte).
app.use((req, res, next) => {
  req._t0 = Date.now();
  if (req.method === 'POST' && req.path.startsWith('/v1/')) {
    const cl = req.get('content-length');
    console.log(`[req] ${JSON.stringify({ evt: 'arrival', path: req.path, content_length: cl ? Number(cl) : null, encoding: req.get('content-encoding') ?? null })}`);
  }
  next();
});

// Early SSE flush: Cloudflare's 524 fires when the origin returns no response
// headers within 100s, but a slow client upload can burn that budget before the
// body is even parsed (measured: p95 66s upload, some clients at 2 KB/s). When
// the body declares "stream":true we flush 200 + an SSE comment on arrival so
// the edge timer stops; every later error is delivered as an SSE frame instead
// of an HTTP status. Set EARLY_SSE_FLUSH=off to disable.
const EARLY_SSE_FLUSH = process.env.EARLY_SSE_FLUSH !== 'off';
const EARLY_CARRY_BYTES = 32; // overlap so a marker split across chunks still matches

app.use((req, res, next) => {
  if (!EARLY_SSE_FLUSH || req.method !== 'POST' || !req.path.startsWith('/v1/')) return next();
  let carry = '';
  let active = true;
  const onData = (chunk) => {
    if (!active) return;
    // Scan the WHOLE body, not just a prefix: "stream":true typically sits after
    // a multi-megabyte `messages` array. Only a small carry is retained, so this
    // is O(chunk) per event rather than O(body).
    const slice = carry + chunk.toString('utf8');
    if (!/"stream"\s*:\s*true/.test(slice)) {
      carry = slice.slice(-EARLY_CARRY_BYTES);
      return;
    }
    active = false;
    req.off('data', onData);
    try {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.write(': ping\n\n');
      res._earlyFlushed = true;
      console.log(`[req] ${JSON.stringify({ evt: 'early_flush', path: req.path })}`);
    } catch (e) { console.log(`[req] ${JSON.stringify({ evt: 'early_flush_failed', err: String(e && e.message) })}`); }
  };
  req.on('data', onData);
  req.on('end', () => req.off('data', onData));
  next();
});

// Parse JSON bodies
app.use(express.json({ limit: '50mb' }));

app.use((req, res, next) => {
  if (req._t0 && req.method === 'POST' && req.path.startsWith('/v1/')) {
    console.log(`[req] ${JSON.stringify({ evt: 'body_parsed', path: req.path, upload_ms: Date.now() - req._t0 })}`);
  }
  next();
});

// CORS runs above, before body parsing — keeping it here would break early-flushed
// streams (res.header throws after headers are committed).

// === Health & Status ===

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    mode: 'api-only',
    version: packageJson.version,
    timestamp: new Date().toISOString(),
  });
});

// === Console Log SSE Streaming ===

app.get('/api/translator/console-logs/stream', (req, res) => {
  const emitter = getConsoleEmitter();
  const bufferedLogs = getConsoleLogs();

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  // Send buffered logs on connect
  if (bufferedLogs.length > 0) {
    res.write(`data: ${JSON.stringify({ type: 'init', logs: bufferedLogs })}\n\n`);
  }

  // Stream new log lines
  const onLine = (line) => {
    try {
      res.write(`data: ${JSON.stringify({ type: 'line', line })}\n\n`);
    } catch {
      cleanup();
    }
  };

  const onLines = (lines) => {
    if (!Array.isArray(lines) || lines.length === 0) return;
    try {
      res.write(`data: ${JSON.stringify({ type: 'lines', lines })}\n\n`);
    } catch {
      cleanup();
    }
  };

  const onClear = () => {
    try {
      res.write(`data: ${JSON.stringify({ type: 'clear' })}\n\n`);
    } catch {
      cleanup();
    }
  };

  // Keepalive ping every 25s
  const keepalive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      cleanup();
    }
  }, 25000);

  const cleanup = () => {
    clearInterval(keepalive);
    emitter.off('line', onLine);
    emitter.off('lines', onLines);
    emitter.off('clear', onClear);
  };

  emitter.on('line', onLine);
  emitter.on('lines', onLines);
  emitter.on('clear', onClear);

  // Cleanup on client disconnect
  req.on('close', cleanup);
});

// Clear console logs
app.delete('/api/translator/console-logs', (req, res) => {
  clearConsoleLogs();
  res.json({ success: true });
});

// Get buffered console logs
app.get('/api/translator/console-logs', (req, res) => {
  res.json({ success: true, logs: getConsoleLogs() });
});

// === LLM API Endpoints ===

// Wrapper to convert Express request to Web API Request format
const wrapExpressRequest = async (req, res, handler) => {
  // Client-abort propagation: when the downstream client disconnects, abort
  // the upstream stream so we stop draining tokens instead of continuing to
  // generate into a closed socket.
  const abortController = new AbortController();
  res.on('close', () => {
    // 'close' also fires after a normal finish; only abort on real disconnects.
    if (!res.writableEnded) abortController.abort();
  });

  // Latency instrumentation: Cloudflare's 100s clock starts at edge receipt, so
  // measure from the earliest timestamp we have (req._t0 set by the arrival
  // middleware, before body parsing) rather than from here.
  const startedAt = req._t0 ?? Date.now();
  let firstWriteMs = null;
  let streamedChunks = 0;
  const reqLog = (evt, extra = {}) => {
    try {
      console.log(`[req] ${JSON.stringify({ evt, path: req.originalUrl, ms: Date.now() - startedAt, ...extra })}`);
    } catch { /* logging must never break the request */ }
  };

  try {
    // Create a Web API Request-like object from Express request
    const webRequest = {
      url: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
      headers: {
        get: (name) => req.get(name),
        entries: () => Object.entries(req.headers),
      },
      json: async () => req.body, // Express already parsed the body
      signal: abortController.signal,
    };

    const response = await handler(webRequest);
    
    // Handle response object
    if (response && typeof response.clone === 'function') {
      // It's a Response object (streaming or otherwise)
      const contentType = response.headers?.get?.('content-type') || 'application/json';
      const status = response.status || 200;
      const earlyFlushed = res._earlyFlushed === true;

      // Headers may already be on the wire from the early-flush shim; re-setting
      // them would throw ERR_HTTP_HEADERS_SENT.
      if (!earlyFlushed) res.status(status).setHeader('Content-Type', contentType);
      
      // Check if it's a streaming response
      if (contentType.includes('text/event-stream')) {
        reqLog('headers_sent', { status, streaming: true });
        // Stream the response body
        const reader = response.body?.getReader();
        if (reader) {
          const onAbort = () => {
            try { reader.cancel(); } catch { /* already closed */ }
          };
          if (abortController.signal.aborted) {
            onAbort();
          } else {
            abortController.signal.addEventListener('abort', onAbort, { once: true });
          }
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (firstWriteMs === null) {
                firstWriteMs = Date.now() - startedAt;
                let inChars = 0;
                try { inChars = JSON.stringify(req.body ?? '').length; } catch { /* body not serialisable */ }
                reqLog('first_byte', { ttfb_ms: firstWriteMs, in_chars: inChars });
              }
              streamedChunks++;
              res.write(value);
            }
          } catch (streamError) {
            if (!abortController.signal.aborted) {
              // Upstream stream terminated with an error. Append a final SSE
              // error event before closing so the agent sees a structured
              // failure instead of a silent EOF.
              try {
                const payload = JSON.stringify({
                  error: {
                    message: `upstream stream error: ${String((streamError as Error)?.message || streamError)}`,
                    type: 'upstream_error',
                    code: 'stream_interrupted',
                  },
                });
                res.write(`data: ${payload}\n\n`);
              } catch {
                // Headers/stream already closed — best-effort only.
              }
            }
          } finally {
            abortController.signal.removeEventListener('abort', onAbort);
            reqLog('stream_end', {
              chunks: streamedChunks,
              first_byte_ms: firstWriteMs,
              aborted: abortController.signal.aborted,
            });
            try { res.end(); } catch { /* socket already closed */ }
          }
        } else {
          reqLog('stream_end', { chunks: 0, aborted: abortController.signal.aborted });
          res.end();
        }
      } else {
        // Non-streaming response - return as JSON or text
        const text = await response.text();
        reqLog('json_response', { status });
        if (earlyFlushed) {
          // Headers already committed as SSE by the early-flush shim, so the
          // payload has to travel as an event, not as an HTTP body.
          try { res.write(`data: ${text}\n\n`); res.end(); } catch { /* socket gone */ }
        } else {
          try {
            res.json(JSON.parse(text));
          } catch {
            res.send(text);
          }
        }
      }
    } else {
      // Fallback: return as-is
      if (res._earlyFlushed) {
        try { res.write(`data: ${JSON.stringify(response)}\n\n`); res.end(); } catch { /* socket gone */ }
      } else {
        res.json(response);
      }
    }
  } catch (error) {
    const errInfo = classifyError(error);
    reqLog('error', { code: errInfo.code });
    console.error('[Server Error]', error);
    if (abortController.signal.aborted || res.writableEnded) return; // client gone
    const { status, type, code, message } = errInfo;
    if (res._earlyFlushed) {
      // Status is already 200 on the wire — surface the failure as an SSE event
      // so streaming clients still see a structured error.
      try {
        res.write(`data: ${JSON.stringify({ error: { message, type, code, param: null } })}\n\n`);
        res.end();
      } catch { /* socket gone */ }
      return;
    }
    try {
      res.status(status).json({
        error: { message, type, code, param: null },
      });
    } catch {
      // Socket already closed — nothing to send.
    }
  }
};

/**
 * Convert an arbitrary thrown error into an OpenAI-style error envelope.
 * Preserves provider status codes (404 model, 401 auth, 5xx upstream) so
 * agents can decide whether to retry, switch models, or surface the error.
 */
function classifyError(error: unknown) {
  const err = (error ?? {}) as Record<string, unknown>;
  const message = String(err.message || error || 'Internal server error');
  const status = typeof err.status === 'number'
    ? (err.status as number)
    : typeof err.statusCode === 'number'
      ? (err.statusCode as number)
      : 500;
  const safeStatus = status >= 400 && status < 600 ? status : 500;
  const lower = message.toLowerCase();
  let type = safeStatus >= 500 ? 'server_error' : 'invalid_request_error';
  let code = safeStatus >= 500 ? 'provider_unavailable' : 'request_error';
  if (lower.includes('unauthorized') || lower.includes('forbidden') ||
      lower.includes('no credentials') || lower.includes('no active credentials')) {
    type = 'authentication_error';
    code = 'auth_required';
  } else if (lower.includes('not found') || safeStatus === 404) {
    type = 'invalid_request_error';
    code = 'model_not_found';
  } else if (typeof err.code === 'string' &&
             ['ttft_timeout', 'stream_timeout', 'stream_interrupted'].includes(err.code as string)) {
    // Preserve structured codes raised by the supervisor so agents can
    // distinguish timeouts/stalls from generic provider failures.
    code = err.code as string;
    type = code.includes('timeout') ? 'timeout' : 'invalid_request_error';
  }
  return { status: safeStatus, type, code, message };
}

// OpenAI-compatible chat completions
import { supervisedHandleChat } from './src/supervisedExecutor.js';
app.post('/v1/chat/completions', (req, res) => wrapExpressRequest(req, res, supervisedHandleChat));

// Also handle /v1/chat/completions with GET for CORS preflight
app.options('/v1/chat/completions', (req, res) => {
  res.sendStatus(200);
});

// OpenAI-compatible responses (Codex CLI 0.151+ uses wire_api="responses").
// Core 9router detects the Responses format via the URL path, so the same
// handleChat handler dispatches to the correct translator.
app.post('/v1/responses', (req, res) => wrapExpressRequest(req, res, supervisedHandleChat));
app.options('/v1/responses', (req, res) => res.sendStatus(200));

// Base URL of core 9router on the compose network (service name `9router`,
// port 20128). Override with NINEROUTER_CORE_URL when running outside compose.
const NINEROUTER_CORE_URL =
  (process.env.NINEROUTER_CORE_URL || 'http://9router:20128').replace(/\/+$/, '');
const MODELS_PROXY_TIMEOUT_MS = 5000;

// OpenAI-compatible models list — proxied to core 9router.
//
// INVARIANT: core 9router is the single source of truth for model lists
// (combos + provider models, per-key restrictions, capability/kind filters).
// Do NOT reintroduce a static list here: a hardcoded stub is what made clients
// see one bogus `gpt-4o` while core served 85 models.
//
// ponytail: deliberate ceiling — one extra HTTP hop, no cache, no retries.
// Add a short-TTL cache only if core restarts prove disruptive to clients.
app.get('/v1/models', async (req, res) => {
  // Forward the raw querystring (repeated ?capability=a&capability=b must
  // survive: re-serializing a parsed object would collapse them) and the
  // caller's key verbatim in any of core's supported forms (`Authorization:
  // Bearer`, `x-api-key`, `x-goog-api-key`, `?key=`) so core enforces auth +
  // per-key model filtering.
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const headers: Record<string, string> = {};
  for (const name of ['authorization', 'x-api-key', 'x-goog-api-key']) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  try {
    const upstream = await fetch(`${NINEROUTER_CORE_URL}/v1/models${qs}`, {
      headers,
      signal: AbortSignal.timeout(MODELS_PROXY_TIMEOUT_MS),
    });
    const contentType = upstream.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error(`upstream returned non-JSON (${upstream.status} ${contentType})`);
    }
    // Mirror status + JSON body verbatim so 400/401 envelopes reach the caller.
    res.status(upstream.status).type(contentType).send(await upstream.text());
  } catch (error) {
    console.error('[Models Proxy]', (error as Error).message);
    if (res.headersSent || res.writableEnded) return;
    res.status(503).json({
      error: { message: 'Model list unavailable', type: 'service_unavailable' },
    });
  }
});

// === MCP Gateway ===

app.post('/api/mcp-gateway', postMcpGateway);
app.get('/api/mcp-gateway', getMcpGateway);

// === Headroom Proxy Lifecycle ===

// Start the headroom compression proxy if enabled in settings.
const startHeadroomIfEnabled = async () => {
  try {
    const settings = await getSettings();
    if (!settings.headroomEnabled) {
      console.log('[Headroom] Disabled in settings, skipping auto-start');
      return;
    }
    const url = (settings as any).headroomUrl || DEFAULT_HEADROOM_URL;
    if (!isLoopbackHeadroomUrl(url)) {
      console.log('[Headroom] External proxy configured, skipping auto-start');
      return;
    }
    // Guard: if a proxy is already reachable at the configured URL, do NOT
    // spawn another one. Spawning into an occupied port makes the headroom
    // CLI exit early; the core's startup watcher then double-closes the log
    // fd and crashes the whole API process (EBADF), observed in production.
    // probeProxyRunning comes from 9router detect.js (re-exported via
    // src/exports.js per repo convention) — same /health probe, no duplicate.
    if (await probeProxyRunning(url)) {
      console.log(`[Headroom] Proxy already reachable at ${url}, skipping auto-start`);
      return;
    }
    const port = (() => {
      try {
        const p = parseInt(new URL(url).port, 10);
        return p > 0 && p < 65536 ? p : 8787;
      } catch { return 8787; }
    })();
    // NOTE: startHeadroomProxy no longer accepts codeAware/kompress — 9router
    // dropped the --code-aware/--disable-kompress proxy flags (see 9router
    // fix/headroom-cli-flags). Compress extras are configured inside the
    // headroom proxy itself going forward.
    const result = await startHeadroomProxy({ port });
    if (result.alreadyRunning) {
      console.log(`[Headroom] Proxy already running (pid=${result.pid})`);
    } else {
      console.log(`[Headroom] Proxy started (pid=${result.pid})`);
    }
  } catch (error) {
    const code = (error as any).code;
    if (code === 'NOT_INSTALLED') {
      console.warn('[Headroom] headroom-ai not installed, skipping auto-start');
    } else {
      console.error('[Headroom] Failed to start proxy:', (error as Error).message);
    }
  }
};

// Stop the headroom proxy on shutdown, then exit.
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[9Router API] Received ${signal}, shutting down`);
  try {
    const result = stopHeadroomProxy();
    if (result.stopped) {
      console.log(`[Headroom] Proxy stopped (pid=${result.pid})`);
    } else {
      console.log(`[Headroom] Proxy not running (${result.reason})`);
    }
  } catch (error) {
    console.error('[Headroom] Failed to stop proxy:', (error as Error).message);
  }
  shutdownStdioChildren();
  stopCompressWorker();
  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// === Start Server ===

// Export the Express app so tests can import it without binding a port.
export { app };

// Only auto-listen when run directly (not when imported by a test runner).
// Vitest sets NODE_ENV=test; guard against binding a real port during tests.
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[9Router API] Running on port ${PORT} (api-only mode)`);
    void startHeadroomIfEnabled();
  });
}
