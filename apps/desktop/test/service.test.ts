import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isLegacyWatchdogHealth,
  isWatchdogHealth,
  isWatchdogProcessAlive,
  readWatchdogRecord,
  resolveStateDirectory,
  waitForHealth,
  waitForLegacyHealth,
  watchdogOrigin,
} from '../src/service.js';

const TEST_TOKEN = 'a'.repeat(64);

function watchdogHealth(origin: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    running: true,
    watchdogRunning: true,
    dryRun: false,
    loopbackOnly: true,
    startedAtMs: 1_700_000_000_000,
    lastPollAtMs: null,
    nowMs: 1_700_000_001_000,
    token: TEST_TOKEN,
    url: origin,
    ...overrides,
  };
}

function healthWithoutToken(origin: string): Record<string, unknown> {
  const { token: _ignored, ...rest } = watchdogHealth(origin);
  return rest;
}

/** Track sockets so a deliberately hanging test server can always be closed. */
async function listenAnonymously(
  handler: RequestListener,
): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    origin: watchdogOrigin(address.port),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('resolves the watchdog state directory from the local app data root', () => {
  assert.equal(
    resolveStateDirectory({ LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' } as NodeJS.ProcessEnv),
    join('C:\\Users\\demo\\AppData\\Local', 'ai-cli-bypass', 'continuation'),
  );
  assert.equal(resolveStateDirectory({ XDG_STATE_HOME: '/tmp/custom-state' }), join('/tmp/custom-state', 'ai-cli-bypass', 'continuation'));
  assert.equal(resolveStateDirectory({}), join(homedir(), '.local', 'state', 'ai-cli-bypass', 'continuation'));
  assert.equal(resolveStateDirectory({ LOCALAPPDATA: ' ', XDG_STATE_HOME: ' /tmp/trimmed-state ' }), join('/tmp/trimmed-state', 'ai-cli-bypass', 'continuation'));
});

test('reads well-formed watchdog records including tokenless legacy records', async () => {
  const state = await mkdtemp(join(tmpdir(), 'desktop-service-'));
  try {
    assert.equal(await readWatchdogRecord(state), null);
    await writeFile(join(state, 'watchdog.pid.json'), '{"pid":42,"port":"48920","entryPath":"X","token":"tok-abc"} ', 'utf8');
    assert.deepEqual(await readWatchdogRecord(state), { pid: 42, port: '48920', entryPath: 'X', token: 'tok-abc' });
    await writeFile(join(state, 'watchdog.pid.json'), '{"pid":0,"port":"48920","token":"tok-abc"}', 'utf8');
    assert.equal(await readWatchdogRecord(state), null);
    await writeFile(join(state, 'watchdog.pid.json'), 'not json', 'utf8');
    assert.equal(await readWatchdogRecord(state), null);
    // A pre-hardening record has no token field and is returned as a legacy
    // record so callers can require PID liveness plus the pre-token health contract.
    await writeFile(join(state, 'watchdog.pid.json'), '{"pid":42,"port":"48920","entryPath":"X"}', 'utf8');
    assert.deepEqual(await readWatchdogRecord(state), { pid: 42, port: '48920', entryPath: 'X', token: null });
    await writeFile(join(state, 'watchdog.pid.json'), '{"pid":42,"port":"48920","entryPath":"X","token":""}', 'utf8');
    assert.equal(await readWatchdogRecord(state), null);
    await writeFile(join(state, 'watchdog.pid.json'), '{"pid":42,"port":"48920","entryPath":"X","token":"has space"}', 'utf8');
    assert.equal(await readWatchdogRecord(state), null);
    await writeFile(join(state, 'watchdog.pid.json'), '{"pid":42,"port":"48920","entryPath":"X","token":null}', 'utf8');
    assert.equal(await readWatchdogRecord(state), null);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test('distinguishes a live watchdog PID from an exited one', () => {
  assert.equal(isWatchdogProcessAlive(process.pid), true);
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  assert.equal(isWatchdogProcessAlive(exited.pid), false);
  assert.equal(isWatchdogProcessAlive(0), false);
  assert.equal(isWatchdogProcessAlive(-1), false);
});

test('accepts only the pre-token health identity for legacy adoption', async () => {
  const origin = 'http://127.0.0.1:48920';
  assert.equal(isLegacyWatchdogHealth(healthWithoutToken(origin), origin), true);
  assert.equal(isLegacyWatchdogHealth(watchdogHealth(origin), origin), false, 'a token-bearing response is not a legacy match');
  assert.equal(isLegacyWatchdogHealth({ ...healthWithoutToken(origin), url: 'http://127.0.0.1:48921' }, origin), false);
  assert.equal(isLegacyWatchdogHealth({ ...healthWithoutToken(origin), ok: false }, origin), false);
  assert.equal(isLegacyWatchdogHealth({ ok: true }, origin), false);

  let boundOrigin = '';
  let served: Record<string, unknown> = healthWithoutToken('__ORIGIN__');
  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(served).replaceAll('__ORIGIN__', boundOrigin));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  boundOrigin = watchdogOrigin(address.port);
  served = healthWithoutToken('__ORIGIN__');
  try {
    assert.equal(await waitForLegacyHealth(boundOrigin, { timeoutMs: 500, intervalMs: 25 }), true);
    served = watchdogHealth('__ORIGIN__');
    assert.equal(await waitForLegacyHealth(boundOrigin, { timeoutMs: 150, intervalMs: 25 }), false);
    served = healthWithoutToken('__ORIGIN__');
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test('builds a loopback origin and waits for a healthy service', async () => {
  let origin = '';
  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(watchdogHealth(origin)));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  origin = watchdogOrigin(address.port);
  assert.equal(origin, `http://127.0.0.1:${address.port}`);
  try {
    assert.equal(await waitForHealth(origin, { timeoutMs: 2_000, token: TEST_TOKEN }), true);
    assert.equal(await waitForHealth(watchdogOrigin(1), { timeoutMs: 300, intervalMs: 50, token: TEST_TOKEN }), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('rejects 2xx answers that lack the watchdog health identity, token, or JSON content type', async () => {
  const cases: Array<{ status?: number; contentType?: string; body: string }> = [
    { contentType: 'application/json', body: JSON.stringify({ ok: true }) },
    { contentType: 'application/json', body: JSON.stringify(watchdogHealth('http://127.0.0.1:1')) },
    { contentType: 'application/json', body: JSON.stringify(healthWithoutToken('__ORIGIN__')) },
    { contentType: 'application/json', body: JSON.stringify(watchdogHealth('__ORIGIN__', { token: 'b'.repeat(64) })) },
    { contentType: 'text/html', body: JSON.stringify(watchdogHealth('__ORIGIN__')) },
    { body: JSON.stringify(watchdogHealth('__ORIGIN__')) },
    { contentType: 'application/json', body: '<html>ok</html>' },
    { status: 204, body: '' },
  ];
  for (const entry of cases) {
    let origin = '';
    const server = createServer((request, response) => {
      if (request.url === '/api/health') {
        response.writeHead(entry.status ?? 200, entry.contentType === undefined ? {} : { 'content-type': entry.contentType });
        response.end(entry.body.replaceAll('__ORIGIN__', origin));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    origin = watchdogOrigin(address.port);
    try {
      assert.equal(await waitForHealth(origin, { timeoutMs: 150, intervalMs: 25, token: TEST_TOKEN }), false, JSON.stringify(entry));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test('validates every health identity field including the per-start token', () => {
  const origin = 'http://127.0.0.1:48920';
  assert.equal(isWatchdogHealth(watchdogHealth(origin), origin, TEST_TOKEN), true);
  assert.equal(isWatchdogHealth(watchdogHealth(origin, { running: false, watchdogRunning: false }), origin, TEST_TOKEN), true);
  const invalid: unknown[] = [
    null,
    [],
    'ok',
    watchdogHealth(origin, { ok: false }),
    watchdogHealth(origin, { loopbackOnly: false }),
    watchdogHealth(origin, { running: false }),
    watchdogHealth(origin, { watchdogRunning: 'yes' }),
    watchdogHealth(origin, { dryRun: 'no' }),
    watchdogHealth(origin, { startedAtMs: 0 }),
    watchdogHealth(origin, { nowMs: Number.NaN }),
    watchdogHealth(origin, { lastPollAtMs: 'soon' }),
    watchdogHealth(origin, { url: 'http://127.0.0.1:48921' }),
    watchdogHealth(origin, { token: 'b'.repeat(64) }),
    watchdogHealth(origin, { token: 123 }),
    watchdogHealth(origin, { token: undefined }),
    healthWithoutToken(origin),
  ];
  for (const candidate of invalid) {
    assert.equal(isWatchdogHealth(candidate, origin, TEST_TOKEN), false, JSON.stringify(candidate));
  }
  // The expected token itself must be present and match exactly.
  assert.equal(isWatchdogHealth(watchdogHealth(origin), origin, ''), false);
  assert.equal(isWatchdogHealth(watchdogHealth(origin), origin, 'b'.repeat(64)), false);
});

test('a hanging health listener is aborted at the deadline instead of blocking startup', { timeout: 10_000 }, async () => {
  const { origin, close } = await listenAnonymously((request, response) => {
    if (request.url === '/api/health') return; // accept the request and never respond
    response.writeHead(404);
    response.end();
  });
  try {
    const started = Date.now();
    assert.equal(await waitForHealth(origin, { timeoutMs: 400, intervalMs: 25, token: TEST_TOKEN }), false);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `a hanging listener must not outlive the probe deadline (took ${elapsed}ms)`);
  } finally {
    await close();
  }
});

test('a health response whose body stalls is cut off at the deadline', { timeout: 10_000 }, async () => {
  const { origin, close } = await listenAnonymously((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.write('{"ok":true');
      return; // headers arrive, body never finishes
    }
    response.writeHead(404);
    response.end();
  });
  try {
    const started = Date.now();
    assert.equal(await waitForHealth(origin, { timeoutMs: 400, intervalMs: 25, token: TEST_TOKEN }), false);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `a stalled body must not outlive the probe deadline (took ${elapsed}ms)`);
  } finally {
    await close();
  }
});

test('an oversized health body is refused without buffering it', async () => {
  let origin = '';
  const { origin: bound, close } = await listenAnonymously((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ ...watchdogHealth(origin), padding: 'x'.repeat(128 * 1024) }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  origin = bound;
  try {
    assert.equal(await waitForHealth(bound, { timeoutMs: 250, intervalMs: 25, token: TEST_TOKEN }), false);
  } finally {
    await close();
  }
});

test('probes pass an abort signal and stop once the probe budget consumes the deadline', async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const fetchImpl = ((_input: unknown, init?: RequestInit) => {
    signals.push(init?.signal);
    return new Promise<Response>((_resolve, reject) => {
      const fail = () => {
        const error = new Error('probe aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (init?.signal?.aborted === true) {
        fail();
        return;
      }
      init?.signal?.addEventListener('abort', fail, { once: true });
    });
  }) as unknown as typeof fetch;
  const started = Date.now();
  // AbortSignal.timeout uses an unref'd timer, so keep the loop alive like a real app would.
  const keepAlive = setTimeout(() => undefined, 1_000);
  try {
    assert.equal(
      await waitForHealth('http://127.0.0.1:48920', { timeoutMs: 80, intervalMs: 20, token: TEST_TOKEN, fetchImpl }),
      false,
    );
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(Date.now() - started < 1_000, 'the deadline is enforced even when the fetch never resolves');
  assert.equal(signals.length, 1, 'the first probe consumed the entire deadline');
  assert.equal(signals[0]?.aborted, true, 'the hanging request was aborted');
});
