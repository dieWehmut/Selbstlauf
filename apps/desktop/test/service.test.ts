import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { isWatchdogHealth, readWatchdogRecord, resolveStateDirectory, waitForHealth, watchdogOrigin } from '../src/service.js';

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
    url: origin,
    ...overrides,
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

test('reads only well-formed watchdog records', async () => {
  const state = await mkdtemp(join(tmpdir(), 'desktop-service-'));
  try {
    assert.equal(await readWatchdogRecord(state), null);
    await writeFile(join(state, 'watchdog.pid.json'), '{"pid":42,"port":"48920","entryPath":"X"} ', 'utf8');
    assert.deepEqual(await readWatchdogRecord(state), { pid: 42, port: '48920', entryPath: 'X' });
    await writeFile(join(state, 'watchdog.pid.json'), '{"pid":0,"port":"48920"}', 'utf8');
    assert.equal(await readWatchdogRecord(state), null);
    await writeFile(join(state, 'watchdog.pid.json'), 'not json', 'utf8');
    assert.equal(await readWatchdogRecord(state), null);
  } finally {
    await rm(state, { recursive: true, force: true });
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
    assert.equal(await waitForHealth(origin, { timeoutMs: 2_000 }), true);
    assert.equal(await waitForHealth(watchdogOrigin(1), { timeoutMs: 300, intervalMs: 50 }), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('rejects 2xx answers that lack the watchdog health identity or JSON content type', async () => {
  const cases: Array<{ status?: number; contentType?: string; body: string }> = [
    { contentType: 'application/json', body: JSON.stringify({ ok: true }) },
    { contentType: 'application/json', body: JSON.stringify(watchdogHealth('http://127.0.0.1:1')) },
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
      assert.equal(await waitForHealth(origin, { timeoutMs: 150, intervalMs: 25 }), false, JSON.stringify(entry));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test('validates every health identity field before trusting a service', () => {
  const origin = 'http://127.0.0.1:48920';
  assert.equal(isWatchdogHealth(watchdogHealth(origin), origin), true);
  assert.equal(isWatchdogHealth(watchdogHealth(origin, { running: false, watchdogRunning: false }), origin), true);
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
  ];
  for (const candidate of invalid) {
    assert.equal(isWatchdogHealth(candidate, origin), false, JSON.stringify(candidate));
  }
});
