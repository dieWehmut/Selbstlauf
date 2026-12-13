import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node-pty';
import { ManagedAgentSessions } from '../../apps/cli/dist/src/agents/managed-sessions.js';
import { WatchdogHttpServer } from '../../apps/cli/dist/src/server/http-server.js';
import { RemoteGateway } from '../../apps/cli/dist/src/server/remote-gateway.js';
import { AuditStore } from '../../apps/cli/dist/src/store/audit-store.js';
import { ConfigStore } from '../../apps/cli/dist/src/store/config-store.js';

const host = '127.0.0.1';
const codePath = '/tmp/orchester-selbstlauf-android.code';

// No discovery, inherited shell profile, user history, real agent or installation service.
function monitoredSession(project) {
  const session = {
    id: 'codex:native-qa', tool: 'codex', rootPid: 101, childPids: [],
    conversationId: 'native-qa', conversationTitle: 'Android 远控验收', goal: null,
    transport: 'codex-app-server', alive: true, enabled: true, paused: false,
    startedAtMs: 1, lastActivityAtMs: 2, sessionCwd: project, platform: 'linux',
  };
  function pause(id, paused) {
    if (id !== session.id) return false;
    session.paused = paused;
    return true;
  }
  return {
    list: () => [session],
    pause: (id) => pause(id, true),
    resume: (id) => pause(id, false),
    inject: () => ({ ok: false }),
    output: (id) => id !== session.id ? null : {
      sessionId: id, state: 'ready', source: 'codex-rollout', entries: [
        { id: 'native-message', role: 'assistant', text: 'Android 远控链路已连接', timestampMs: 2 },
      ], truncated: false,
    },
  };
}

function testTerminals(project) {
  const env = { HOME: project, SHELL: '/bin/bash', PATH: '/usr/bin:/bin', HISTFILE: '/dev/null', LANG: 'C.UTF-8' };
  const roles = ['B', 'A', 'phone'];
  return new ManagedAgentSessions({
    defaultCwd: project, maxSessions: 3, env,
    backend: {
      native: true,
      spawn(command, args, options) {
        const role = roles[0];
        if (command !== env.SHELL || args.length || options.cwd !== project || !role) throw new Error('QA Shell only');
        roles.shift();
        const pty = spawn(command, ['--noprofile', '--norc', '-i'], {
          ...options, env: { ...options.env, QA_ROLE: role, PS1: 'QA-' + role + '> ' },
        });
        // Only the test commands are allowed to reach the real PTY.
        const commands = role === 'phone' ? ['echo SELBSTLAUF_NATIVE_LINK'] : ['./mark', './check'];
        const inputs = new Set(['\r', ...commands, ...commands.map((text) => '\x1b[200~' + text + '\x1b[201~')]);
        return {
          pid: pty.pid,
          write(data) {
            if (!inputs.has(data)) throw new Error('Unexpected QA input');
            pty.write(data);
          },
          resize: (cols, rows) => pty.resize(cols, rows),
          kill: (signal) => pty.kill(signal),
          destroy: () => pty.destroy(),
          onData: (listener) => pty.onData(listener),
          onExit: (listener) => pty.onExit(listener),
        };
      },
    },
  });
}

/** Two computer-created PTYs in the same project. A is deliberately not the first row. */
export async function startAndroidBackend(port = 0) {
  if (process.platform !== 'linux') throw new Error('Run this disposable Bash fixture on Linux or WSL.');
  const root = await mkdtemp('/tmp/selbstlauf-android-');
  const project = join(root, 'project');
  const agents = testTerminals(project);
  const server = new WatchdogHttpServer({
    host, port: 0, agents, sessions: monitoredSession(project),
    configStore: new ConfigStore(join(root, 'config.json')),
    auditStore: new AuditStore(join(root, 'audit.jsonl')),
  });
  let gateway;
  let monitor;
  let reconnect;
  let stopped = false;
  let interrupted = false;
  let failure;
  const stop = async () => {
    stopped = true;
    monitor?.close();
    await reconnect;
    try { await gateway?.stop(); }
    finally {
      try { await server.stop(); }
      finally {
        await agents.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  };
  try {
    await mkdir(project);
    for (const name of ['A', 'B']) await writeFile(join(project, name), '');
    await writeFile(join(project, 'mark'), `#!/bin/bash
set -eu
printf 'hit\\n' >> "$QA_ROLE"
sleep 2
printf 'QA-%s-RUN-%s\\n' "$QA_ROLE" "$(wc -l < "$QA_ROLE")"
`, { mode: 0o700 });
    await writeFile(join(project, 'check'), `#!/bin/bash
set -eu
printf 'QA-%s-A%s-B%s\\n' "$QA_ROLE" "$(wc -l < A)" "$(wc -l < B)"
`, { mode: 0o700 });
    for (const name of ['B', 'A']) await agents.launch({ tool: 'shell', title: 'Native QA ' + name });
    await server.start();
    const createGateway = (listenPort) => new RemoteGateway({
      host, port: listenPort, name: 'Native QA', localBaseUrl: server.url(), statePath: join(root, 'devices.json'),
    });
    gateway = createGateway(port);
    await gateway.start();
    const url = gateway.url();

    // Let Enter return, then close the actual listener while ./mark is still
    // running. The new gateway reloads the paired device, not a new shell.
    monitor = watch(join(project, 'A'), () => {
      if (reconnect || stopped) return;
      monitor.close();
      reconnect = (async () => {
        await delay(350);
        await gateway.stop();
        interrupted = true;
        console.log('QA gateway offline. Both computer terminals remain running.');
        await delay(5000);
        if (stopped) return;
        gateway = createGateway(Number(new URL(url).port));
        await gateway.start();
        console.log('QA gateway reconnected.');
      })().catch((error) => { failure = error; });
    });

    return {
      url, stop,
      hasEvidence: () => interrupted,
      pairingCode: () => gateway.pairingCode(),
      async verify() {
        if (failure) throw failure;
        assert.ok(interrupted, 'Gateway interruption did not run');
        assert.equal(await readFile(join(project, 'A'), 'utf8'), 'hit\n');
        assert.equal(await readFile(join(project, 'B'), 'utf8'), '');
        const [b, a] = agents.list();
        assert.equal(b.title, 'Native QA B');
        assert.equal(a.title, 'Native QA A');
        assert.doesNotMatch(agents.output(b.id).data, /\.\/(?:mark|check)/u);
        assert.match(agents.output(a.id).data, /QA-A-A1-B0/u);
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function selfTest(backend) {
  const base = backend.url + '/remote/v1';
  let token;
  const request = async (route, body, status = 200) => {
    const response = await fetch(base + route, {
      redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, route);
    return response.json();
  };
  await request('/agents', undefined, 401);
  const pair = { code: backend.pairingCode().code, device_name: 'loopback' };
  token = (await request('/pair', pair)).token;
  await request('/pair', pair, 401);
  const fixture = '/sessions/codex%3Anative-qa';
  await request(fixture + '/pause', {});
  assert.ok((await request('/sessions')).sessions[0].paused);
  await request(fixture + '/resume', {});
  assert.equal((await request(fixture + '/output')).entries[0].text, 'Android 远控链路已连接');
  const { sessions: [b, a] } = await request('/agents');
  assert.equal(a.title, 'Native QA A');
  assert.equal(a.cwd, b.cwd);
  const target = '/agents/' + a.id;
  async function waitForOutput(route, after, match) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const page = await request(route + '/output?after=' + after).catch((error) => {
        if (error.cause?.code !== 'ECONNREFUSED') throw error;
      });
      if (page && match.test(page.data)) return page;
      await delay(100);
    }
    throw new Error('Missing PTY output ' + match);
  }
  const before = await waitForOutput(target, 0, /QA-A>/u);
  const input = (data, n, status) => request(target + '/input', { data, requestId: 'a'.repeat(32) + ':' + n }, status);
  await input('./mark', 1);
  await input('./mark', 1);
  await input('\r', 2);
  await delay(1000);
  await assert.rejects(request('/info'), (error) => error.cause?.code === 'ECONNREFUSED');
  const after = await waitForOutput(target, before.offset, /QA-A-RUN-1/u);
  assert.equal(after.session.id, a.id);
  await input('\r', 2);
  await input('./mark', 1, 409);
  await input('./check', 3);
  await input('\r', 4);
  await waitForOutput(target, after.offset, /QA-A-A1-B0/u);
  await backend.verify();
  console.log('PASS loopback pairing, pause/resume, real outage, replay, A=1 and B=0.');
}

async function serve(backend) {
  const handle = await open(codePath, 'wx', 0o600);
  const file = await handle.stat();
  try {
    await handle.writeFile(backend.pairingCode().code);
    await handle.close();
    console.log('Native QA ready at ' + backend.url + ' (one pairing, 10 minutes). Stop with Ctrl+C.');
    await new Promise((done) => {
      process.once('SIGINT', done);
      process.once('SIGTERM', done);
    });
    if (backend.hasEvidence()) {
      await backend.verify();
      console.log('PASS computer PTY evidence A=1 and B=0.');
    }
  } finally {
    await handle.close();
    const current = await lstat(codePath).catch(() => null);
    if (current?.ino === file.ino && current.dev === file.dev) await rm(codePath);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const test = process.argv[2] === '--self-test';
  if (process.argv.length > (test ? 3 : 2)) throw new Error('Usage: node scripts/verify/mobile-android-backend.mjs [--self-test]');
  const backend = await startAndroidBackend(test ? 0 : 18083);
  try {
    if (test) await selfTest(backend);
    else await serve(backend);
  } finally { await backend.stop(); }
}
