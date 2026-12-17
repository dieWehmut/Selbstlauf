import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  assertBundledDistribution,
  resolveBundledDistribution,
  startBundledService,
  createDesktopPtyBackend,
  type WatchdogServiceModule,
} from '../src/service-host.js';
import { waitForHealth, waitForLegacyHealth, watchdogOrigin } from '../src/service.js';

const TEST_TOKEN = 'a'.repeat(64);
const OTHER_TOKEN = 'b'.repeat(64);

function legacyHealth(origin: string): Record<string, unknown> {
  return {
    ok: true,
    running: true,
    watchdogRunning: true,
    dryRun: false,
    loopbackOnly: true,
    startedAtMs: 1_700_000_000_000,
    lastPollAtMs: null,
    nowMs: 1_700_001_000,
    url: origin,
  };
}

test('resolves the repository layout when the app is not packaged', () => {
  const appRoot = resolve('apps', 'desktop');
  const distribution = resolveBundledDistribution({ appRoot });
  assert.equal(distribution.serviceEntry, resolve('apps', 'cli', 'dist', 'src', 'index.js'));
  assert.equal(distribution.staticDirectory, resolve('apps', 'web', 'dist'));
});

test('resolves packaged resources ahead of the repository layout', () => {
  const distribution = resolveBundledDistribution({
    appRoot: resolve('apps', 'desktop'),
    resourcesPath: 'C:\\Program Files\\Selbstlauf\\resources',
  });
  assert.equal(
    distribution.serviceEntry,
    resolve('C:\\Program Files\\Selbstlauf\\resources', 'service-dist', 'src', 'index.js'),
  );
  assert.equal(
    distribution.staticDirectory,
    resolve('C:\\Program Files\\Selbstlauf\\resources', 'web-dist'),
  );
});

test('ignores a blank resources path so unpackaged launches keep working', () => {
  const distribution = resolveBundledDistribution({ appRoot: resolve('apps', 'desktop'), resourcesPath: '   ' });
  assert.equal(distribution.serviceEntry, resolve('apps', 'cli', 'dist', 'src', 'index.js'));
});

test('names the missing artifact when the bundled distribution is absent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-distribution-'));
  try {
    assert.throws(
      () => assertBundledDistribution({ serviceEntry: join(root, 'missing.js'), staticDirectory: root }),
      /bundled watchdog service not found/u,
    );
    await writeFile(join(root, 'present.js'), '', 'utf8');
    assert.throws(
      () => assertBundledDistribution({ serviceEntry: join(root, 'present.js'), staticDirectory: join(root, 'nope') }),
      /bundled web UI not found/u,
    );
    assert.doesNotThrow(() => assertBundledDistribution({ serviceEntry: join(root, 'present.js'), staticDirectory: root }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('starts the bundled service with the bundled static directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-host-'));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  const serviceEntry = join(root, 'service-dist', 'src', 'index.js');
  const staticDirectory = join(root, 'web-dist');
  await mkdir(join(root, 'service-dist', 'src'), { recursive: true });
  await mkdir(staticDirectory, { recursive: true });
  await writeFile(serviceEntry, '', 'utf8');

  const calls: Array<Record<string, unknown>> = [];
  const loadServiceModule = async (): Promise<WatchdogServiceModule> => ({
    startWatchdogProcess: async (serviceOptions) => {
      calls.push(serviceOptions as Record<string, unknown>);
      return { server: { url: () => 'http://127.0.0.1:48920' }, stop: async () => undefined };
    },
  });

  try {
    const host = await startBundledService({
      appRoot: root,
      environment: { LOCALAPPDATA: root } as NodeJS.ProcessEnv,
      resourcesPath: root,
      loadServiceModule,
      probeHealth: async () => false,
    });
    assert.equal(host.origin, 'http://127.0.0.1:48920');
    assert.equal(host.pid, process.pid);
    assert.equal(host.reused, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.host, '127.0.0.1');
    assert.equal(calls[0]?.staticDirectory, staticDirectory);
    assert.equal(typeof (calls[0]?.ptyBackend as { spawn?: unknown }).spawn, 'function');
    assert.ok(stateDirectory.endsWith(join('ai-cli-bypass', 'continuation')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the desktop-native backend starts a real PTY and delivers Unicode input/output', async (t) => {
  const backend = createDesktopPtyBackend(resolve('.'));
  const pty = backend.spawn(process.execPath, ['-e', 'process.stdout.write(`TTY=${process.stdin.isTTY}\\n`); require("node:readline").createInterface({input:process.stdin}).on("line",line=>process.stdout.write(`REPLY=${line}\\n`))'], { cwd: process.cwd(), name: 'xterm-256color', cols: 80, rows: 24, env: process.env });
  t.after(() => pty.kill());
  let output = '';
  const done = new Promise<void>((resolveDone, reject) => {
    const timer = setTimeout(() => reject(new Error('desktop PTY produced no reply')), 5000);
    pty.onData((data) => {
      output += data;
      if (output.includes('REPLY=桌面中文输入')) { clearTimeout(timer); resolveDone(); }
    });
  });
  pty.write('桌面中文输入\r');
  await done;
  assert.ok(output.includes('TTY=true'));
});

test('adopts a healthy recorded service instead of starting another', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-adopt-'));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  const serviceEntry = join(root, 'service-dist', 'src', 'index.js');
  const staticDirectory = join(root, 'web-dist');
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(join(root, 'service-dist', 'src'), { recursive: true });
  await mkdir(staticDirectory, { recursive: true });
  await writeFile(serviceEntry, '', 'utf8');
  await writeFile(
    join(stateDirectory, 'watchdog.pid.json'),
    JSON.stringify({ pid: 987654, port: '48931', entryPath: 'X', token: TEST_TOKEN }),
    'utf8',
  );

  let started = 0;
  const probedTokens: string[] = [];
  try {
    const host = await startBundledService({
      appRoot: root,
      environment: { LOCALAPPDATA: root } as NodeJS.ProcessEnv,
      resourcesPath: root,
      probeHealth: async (_origin, token) => {
        probedTokens.push(token);
        return true;
      },
      loadServiceModule: async () => ({
        startWatchdogProcess: async () => {
          started += 1;
          return { server: { url: () => 'http://127.0.0.1:1' }, stop: async () => undefined };
        },
      }),
    });
    assert.equal(host.reused, true);
    assert.equal(host.pid, 987654);
    assert.equal(host.origin, 'http://127.0.0.1:48931');
    assert.equal(started, 0);
    assert.deepEqual(probedTokens, [TEST_TOKEN], 'the record token is what the health probe must check');
    await host.stop();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('adopts a recorded service whose health carries the watchdog identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-adopt-identity-'));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(join(root, 'service-dist', 'src'), { recursive: true });
  await mkdir(join(root, 'web-dist'), { recursive: true });
  await writeFile(join(root, 'service-dist', 'src', 'index.js'), '', 'utf8');

  let origin = '';
  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({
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
      }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  origin = watchdogOrigin(address.port);
  await writeFile(
    join(stateDirectory, 'watchdog.pid.json'),
    JSON.stringify({ pid: 987654, port: String(address.port), entryPath: 'X', token: TEST_TOKEN }),
    'utf8',
  );

  let started = 0;
  try {
    const host = await startBundledService({
      appRoot: root,
      environment: { LOCALAPPDATA: root } as NodeJS.ProcessEnv,
      resourcesPath: root,
      probeHealth: (target, token) => waitForHealth(target, { timeoutMs: 500, intervalMs: 25, token }),
      loadServiceModule: async () => ({
        startWatchdogProcess: async () => {
          started += 1;
          return { server: { url: () => 'http://127.0.0.1:1' }, stop: async () => undefined };
        },
      }),
    });
    assert.equal(host.reused, true);
    assert.equal(host.pid, 987654);
    assert.equal(host.origin, origin);
    assert.equal(started, 0);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});

test('starts its own service when the recorded port answers a generic 2xx', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-impostor-'));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(join(root, 'service-dist', 'src'), { recursive: true });
  await mkdir(join(root, 'web-dist'), { recursive: true });
  await writeFile(join(root, 'service-dist', 'src', 'index.js'), '', 'utf8');

  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      // Another local server answering 2xx must not be mistaken for the watchdog.
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  await writeFile(
    join(stateDirectory, 'watchdog.pid.json'),
    JSON.stringify({ pid: 555, port: String(address.port), entryPath: 'X', token: TEST_TOKEN }),
    'utf8',
  );

  let started = 0;
  try {
    const host = await startBundledService({
      appRoot: root,
      environment: { LOCALAPPDATA: root } as NodeJS.ProcessEnv,
      resourcesPath: root,
      probeHealth: (target, token) => waitForHealth(target, { timeoutMs: 200, intervalMs: 25, token }),
      loadServiceModule: async () => ({
        startWatchdogProcess: async () => {
          started += 1;
          return { server: { url: () => 'http://127.0.0.1:49007' }, stop: async () => undefined };
        },
      }),
    });
    assert.equal(host.reused, false);
    assert.equal(host.origin, 'http://127.0.0.1:49007');
    assert.equal(host.pid, process.pid);
    assert.equal(started, 1);
    await host.stop();
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});

test('starts its own service when a recorded listener answers with a mismatched health token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-token-mismatch-'));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(join(root, 'service-dist', 'src'), { recursive: true });
  await mkdir(join(root, 'web-dist'), { recursive: true });
  await writeFile(join(root, 'service-dist', 'src', 'index.js'), '', 'utf8');

  let origin = '';
  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({
        ok: true,
        running: true,
        watchdogRunning: true,
        dryRun: false,
        loopbackOnly: true,
        startedAtMs: 1_700_000_000_000,
        lastPollAtMs: null,
        nowMs: 1_700_000_001_000,
        token: OTHER_TOKEN,
        url: origin,
      }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  origin = watchdogOrigin(address.port);
  await writeFile(
    join(stateDirectory, 'watchdog.pid.json'),
    JSON.stringify({ pid: 777, port: String(address.port), entryPath: 'X', token: TEST_TOKEN }),
    'utf8',
  );

  let started = 0;
  try {
    const host = await startBundledService({
      appRoot: root,
      environment: { LOCALAPPDATA: root } as NodeJS.ProcessEnv,
      resourcesPath: root,
      probeHealth: (target, token) => waitForHealth(target, { timeoutMs: 300, intervalMs: 25, token }),
      loadServiceModule: async () => ({
        startWatchdogProcess: async () => {
          started += 1;
          return { server: { url: () => 'http://127.0.0.1:49008' }, stop: async () => undefined };
        },
      }),
    });
    assert.equal(host.reused, false, 'a response replaying health JSON with another token is not adopted');
    assert.equal(host.origin, 'http://127.0.0.1:49008');
    assert.equal(host.pid, process.pid);
    assert.equal(started, 1);
    await host.stop();
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});

test('adopts a healthy legacy tokenless watchdog while upgrading over a pre-token record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-legacy-adopt-'));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(join(root, 'service-dist', 'src'), { recursive: true });
  await mkdir(join(root, 'web-dist'), { recursive: true });
  await writeFile(join(root, 'service-dist', 'src', 'index.js'), '', 'utf8');

  let origin = '';
  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(legacyHealth(origin)));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  origin = watchdogOrigin(address.port);
  await writeFile(
    join(stateDirectory, 'watchdog.pid.json'),
    JSON.stringify({ pid: process.pid, port: String(address.port), entryPath: 'X', entry: 'watchdog' }),
    'utf8',
  );

  let started = 0;
  try {
    const host = await startBundledService({
      appRoot: root,
      environment: { LOCALAPPDATA: root } as NodeJS.ProcessEnv,
      resourcesPath: root,
      loadServiceModule: async () => ({
        startWatchdogProcess: async () => {
          started += 1;
          return { server: { url: () => 'http://127.0.0.1:1' }, stop: async () => undefined };
        },
      }),
    });
    assert.equal(host.reused, true);
    assert.equal(host.pid, process.pid);
    assert.equal(host.origin, origin);
    assert.equal(started, 0, 'a live legacy watchdog must be adopted instead of colliding with its PID record');
    await host.stop();
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});

test('does not adopt a tokenless legacy record whose PID is gone or whose health is token-bearing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-legacy-reject-'));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(join(root, 'service-dist', 'src'), { recursive: true });
  await mkdir(join(root, 'web-dist'), { recursive: true });
  await writeFile(join(root, 'service-dist', 'src', 'index.js'), '', 'utf8');
  const recordPath = join(stateDirectory, 'watchdog.pid.json');

  let origin = '';
  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ ...legacyHealth(origin), token: TEST_TOKEN }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  origin = watchdogOrigin(address.port);

  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  let started = 0;
  const serviceOptions = {
    appRoot: root,
    environment: { LOCALAPPDATA: root } as NodeJS.ProcessEnv,
    resourcesPath: root,
    probeLegacyHealth: (target: string) => waitForLegacyHealth(target, { timeoutMs: 200, intervalMs: 25 }),
    loadServiceModule: async (): Promise<WatchdogServiceModule> => ({
      startWatchdogProcess: async () => {
        started += 1;
        return { server: { url: () => 'http://127.0.0.1:49123' }, stop: async () => undefined };
      },
    }),
  };
  try {
    // Live listener and pre-token payload, but the recorded watchdog PID exited.
    await writeFile(recordPath, JSON.stringify({ pid: exited.pid, port: String(address.port), entryPath: 'X' }), 'utf8');
    const deadHost = await startBundledService(serviceOptions);
    assert.equal(deadHost.reused, false);
    assert.equal(started, 1);

    // Live recorded PID, but health carries a token: no tokenless adoption.
    await writeFile(recordPath, JSON.stringify({ pid: process.pid, port: String(address.port), entryPath: 'X' }), 'utf8');
    const tokenHost = await startBundledService(serviceOptions);
    assert.equal(tokenHost.reused, false, 'a token-bearing listener must not be adopted from a tokenless record');
    assert.equal(started, 2);
    await tokenHost.stop();
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});

test('leaves ownership checks to the watchdog after a failed health probe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-stale-'));
  const stateDirectory = join(root, 'ai-cli-bypass', 'continuation');
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(join(root, 'service-dist', 'src'), { recursive: true });
  await mkdir(join(root, 'web-dist'), { recursive: true });
  await writeFile(join(root, 'service-dist', 'src', 'index.js'), '', 'utf8');
  const recordPath = join(stateDirectory, 'watchdog.pid.json');
  await writeFile(
    recordPath,
    JSON.stringify({ pid: 555, port: '48999', entryPath: 'X', token: TEST_TOKEN }),
    'utf8',
  );

  let stopped = 0;
  try {
    const host = await startBundledService({
      appRoot: root,
      environment: { LOCALAPPDATA: root } as NodeJS.ProcessEnv,
      resourcesPath: root,
      probeHealth: async () => false,
      loadServiceModule: async () => ({
        startWatchdogProcess: async () => ({
          server: { url: () => 'http://127.0.0.1:49001' },
          stop: async () => {
            stopped += 1;
          },
        }),
      }),
    });
    assert.equal(host.reused, false);
    assert.equal(host.origin, 'http://127.0.0.1:49001');
    const { existsSync } = await import('node:fs');
    assert.equal(existsSync(recordPath), true, 'a health timeout does not establish process exit');
    await host.stop();
    assert.equal(stopped, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

