import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agentCatalog } from '../src/agents/catalog.js';
import { AGENT_TOOLS } from '../src/agents/types.js';
import { AGENT_REGISTRY, agentInstallCommand } from '../src/agents/registry.js';
import { ManagedAgentSessions } from '../src/agents/managed-sessions.js';

test('the registry covers every current AgentRouter guide without duplicate identities', () => {
  const pages = [
    'claude-code', 'claude-code-vscode', 'codex', 'qwencode', 'opencode', 'openclaw', 'hermes', 'pi', 'crush',
    'cline', 'roocode', 'kilocode', 'claude-app', 'trae', 'zcode', 'workbuddy', 'craft-agents',
  ].map((page) => `https://agentrouter.org/docs/${page}.html`);
  const guides = AGENT_REGISTRY.flatMap((entry) => entry.guideUrls ?? []);
  for (const page of pages) assert.ok(guides.includes(page), page);
  assert.deepEqual(AGENT_REGISTRY.map((entry) => entry.id).sort(), [...AGENT_TOOLS].sort());
  assert.equal(new Set(AGENT_REGISTRY.map((entry) => entry.id)).size, AGENT_REGISTRY.length);
});

test('uses the current official OpenCode package and OpenClaw script authorization', () => {
  const opencode = AGENT_REGISTRY.find((entry) => entry.id === 'opencode')!;
  const openclaw = AGENT_REGISTRY.find((entry) => entry.id === 'openclaw')!;

  assert.equal(opencode.packageName, '@opencode/cli');
  assert.equal(agentInstallCommand(opencode, 'linux'), 'npm i -g @opencode/cli@latest');
  assert.equal(agentInstallCommand(openclaw, 'linux'), 'npm i -g openclaw@latest --allow-scripts=openclaw');
});

test('the complete registry produces stable catalog entries without GUI npm installers', async () => {
  // A foreign platform keeps this regression independent of applications installed on the test host.
  const platform: NodeJS.Platform = process.platform === 'win32' ? 'linux' : 'win32';
  const env = { PATH: '', SHELL: '/definitely/missing/selbstlauf-shell' };
  const defaultCwd = tmpdir();
  const catalogs = await Promise.all(Array.from({ length: 8 }, () => agentCatalog(platform, env, defaultCwd)));
  const [catalog, ...repeated] = catalogs;

  assert.ok(catalog);
  assert.ok(AGENT_REGISTRY.length >= 20, 'the scalability regression must cover all catalog tools');
  assert.equal(catalog.platform, platform);
  assert.equal(catalog.defaultCwd, defaultCwd);
  assert.equal(catalog.tools.length, AGENT_REGISTRY.length);
  assert.deepEqual(catalog.tools.map(({ id }) => id), AGENT_REGISTRY.map(({ id }) => id));
  assert.equal(new Set(catalog.tools.map(({ id }) => id)).size, AGENT_REGISTRY.length);
  for (const result of repeated) assert.deepEqual(result, catalog);

  for (const [index, preset] of AGENT_REGISTRY.entries()) {
    const tool = catalog.tools[index]!;
    const installCommand = agentInstallCommand(preset, platform);
    const tracksInstallation = preset.kind !== 'shell' && preset.kind !== 'custom';
    assert.equal(tool.id, preset.id);
    assert.equal(tool.label, preset.label);
    assert.equal(tool.kind, preset.kind);
    assert.equal(tool.command, null, preset.id);
    assert.equal(tool.available, preset.id === 'custom', preset.id);
    assert.equal(tool.launchable, preset.kind !== 'desktop' && preset.kind !== 'extension', preset.id);
    assert.deepEqual(tool.defaultArgs, preset.defaultArgs ?? [], preset.id);
    assert.equal(tool.installation === undefined, !tracksInstallation, preset.id);
    assert.equal(tool.installation?.status, tracksInstallation ? 'unknown' : undefined, preset.id);
    assert.equal(tool.installCommand, installCommand, preset.id);
    assert.equal(tool.installUrl, preset.installUrl, preset.id);
    assert.equal(tool.docsUrl, preset.docsUrl, preset.id);
    assert.deepEqual(tool.guideUrls, preset.guideUrls, preset.id);
    assert.deepEqual(Object.keys(tool).sort(), [
      'available', 'command', 'defaultArgs', 'id', 'kind', 'label', 'launchable',
      ...(tracksInstallation ? ['installation'] : []),
      ...(installCommand === undefined ? [] : ['installCommand']),
      ...(preset.installUrl === undefined ? [] : ['installUrl']),
      ...(preset.docsUrl === undefined ? [] : ['docsUrl']),
      ...(preset.guideUrls === undefined ? [] : ['guideUrls']),
    ].sort(), preset.id);
  }

  for (const preset of AGENT_REGISTRY.filter(({ kind }) => kind === 'desktop' || kind === 'extension')) {
    assert.equal(agentInstallCommand(preset, 'linux'), undefined, preset.id);
    assert.equal(agentInstallCommand(preset, 'win32'), undefined, preset.id);
  }
});

test('catalog preserves missing CLI choices and offers publisher guides for desktop and extension tools', async () => {
  const catalog = await agentCatalog('linux', { PATH: '' }, tmpdir());
  const windows = await agentCatalog('win32', { PATH: '' }, tmpdir());
  assert.match(catalog.tools.find((entry) => entry.id === 'hermes')!.installCommand!, /install\.sh/u);
  assert.match(windows.tools.find((entry) => entry.id === 'hermes')!.installCommand!, /install\.ps1/u);
  for (const id of ['qwen', 'openclaw', 'hermes', 'pi', 'crush', 'cline', 'kilo']) {
    const tool = catalog.tools.find((entry) => entry.id === id)!;
    assert.equal(tool.available, false, id);
    assert.equal(tool.launchable, true, id);
    assert.ok(tool.installCommand, id);
    assert.ok(tool.installUrl?.startsWith('https://'), id);
  }
  const service = new ManagedAgentSessions();
  for (const id of ['roo', 'claude-app', 'trae', 'zcode', 'workbuddy', 'workbuddy-intl', 'craft-agents', 'antigravity', 'cursor']) {
    const tool = catalog.tools.find((entry) => entry.id === id)!;
    assert.equal(tool.launchable, false, id);
    assert.equal(tool.available, false, id);
    assert.ok(tool.installUrl?.startsWith('https://'), id);
    assert.equal(tool.installCommand, undefined, 'desktop/extension tools are never invented npm packages');
    await assert.rejects(service.launch({ tool: id, command: process.execPath }), { status: 400 });
  }
  assert.equal(service.list().length, 0);
  await service.stop();
});

test('WorkBuddy editions retain distinct publisher installation choices without inventing CLI commands', async () => {
  const catalog = await agentCatalog('linux', { PATH: '' }, tmpdir());
  const domestic = catalog.tools.find((entry) => entry.id === 'workbuddy')!;
  const international = catalog.tools.find((entry) => entry.id === 'workbuddy-intl')!;
  assert.equal(domestic.label, 'WorkBuddy 国内版');
  assert.equal(international.label, 'WorkBuddy 国际版');
  assert.equal(domestic.installUrl, 'https://www.workbuddy.cn/');
  assert.equal(international.installUrl, 'https://www.workbuddy.ai/');
  assert.equal(domestic.docsUrl, 'https://www.workbuddy.cn/docs/workbuddy/');
  assert.equal(international.docsUrl, 'https://www.workbuddy.ai/docs/workbuddy/');
  assert.deepEqual(domestic.guideUrls, ['https://agentrouter.org/docs/workbuddy.html']);
  // AgentRouter's existing integration guide links to the domestic edition.
  // An international guide has not been published there.
  assert.equal(international.guideUrls, undefined);
  for (const edition of [domestic, international]) {
    assert.equal(edition.kind, 'desktop');
    assert.equal(edition.command, null);
    assert.equal(edition.launchable, false);
    assert.equal(edition.installCommand, undefined);
  }
});

test('OpenClaw starts the interactive TUI by default and honors an explicit argv override', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'registry executable '));
  const executable = join(directory, 'openclaw');
  await writeFile(executable, '#!/bin/sh\nprintf "ARG=%s\\n" "$@"\n');
  await chmod(executable, 0o755);
  const service = new ManagedAgentSessions({ env: { PATH: directory }, defaultCwd: directory });
  t.after(async () => { await service.stop(); await rm(directory, { recursive: true, force: true }); });
  const catalog = await service.catalog();
  assert.equal(catalog.tools.find((entry) => entry.id === 'openclaw')?.available, true);
  const first = await service.launch({ tool: 'openclaw' });
  const second = await service.launch({ tool: 'openclaw', args: ['doctor'] });
  assert.deepEqual(first.args, ['tui']);
  assert.deepEqual(second.args, ['doctor']);
  const deadline = Date.now() + 5000;
  while ((service.output(first.id).session.status !== 'exited' || service.output(second.id).session.status !== 'exited') && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.match(service.output(first.id).data, /ARG=tui/u);
  assert.match(service.output(second.id).data, /ARG=doctor/u);
});
