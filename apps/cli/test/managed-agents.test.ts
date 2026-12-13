import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ManagedAgentSessions } from '../src/agents/managed-sessions.js';
import { AgentSessionError, type AgentPtyBackend } from '../src/agents/types.js';
import { terminalCommand } from '../src/agents/catalog.js';

export const terminalFixture = fileURLToPath(new URL('./fixtures/agent-terminal.js', import.meta.url));

export async function waitForOutput(service: ManagedAgentSessions, id: string, pattern: RegExp): Promise<string> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const data = service.output(id).data;
    if (pattern.test(data)) return data;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail(`Missing ${pattern}: ${service.output(id).data}`);
}

test('real PTYs keep each process, argv, Unicode input, resize and output replay independent', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent work dir '));
  const service = new ManagedAgentSessions({ defaultCwd: cwd });
  t.after(async () => { await service.stop(); await rm(cwd, { recursive: true, force: true }); });
  const first = await service.launch({ tool: 'claude', command: process.execPath, args: [terminalFixture, 'one two', 'a&b', '中文'], title: 'first' });
  const second = await service.launch({ tool: 'opencode', command: process.execPath, args: [terminalFixture], title: 'second' });
  assert.notEqual(first.pid, second.pid);
  assert.notEqual(first.id, second.id);
  const ready = await waitForOutput(service, first.id, /READY/);
  assert.match(ready, /"tty":true/u);
  assert.match(ready, /"args":\["one two","a&b","中文"\]/u);
  assert.equal(first.cwd, cwd);
  await waitForOutput(service, second.id, /READY/);
  const before = service.output(first.id).offset;
  service.input(first.id, '你好 🌍\rsecond line\r');
  service.input(second.id, 'only second\r');
  await waitForOutput(service, first.id, /REPLY second line/);
  await waitForOutput(service, second.id, /REPLY only second/);
  assert.match(service.output(first.id, before).data, /REPLY 你好 🌍/u);
  assert.doesNotMatch(service.output(first.id).data, /only second/u);
  assert.doesNotMatch(service.output(second.id).data, /你好/u);
  const complete = service.output(first.id);
  assert.equal(service.output(first.id, complete.offset).data, '');
  assert.equal(service.output(first.id, complete.offset + 100).reset, true);
  const resized = service.resize(first.id, 91, 27);
  assert.deepEqual({ cols: resized.cols, rows: resized.rows }, { cols: 91, rows: 27 });
  if (process.platform === 'win32') {
    // ConPTY acknowledges the native resize as CSI 8;rows;cols t. Some Node
    // versions do not surface that event through process.stdout.on('resize').
    await waitForOutput(service, first.id, /\u001b\[8;27;91t/u);
  } else {
    await waitForOutput(service, first.id, /RESIZE 91 27/u);
  }
  assert.throws(() => service.remove(first.id), { status: 409 });
  service.input(first.id, 'quit\r');
  const deadline = Date.now() + 5000;
  while (service.output(first.id).session.status !== 'exited' && Date.now() < deadline) await new Promise((done) => setTimeout(done, 20));
  assert.equal(service.output(first.id).session.exitCode, 7);
  assert.throws(() => service.input(first.id, 'wrong'), { status: 409 });
  service.remove(first.id);
  assert.throws(() => service.output(first.id), { status: 404 });
  assert.equal(service.list().length, 1);
});

test('ordered mobile input is accepted once per writer and PTY even when a receipt is lost', async () => {
  const writes: string[] = [];
  const service = new ManagedAgentSessions({ backend: {
    spawn: () => ({
      pid: 101, resize() {}, kill() {},
      write(data) {
        writes.push(data);
        if (data === 'ambiguous') throw new Error('disconnected');
      },
      onData: () => ({ dispose() {} }),
      onExit: () => ({ dispose() {} }),
    }),
  } });
  const launch = () => service.launch({ tool: 'custom', command: process.execPath });
  const a = await launch();
  const b = await launch();
  const writer = 'a'.repeat(32);
  const write = (data: string, sequence: number) => service.input(a.id, data, `${writer}:${sequence}`);
  write('one', 1);
  write('one', 1);
  assert.throws(() => write('different', 1), { status: 409 });
  write('two', 2);
  assert.throws(() => write('one', 1), { status: 409 });
  assert.throws(() => write('ambiguous', 3), /disconnected/u);
  assert.throws(() => write('ambiguous', 3), { status: 409 });
  for (const invalid of [null, '', 'a:1', `${writer}:0`, `${writer}:9999999999999999`]) {
    assert.throws(() => service.input(a.id, 'bad', invalid), { status: 400 });
  }
  service.input(b.id, 'other PTY', `${writer}:1`);
  service.input(a.id, 'other writer', `${'b'.repeat(32)}:1`);
  service.input(a.id, 'legacy');
  assert.deepEqual(writes, ['one', 'two', 'ambiguous', 'other PTY', 'other writer', 'legacy']);
});

test('limits retained output and preserves a valid reconnect cursor', async (t) => {
  const maxOutputChars = 100;
  const service = new ManagedAgentSessions({ maxOutputChars });
  t.after(() => service.stop());
  const session = await service.launch({ tool: 'custom', command: process.execPath, args: [terminalFixture] });
  // ConPTY may prepend terminal mode sequences before READY is observable.
  // Waiting for the tail marker keeps the capacity boundary independent of that preamble.
  service.input(session.id, `${'x'.repeat(maxOutputChars * 2)}\rmarker\r`);
  await waitForOutput(service, session.id, /REPLY marker/);
  const output = service.output(session.id, 0);
  assert.equal(output.reset, true);
  assert.ok(output.fromOffset > 0);
  assert.equal(output.data.length, maxOutputChars);
  assert.equal(output.fromOffset + output.data.length, output.offset);
  assert.equal(service.output(session.id, output.offset).data, '');
});

test('validates launch, input, dimensions and ownership before affecting any process', async (t) => {
  const service = new ManagedAgentSessions({ maxSessions: 1 });
  t.after(() => service.stop());
  for (const value of [null, [], { tool: 'unknown' }, { tool: 'custom' }, { tool: 'shell', cols: 0 },
    { tool: 'shell', args: 'echo hello' }, { tool: 'shell', args: [null] }, { tool: 'shell', command: 'bad\0command' }]) {
    await assert.rejects(service.launch(value), (error: unknown) => error instanceof AgentSessionError && error.status === 400);
  }
  await assert.rejects(service.launch({ tool: 'custom', command: 'selbstlauf-no-such-tool' }), /找不到命令/u);
  await assert.rejects(service.launch({ tool: 'shell', cwd: join(tmpdir(), 'selbstlauf-no-such-directory') }), /工作目录/u);
  const session = await service.launch({ tool: 'custom', command: process.execPath, args: [terminalFixture] });
  await assert.rejects(service.launch({ tool: 'shell' }), { status: 409 });
  assert.throws(() => service.input(session.id, ''), { status: 400 });
  assert.throws(() => service.input(session.id, 'x'.repeat(16385)), { status: 400 });
  assert.throws(() => service.input('claude:1234', 'bad'), { status: 404 });
  assert.throws(() => service.resize(session.id, 0, 20), { status: 400 });
  assert.throws(() => service.output(session.id, -1), { status: 400 });
  await service.terminate(session.id);
  assert.equal(service.output(session.id).session.status, 'exited');
  await service.stop();
  await assert.rejects(service.launch({ tool: 'shell' }), { status: 503 });
});

test('stop finishes even when a terminal never confirms exit', async () => {
  let exited: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  const backend: AgentPtyBackend = {
    spawn: () => ({
      pid: 4_000_001, write: () => undefined, resize: () => undefined, kill: () => undefined,
      onData: () => ({ dispose: () => undefined }),
      onExit: (listener: typeof exited) => { exited = listener; return { dispose: () => undefined }; },
    }),
  };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', defaultCwd: process.cwd() });
  const session = await service.launch({ tool: 'custom', command: process.execPath });
  const startedAt = Date.now();
  await service.stop();
  assert.ok(Date.now() - startedAt < 10_000, 'stop must not hang on an unconfirmed exit');
  // The session stays recorded as stopping rather than being silently lost.
  assert.equal(service.output(session.id).session.status, 'stopping');
  exited?.({ exitCode: 0 });
});

test('a failed termination signal is reported and can be retried', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-kill-failure-'));
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  const signals: string[] = [];
  let deny = true;
  const pty = {
    pid: 43_211,
    write: () => undefined,
    resize: () => undefined,
    kill: (signal?: string) => {
      signals.push(signal ?? 'default');
      if (deny) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      exitListener?.({ exitCode: 0, signal: 15 });
    },
    onData: () => ({ dispose: () => undefined }),
    onExit: (listener: typeof exitListener) => { exitListener = listener; return { dispose: () => undefined }; },
  };
  const backend: AgentPtyBackend = { native: true, spawn: () => pty };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', defaultCwd: cwd });
  t.after(async () => {
    exitListener?.({ exitCode: 0, signal: 15 });
    await service.stop();
    await rm(cwd, { recursive: true, force: true });
  });
  const session = await service.launch({ tool: 'custom', command: process.execPath });
  const groupSignal = t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  });

  await assert.rejects(service.terminate(session.id), { status: 500, message: '无法结束进程：Process group and direct PTY termination both failed.' });
  assert.equal(service.output(session.id).session.status, 'stopping');
  groupSignal.mock.restore();

  deny = false;
  signals.length = 0;
  const stopped = await service.terminate(session.id);
  assert.deepEqual(signals, ['SIGKILL']);
  assert.equal(stopped.status, 'exited');
});

test('a terminal stuck in stopping can still be abandoned so its window slot is freed', async () => {
  const backend: AgentPtyBackend = {
    native: true,
    spawn: () => ({
      pid: 4_000_020, write: () => undefined, resize: () => undefined, kill: () => undefined,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
    }),
  };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', maxSessions: 1, defaultCwd: process.cwd() });
  const session = await service.launch({ tool: 'custom', command: process.execPath });
  await assert.rejects(service.terminate(session.id), { status: 409 });
  assert.equal(service.output(session.id).session.status, 'stopping');

  // The window still occupies the only slot, so a fresh launch is blocked.
  await assert.rejects(service.launch({ tool: 'custom', command: process.execPath }), { status: 409 });

  // Abandoning a stopping window must be allowed, free the slot and drop the record.
  service.remove(session.id);
  assert.equal(service.list().length, 0);
  assert.throws(() => service.output(session.id), { status: 404 });
  const replacement = await service.launch({ tool: 'custom', command: process.execPath });
  assert.equal(replacement.status, 'running');
  await service.stop();
});

test('concurrent end requests share one signal sequence', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-concurrent-stop-'));
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  const signals: string[] = [];
  const pty = {
    pid: 43_214,
    write: () => undefined,
    resize: () => undefined,
    kill: (signal?: string) => { signals.push(signal ?? 'default'); },
    onData: () => ({ dispose: () => undefined }),
    onExit: (listener: typeof exitListener) => { exitListener = listener; return { dispose: () => undefined }; },
  };
  const backend: AgentPtyBackend = { native: true, spawn: () => pty };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', defaultCwd: cwd });
  t.after(async () => {
    exitListener?.({ exitCode: 0, signal: 9 });
    await service.stop();
    await rm(cwd, { recursive: true, force: true });
  });
  const session = await service.launch({ tool: 'custom', command: process.execPath });

  // Two requests at once, as from a double click or two clients.
  const results = await Promise.allSettled([service.terminate(session.id), service.terminate(session.id)]);
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected']);
  // The process never confirmed exit, so both time out, but only one signal sequence runs.
  assert.deepEqual(signals, ['SIGHUP', 'SIGKILL']);
});

test('a failed first signal still schedules the hard-kill fallback', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-kill-fallback-timer-'));
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  const signals: string[] = [];
  const pty = {
    pid: 43_213,
    write: () => undefined,
    resize: () => undefined,
    kill: (signal?: string) => {
      signals.push(signal ?? 'default');
      if (signals.length === 1) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      exitListener?.({ exitCode: 0, signal: 9 });
    },
    onData: () => ({ dispose: () => undefined }),
    onExit: (listener: typeof exitListener) => { exitListener = listener; return { dispose: () => undefined }; },
  };
  const backend: AgentPtyBackend = { native: true, spawn: () => pty };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', defaultCwd: cwd });
  t.after(async () => {
    exitListener?.({ exitCode: 0, signal: 9 });
    await service.stop();
    await rm(cwd, { recursive: true, force: true });
  });
  const session = await service.launch({ tool: 'custom', command: process.execPath });
  const groupSignal = t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  });
  await assert.rejects(service.terminate(session.id), { status: 500 });
  groupSignal.mock.restore();
  assert.deepEqual(signals, ['SIGHUP'], 'only the first, failed signal has run so far');

  // The scheduled fallback must still fire even though the first signal threw.
  const deadline = Date.now() + 3000;
  while (signals.length < 2 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(signals, ['SIGHUP', 'SIGKILL']);
  assert.equal(service.output(session.id).session.status, 'exited');
});

test('natural PTY exit releases backend resources exactly once', async () => {
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  let destroyed = 0;
  const backend: AgentPtyBackend = {
    native: true,
    spawn: () => ({
      pid: 4_000_031, write: () => undefined, resize: () => undefined, kill: () => undefined,
      destroy: () => { destroyed += 1; },
      onData: () => ({ dispose: () => undefined }),
      onExit: (listener: typeof exitListener) => { exitListener = listener; return { dispose: () => undefined }; },
    }),
  };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', maxSessions: 1, defaultCwd: process.cwd() });
  await service.launch({ tool: 'custom', command: process.execPath });

  exitListener?.({ exitCode: 0 });
  await service.stop();
  await service.stop();

  assert.equal(destroyed, 1);
});

test('abandoning a stuck window still sends a final kill and never resurrects it', async () => {
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  const signals: string[] = [];
  const backend: AgentPtyBackend = {
    native: true,
    spawn: () => ({
      pid: 4_000_030, write: () => undefined, resize: () => undefined,
      kill: (signal?: string) => { signals.push(signal ?? 'default'); },
      onData: () => ({ dispose: () => undefined }),
      onExit: (listener: typeof exitListener) => { exitListener = listener; return { dispose: () => undefined }; },
    }),
  };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', maxSessions: 1, defaultCwd: process.cwd() });
  const session = await service.launch({ tool: 'custom', command: process.execPath });
  await assert.rejects(service.terminate(session.id), { status: 409 });
  const beforeRemove = signals.length;

  service.remove(session.id);

  // Abandoning must make one more attempt instead of leaving the process running forever.
  assert.ok(signals.slice(beforeRemove).includes('SIGKILL'), `expected a final SIGKILL, saw ${JSON.stringify(signals.slice(beforeRemove))}`);
  assert.equal(service.list().length, 0);
  // A late exit from the abandoned process must not re-create its window.
  exitListener?.({ exitCode: 0 });
  assert.equal(service.list().length, 0);
  await service.stop();
});

test('removing a running terminal is still refused', async () => {
  const backend: AgentPtyBackend = {
    native: true,
    spawn: () => ({
      pid: 4_000_021, write: () => undefined, resize: () => undefined, kill: () => undefined,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
    }),
  };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', defaultCwd: process.cwd() });
  const session = await service.launch({ tool: 'custom', command: process.execPath });
  assert.throws(() => service.remove(session.id), { status: 409, message: '请先结束进程，再关闭这个窗口。' });
  await service.stop();
});

test('falls back to the direct PTY kill when process-group signaling is denied', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-kill-fallback-'));
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  let directKills = 0;
  const pty = {
    pid: 43210,
    write: () => undefined,
    resize: () => undefined,
    kill: () => { directKills += 1; exitListener?.({ exitCode: 0, signal: 1 }); },
    onData: () => ({ dispose: () => undefined }),
    onExit: (listener: typeof exitListener) => { exitListener = listener; return { dispose: () => undefined }; },
  };
  const backend: AgentPtyBackend = { native: true, spawn: () => pty };
  const service = new ManagedAgentSessions({ backend, platform: 'linux', defaultCwd: cwd });
  t.after(async () => {
    exitListener?.({ exitCode: 0, signal: 1 });
    await service.stop();
    await rm(cwd, { recursive: true, force: true });
  });
  const session = await service.launch({ tool: 'custom', command: process.execPath });
  const denied = Object.assign(new Error('not every process in the group can be signaled'), { code: 'EPERM' });
  const groupSignal = t.mock.method(process, 'kill', (pid: number, _signal?: NodeJS.Signals | 0) => {
    if (pid === -pty.pid) throw denied;
    return true;
  });

  const stopped = await service.terminate(session.id);

  assert.equal(groupSignal.mock.callCount(), 1);
  assert.equal(directKills, 1, 'the PTY handle is still usable as a fallback');
  assert.equal(stopped.status, 'exited');
});

test('Windows PTY termination never sends a POSIX signal to node-pty', () => {
  const kills: Array<string | undefined> = [];
  const groupSignals: number[] = [];
  const service = new ManagedAgentSessions({ platform: 'win32' });
  const kill = (service as unknown as { kill: (session: unknown, signal?: string) => void }).kill.bind(service);
  const session = {
    pty: {
      pid: 43210, write: () => undefined, resize: () => undefined,
      kill: (signal?: string) => { kills.push(signal); },
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
    },
  };
  const originalKill = process.kill;
  process.kill = ((pid: number) => { groupSignals.push(pid); return true; }) as typeof process.kill;
  try {
    kill(session, 'SIGKILL');
  } finally {
    process.kill = originalKill;
  }

  // node-pty throws when a signal is passed on Windows, so the service must call kill() bare.
  assert.deepEqual(kills, [undefined]);
  assert.deepEqual(groupSignals, [], 'Windows has no POSIX process group to signal');
});

test('terminates an owned process group including its child', { skip: process.platform === 'win32' }, async (t) => {
  const service = new ManagedAgentSessions();
  t.after(() => service.stop());
  const session = await service.launch({ tool: 'custom', command: process.execPath, args: [terminalFixture] });
  await waitForOutput(service, session.id, /READY/);
  service.input(session.id, 'child\r');
  const output = await waitForOutput(service, session.id, /CHILD \d+/);
  const pid = Number(/CHILD (\d+)/u.exec(output)?.[1]);
  assert.ok(pid > 0);
  process.kill(pid, 0);
  const original = process.platform === 'linux' ? await linuxProcessIdentity(pid) : null;
  if (original !== null) {
    assert.equal(original.parentPid, session.pid, 'The fixture child must belong to this terminal');
    assert.equal(original.processGroup, session.pid, 'The fixture child must share the owned process group');
    assert.ok(!['Z', 'X'].includes(original.state), 'The fixture child must be running before termination');
  }
  assert.equal(await ownedChildExited(pid, original), false, 'A live fixture child must not count as exited');
  await service.terminate(session.id);
  assert.equal(service.output(session.id).session.status, 'exited');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await ownedChildExited(pid, original)) return;
    // Linux may retain an exited orphan as a zombie until its new parent reaps it.
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail(`Child ${pid} survived terminal termination`);
});

interface LinuxProcessIdentity {
  state: string;
  parentPid: number;
  processGroup: number;
  startTicks: string;
}

async function linuxProcessIdentity(pid: number): Promise<LinuxProcessIdentity> {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  // The parenthesized process name can contain spaces and closing parentheses.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u);
  assert.ok(fields.length >= 20, `Invalid process identity for child ${pid}`);
  return { state: fields[0]!, parentPid: Number(fields[1]), processGroup: Number(fields[2]), startTicks: fields[19]! };
}

async function ownedChildExited(pid: number, original: LinuxProcessIdentity | null): Promise<boolean> {
  try {
    if (original !== null) {
      const current = await linuxProcessIdentity(pid);
      // A reused PID is a different process; never signal it or wait for its exit.
      return current.startTicks !== original.startTicks || ['Z', 'X'].includes(current.state);
    }
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return true;
    throw error;
  }
}

test('Windows script launch preserves literal arguments without evaluating them', () => {
  const plan = terminalCommand('C:\\tool dir\\claude.ps1', ['say "hi"', "a'b", '$env:SECRET', 'a&b'], 'win32', {});
  const args = plan.args as string[];
  const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
  assert.match(script, /& 'C:\\tool dir\\claude.ps1'/u);
  assert.ok(script.includes("'say \"hi\"' 'a''b' '$env:SECRET' 'a&b'"));
  const batch = terminalCommand('C:\\tool dir\\opencode.cmd', ['one two', 'a&b'], 'win32', { ComSpec: 'cmd.exe' });
  assert.equal(batch.args, '/d /s /c ""C:\\tool dir\\opencode.cmd" "one two" "a&b""');
  assert.throws(() => terminalCommand('tool.cmd', ['%SECRET%'], 'win32', {}), { status: 400 });
});
