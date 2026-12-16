import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { startWatchdogProcess } from '../src/index.js';
import { claimWatchdogRecord } from '../src/lifecycle/watchdog-record.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'watchdog-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  await mkdir(stateDirectory, { recursive: true });
  return { stateDirectory, path: join(stateDirectory, 'watchdog.pid.json') };
}

function record(pid: number) {
  return JSON.stringify({ pid, entry: 'watchdog', port: '48920' });
}

test('a remote restart atomically replaces a dead PID even after an interrupted recovery', async (t) => {
  const { stateDirectory, path } = await fixture(t);
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  await writeFile(path, record(child.pid));
  await writeFile(path + '.claim', record(child.pid));
  const sessions = {
    list: () => [], pause: () => false, resume: () => false,
    inject: () => ({ ok: false as const, error: 'no sessions' }),
  };
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => startWatchdogProcess({
    stateDirectory, port: 0, remote: { host: '127.0.0.1', port: 0 },
  }, sessions)));
  const winners = results.filter((result) => result.status === 'fulfilled');
  try {
    assert.equal(winners.length, 1, results.map((result) => result.status === 'rejected' ? String(result.reason) : 'ok').join(', '));
    for (const result of results) {
      if (result.status === 'rejected') assert.equal(result.reason.code, 'EEXIST');
    }
    const winner = winners[0]!.value;
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(saved.pid, process.pid);
    assert.equal(saved.port, new URL(winner.server.url()).port);
    assert.equal(saved.remotePort, new URL(winner.remoteGateway!.url()).port);
    assert.equal((await fetch(winner.server.url() + '/api/health')).status, 200);
  } finally {
    await Promise.all(winners.map(({ value }) => value.stop()));
  }
  assert.deepEqual((await readdir(stateDirectory)).filter((name) => name.startsWith('watchdog.pid')), []);
});

test('live, ambiguous and foreign records block startup without being changed', async (t) => {
  const { stateDirectory, path } = await fixture(t);
  for (const existing of [
    record(process.pid), record(0), record(-1), record(0x100000001), '{', '{}',
    JSON.stringify({ pid: 2147483647, entry: 'unrelated' }),
  ]) {
    await writeFile(path, existing);
    await assert.rejects(claimWatchdogRecord(path, record(process.pid)), { code: 'EEXIST' });
    assert.equal(await readFile(path, 'utf8'), existing);
  }
  assert.deepEqual(await readdir(stateDirectory), ['watchdog.pid.json']);
});

test('competing startup cannot change config or remote settings before claiming ownership', async (t) => {
  const { stateDirectory, path } = await fixture(t);
  await writeFile(path, record(process.pid));
  await assert.rejects(startWatchdogProcess({
    stateDirectory, port: 0, remote: { host: '127.0.0.1', port: 0 },
  }), { code: 'EEXIST' });
  assert.deepEqual(await readdir(stateDirectory), ['watchdog.pid.json']);
  assert.equal(await readFile(path, 'utf8'), record(process.pid));
});

test('the PID record and /api/health share a random per-start token', async (t) => {
  const { stateDirectory, path } = await fixture(t);
  const sessions = {
    list: () => [], pause: () => false, resume: () => false,
    inject: () => ({ ok: false as const, error: 'no sessions' }),
  };
  const first = await startWatchdogProcess({ stateDirectory, port: 0 }, sessions);
  let firstToken: unknown;
  try {
    const saved = JSON.parse(await readFile(path, 'utf8')) as { token?: unknown };
    firstToken = saved.token;
    assert.equal(typeof firstToken, 'string');
    assert.match(firstToken as string, /^[0-9a-f]{64}$/u);
    const health = await fetch(first.server.url() + '/api/health').then((response) => response.json()) as { token?: unknown };
    assert.equal(health.token, firstToken);
  } finally {
    await first.stop();
  }
  const second = await startWatchdogProcess({ stateDirectory, port: 0 }, sessions);
  try {
    const saved = JSON.parse(await readFile(path, 'utf8')) as { token?: unknown };
    assert.equal(typeof saved.token, 'string');
    assert.notEqual(saved.token, firstToken, 'each start must get a fresh token');
    const health = await fetch(second.server.url() + '/api/health').then((response) => response.json()) as { token?: unknown };
    assert.equal(health.token, saved.token);
  } finally {
    await second.stop();
  }
});

test('shutdown preserves a replacement record', async (t) => {
  const { path } = await fixture(t);
  const release = await claimWatchdogRecord(path, record(process.pid));
  await writeFile(path, 'replacement');
  await release();
  assert.equal(await readFile(path, 'utf8'), 'replacement');
});
