import type {
  AuditEvent,
  ClaudeHookStatusView,
  EnvironmentToolView,
  EnvironmentView,
  HealthView,
  SessionView,
  WatchdogApi,
  WatchdogConfig,
} from './client';
// Use the service parser so an imported Pages config has the same constraints as
// the live HTTP API, including legacy defaults and resumable goal statuses.
import { parseConfig } from '../../../cli/src/domain/config';
import { applyProfile, readConfigSummary } from '../../../cli/src/codex/config-profiles';
import { AGENT_CATALOG, decideToolState } from '../../../cli/src/environment/catalog';

const initialConfig: WatchdogConfig = {
  enabled: true,
  dryRun: true,
  pollIntervalMs: 2_000,
  defaultIdleTimeoutMs: 120_000,
  defaultCooldownMs: 300_000,
  maxAttemptsPerQuietPeriod: 1,
  tools: {
    claude: {
      enabled: true,
      normalPrompt: '继续',
      stopHook: { enabled: false, leaseTtlMs: 15_000, commandTimeoutMs: 1_500 },
    },
    codex: { enabled: true, normalPrompt: '继续', goalPrompt: '/goal resume', goalStatuses: ['active', 'paused'] },
    dsh: { enabled: true, normalPrompt: '继续', sessionWindowMs: 3_600_000, allowApiInput: true },
    gemini: { enabled: true, normalPrompt: '继续' },
    antigravity: { enabled: true, normalPrompt: '继续' },
    cursor: { enabled: true, normalPrompt: '继续' },
  },
  processFilters: { sameUserOnly: true, include: [], exclude: [] },
};

const now = Date.now();
const initialSessions: SessionView[] = [
  { id: 'codex:336756', tool: 'codex', rootPid: 336756, childPids: [327660], conversationId: 'demo-goal', conversationTitle: '优化侧栏与项目目录分类', sessionCwd: '/home/han/project/Selbstlauf', distribution: 'Ubuntu', platform: 'linux', runningTurn: true, goal: { status: 'active', updatedAtMs: now - 26000 }, transport: 'codex-app-server', alive: true, enabled: true, paused: false, startedAtMs: now - 3420000, lastActivityAtMs: now - 74000, quietForMs: 74000, pendingPrompt: '/goal resume', lastDecision: 'awaiting-quiet-period', host: { processId: 31192, executableName: 'Tabby.exe', label: 'Tabby', category: 'terminal', windowHandle: 65_001, windowTitle: ' Orchester' } },
  { id: 'claude:214052', tool: 'claude', rootPid: 214052, childPids: [], conversationId: 'demo-project', conversationTitle: '完善配置与启动流程', sessionCwd: 'C:/Users/han/project/Selbstlauf', platform: 'win32', runningTurn: false, goal: null, transport: 'classic-console', alive: true, enabled: true, paused: false, startedAtMs: now - 1680000, lastActivityAtMs: now - 18000, quietForMs: 18000, pendingPrompt: '继续', lastDecision: 'output-observed', host: { processId: 25664, executableName: 'Code.exe', label: 'Visual Studio Code', category: 'editor', windowHandle: 65_002, windowTitle: 'config.toml - Nexus - Visual Studio Code' } },
  { id: 'codex:333616', tool: 'codex', rootPid: 333616, childPids: [177240], conversationId: null, platform: 'win32', goal: null, transport: 'monitor-only', transportError: 'no-cwd-match', alive: true, enabled: true, paused: false, startedAtMs: now - 840000, lastActivityAtMs: now - 132000, quietForMs: 132000, pendingPrompt: '继续', lastDecision: 'cannot-inject', host: null },
  { id: 'dsh:session-4f21c0a8', tool: 'dsh', rootPid: 973680, childPids: [973681], conversationId: 'session-4f21c0a8-0e75-4f7a-9f0b-2a63b91d0f52', conversationTitle: '调整页面排版', platform: 'win32', goal: null, transport: 'dsh-web', alive: true, enabled: true, paused: false, startedAtMs: now - 1260000, lastActivityAtMs: now - 42000, quietForMs: 42000, pendingPrompt: '继续', lastDecision: 'awaiting-quiet-period', sessionCwd: 'D:\\project\\ai-cli-bypass', runningTurn: false, host: { processId: 35544, executableName: 'msedge.exe', label: 'Microsoft Edge', category: 'browser', windowHandle: 65_003, windowTitle: '帮我优化排版 — DSH' } },
];

const events: AuditEvent[] = [
  { id: 'demo-1', timestampMs: now - 18000, type: 'activity', sessionId: 'claude:214052', tool: 'claude' },
  { id: 'demo-2', timestampMs: now - 74000, type: 'decision', sessionId: 'codex:336756', tool: 'codex', details: { decision: 'awaiting-quiet-period' } },
  { id: 'demo-3', timestampMs: now - 132000, type: 'skip', sessionId: 'codex:333616', tool: 'codex', details: { reason: 'monitor-only' } },
  { id: 'demo-4', timestampMs: now - 42000, type: 'activity', sessionId: 'dsh:session-4f21c0a8', tool: 'dsh', details: { source: 'dsh-session' } },
];

const initialHealth: HealthView = {
  ok: true,
  running: true,
  dryRun: true,
  lastPollAtMs: now - 1_000,
  version: 'pages-demo',
};

/**
 * Sample environment data for the hosted Pages demo.
 *
 * The demo never probes a real machine. Keep the original six sample versions;
 * newly catalogued tools start missing with their published version unknown.
 * Identity, installation policy and publisher links come from the live catalog.
 */
const sampleVersions: Readonly<Record<string, { installed: string | null; latest: string | null }>> = {
  claude: { installed: '2.1.274', latest: '2.1.276' },
  codex: { installed: '0.155.0', latest: '0.155.0' },
  gemini: { installed: '0.50.0', latest: '0.60.0' },
  grok: { installed: null, latest: '1.0.34' },
  opencode: { installed: '1.17.15', latest: '1.18.31' },
  openclaw: { installed: '2026.3.28', latest: '2026.9.4' },
};
const demoToolSeed: EnvironmentToolView[] = AGENT_CATALOG.map((entry) => {
  const versions = sampleVersions[entry.id] ?? { installed: null, latest: null };
  return {
    id: entry.id, label: entry.label, packageName: entry.packageName, ...versions,
    state: decideToolState(versions), installCommand: entry.installCommand,
    installable: entry.updateSource === 'npm', installUrl: entry.installUrl,
  };
});

function buildEnvironmentReport(tools: readonly EnvironmentToolView[]): EnvironmentView {
  return {
    tools,
    upgrades: tools.filter((tool) => tool.state === 'outdated' && tool.installable !== false).map((tool) => tool.id),
    missing: tools.filter((tool) => tool.state === 'missing').map((tool) => tool.id),
    manualCommands: tools.filter((tool) => tool.installable !== false).map((tool) => tool.installCommand),
    checkedAtMs: Date.now(),
  };
}

/**
 * Model one install: a demo upgrade moves the installed version to the
 * published one, so the card flips to current exactly like a real install.
 */
function upgradedTools(tools: readonly EnvironmentToolView[], id: string): EnvironmentToolView[] {
  return tools.map((tool) => tool.id === id && tool.installable !== false
    ? { ...tool, installed: tool.latest ?? 'unknown', state: tool.latest === null ? 'unknown' as const : 'current' as const }
    : tool);
}

export const STATIC_DEMO_STORAGE_KEY = 'selbstlauf-pages-demo-v1';
type DemoStorage = Pick<Storage, 'getItem' | 'setItem'>;

interface DemoPreferences {
  schema: 1;
  installed: boolean;
  config: WatchdogConfig;
  running: boolean;
  startupInstalled: boolean;
  codexProfileFields: { key: string; value: string }[];
  codexAlternatives: Record<string, string[]>;
  hookInstallation: Omit<ClaudeHookStatusView, 'enabled'>;
  installedTools: Record<string, string | null>;
}

function browserStorage(): DemoStorage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch { return null; }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Names that must never reach local storage.
 *
 * The Pages demo is a static, shared deployment, so a bearer token or an
 * `api_key`-style value written to `localStorage` would sit in plaintext where
 * any script on the origin could read it. Token-like keys are stripped before
 * anything is persisted; they still work in memory for the current page load.
 */
const SECRET_KEY_PATTERN = /token|secret|password|api[_-]?key/i;
const isSecretKey = (key: string): boolean => SECRET_KEY_PATTERN.test(key);

interface LoadedPreferences {
  preferences: DemoPreferences;
  /** True when old storage held token values that were dropped on load. */
  strippedSecrets: boolean;
}

function loadPreferences(storage: DemoStorage | null): LoadedPreferences | null {
  try {
    const raw = storage?.getItem(STATIC_DEMO_STORAGE_KEY);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!record(value) || value.schema !== 1 || (value.installed !== undefined && typeof value.installed !== 'boolean') || typeof value.running !== 'boolean'
      || typeof value.startupInstalled !== 'boolean' || !Array.isArray(value.codexProfileFields)
      || value.codexProfileFields.some((field) => !record(field) || typeof field.key !== 'string' || typeof field.value !== 'string')
      || !record(value.codexAlternatives) || Object.values(value.codexAlternatives).some((entries) => !Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string'))
      || !record(value.hookInstallation)
      || typeof value.hookInstallation.installed !== 'boolean'
      || typeof value.hookInstallation.restartRequired !== 'boolean'
      || typeof value.hookInstallation.manualReviewRequired !== 'boolean'
      || !record(value.installedTools) || Object.values(value.installedTools).some((version) => version !== null && typeof version !== 'string')) return null;
    const fields = value.codexProfileFields as { key: string; value: string }[];
    const alternatives = value.codexAlternatives as Record<string, string[]>;
    const codexProfileFields = fields.filter((field) => !isSecretKey(field.key));
    const codexAlternatives = Object.fromEntries(Object.entries(alternatives).filter(([key]) => !isSecretKey(key)));
    const strippedSecrets = codexProfileFields.length !== fields.length
      || Object.keys(codexAlternatives).length !== Object.keys(alternatives).length;
    const config = structuredClone(parseConfig(value.config));
    const preferences = {
      ...value,
      installed: value.installed ?? true,
      config,
      codexProfileFields,
      codexAlternatives,
    } as unknown as DemoPreferences;
    return { preferences, strippedSecrets };
  } catch {
    // Old, truncated or manually edited local data must never blank the demo.
    return null;
  }
}

/** Persist settings only; sample sessions and host/process identities reset on reload. */
export function createStaticDemoApi(storageOption?: DemoStorage | null): WatchdogApi {
  const storage = storageOption === undefined ? browserStorage() : storageOption;
  const loaded = loadPreferences(storage);
  const saved = loaded?.preferences ?? null;
  let installed = saved?.installed ?? true;
  let currentConfig: WatchdogConfig = saved?.config ?? structuredClone(initialConfig);
  let currentSessions = structuredClone(initialSessions);
  let currentTools = structuredClone(demoToolSeed).map((tool) => {
    const installed = saved?.installedTools[tool.id];
    if (installed === undefined) return tool;
    return { ...tool, installed, state: decideToolState({ installed, latest: tool.latest }) };
  });
  const currentHealth = structuredClone(initialHealth);
  currentHealth.ok = installed;
  currentHealth.running = installed && (saved?.running ?? currentHealth.running);
  let startupInstalled = saved?.startupInstalled ?? false;
  let codexProfileFields = saved?.codexProfileFields ?? [
    { key: 'base_url', value: 'https://external-api-platform.hkgai.net/v1' },
  ];
  let codexAlternatives: Record<string, string[]> = saved?.codexAlternatives ?? {
    base_url: ['https://www.sevnx.lol', 'https://agentrouter.org/v1'],
    model: ['gpt-6-astra'],
  };

  let hookInstallation: Omit<ClaudeHookStatusView, 'enabled'> = saved?.hookInstallation ?? {
    installed: false,
    restartRequired: false,
    manualReviewRequired: false,
  };
  const hookStatus = (): ClaudeHookStatusView => ({
    ...structuredClone(hookInstallation),
    enabled: currentConfig.tools.claude.stopHook.enabled,
  });
  const preferences = (): DemoPreferences => ({
      schema: 1, installed, config: currentConfig, running: currentHealth.running,
      startupInstalled,
      // Never persist token-like values or their commented alternatives. They stay
      // in memory for this page load only; a reload starts without a token.
      codexProfileFields: codexProfileFields.filter((field) => !isSecretKey(field.key)),
      codexAlternatives: Object.fromEntries(Object.entries(codexAlternatives).filter(([key]) => !isSecretKey(key))),
      hookInstallation,
      installedTools: Object.fromEntries(currentTools.map((tool) => [tool.id, tool.installed])),
  });
  let lastSaved = structuredClone(preferences());
  const persist = () => {
    // null explicitly opts into isolated memory state for fixtures/HTTP mocks.
    if (storageOption === null) return;
    try {
      if (!storage) throw new Error('storage unavailable');
      storage.setItem(STATIC_DEMO_STORAGE_KEY, JSON.stringify(preferences()));
      lastSaved = structuredClone(preferences());
    } catch {
      // Failed persistence must not become an apparently applied setting at the
      // next poll after the UI correctly reported a save error.
      currentConfig = structuredClone(lastSaved.config);
      installed = lastSaved.installed;
      currentHealth.ok = installed;
      currentHealth.running = lastSaved.running;
      startupInstalled = lastSaved.startupInstalled;
      codexProfileFields = structuredClone(lastSaved.codexProfileFields);
      codexAlternatives = structuredClone(lastSaved.codexAlternatives);
      hookInstallation = structuredClone(lastSaved.hookInstallation);
      currentTools = currentTools.map((tool) => {
        const installed = lastSaved.installedTools[tool.id];
        return { ...tool, installed, state: installed === null ? 'missing' : installed === tool.latest ? 'current' : 'outdated' };
      });
      throw new Error('浏览器无法保存演示设置，请检查本地存储权限或空间');
    }
  };
  // A legacy record may still hold token values; rewrite it without them so the
  // plaintext does not linger in storage until the next user action.
  if (loaded?.strippedSecrets) {
    try { persist(); } catch { /* Leave the sanitized in-memory state. */ }
  }
  return {
    health: async () => structuredClone(currentHealth),
    audit: async (limit = 1_000) => structuredClone(events.slice(-limit)),
    config: async () => structuredClone(currentConfig),
    updateConfig: async (next) => { currentConfig = structuredClone(parseConfig(next)); persist(); return structuredClone(currentConfig); },
    sessions: async () => structuredClone(currentSessions),
    pause: async (id) => { currentSessions = currentSessions.map((session) => session.id === id ? { ...session, paused: !session.paused } : session); },
    resume: async (id) => { currentSessions = currentSessions.map((session) => session.id === id ? { ...session, paused: false } : session); },
    // The demo cannot write to a process, even if the saved Dry Run toggle is off.
    inject: async () => ({ dryRun: true }),
    focus: async () => { throw new Error('在线演示无法打开本机运行位置，请使用本地服务或桌面版'); },
    install: async () => { installed = true; currentHealth.ok = true; persist(); },
    startup: async () => ({ installed: startupInstalled, name: 'Selbstlauf Continuation Watchdog' }),
    installStartup: async () => {
      if (!installed) throw new Error('演示 Watchdog 未安装，请先安装后添加启动项');
      startupInstalled = true; persist();
    },
    uninstallStartup: async () => { startupInstalled = false; persist(); },
    codexProfiles: async () => {
      const active = Object.fromEntries(codexProfileFields.map((field) => [field.key, field.value]));
      const baseUrl = active.base_url ?? '';
      let name = 'current';
      if (baseUrl.length > 0) {
        try {
          name = new URL(baseUrl).host;
        } catch {
          name = baseUrl;
        }
      }
      return {
        path: 'C:\\Users\\demo\\.codex\\config.toml',
        exists: true,
        active,
        alternatives: structuredClone(codexAlternatives),
        current: codexProfileFields.length === 0 ? null : { name, fields: structuredClone(codexProfileFields) },
      };
    },
    applyCodexProfile: async (fields) => {
      // The hosted demo applies the same patch semantics as config.toml: absent
      // keys stay active, null parks/deactivates an existing value.
      const text = [
        ...codexProfileFields.map((field) => `${field.key} = ${JSON.stringify(field.value)}`),
        ...Object.entries(codexAlternatives).flatMap(([key, values]) => values.map((value) => `# ${key} = ${JSON.stringify(value)}`)),
      ].join('\n');
      const result = applyProfile(text, fields);
      const summary = readConfigSummary(result.text);
      codexProfileFields = Object.entries(summary.active).map(([key, value]) => ({ key, value }));
      codexAlternatives = Object.fromEntries(Object.entries(summary.commented).map(([key, values]) => [key, [...new Set(values)]]));
      persist();
      return { ok: true, changes: [...result.changes] };
    },
    claudeHook: async () => hookStatus(),
    environment: async () => buildEnvironmentReport(structuredClone(currentTools)),
    refreshEnvironment: async () => buildEnvironmentReport(structuredClone(currentTools)),
    upgradeTool: async (id) => {
      const tool = currentTools.find((entry) => entry.id === id);
      if (tool === undefined) return { id, ok: false, error: `unknown tool: ${id}` };
      if (tool.installable === false) return { id, ok: false, error: `Use the official installation guide: ${tool.installUrl}` };
      currentTools = upgradedTools(currentTools, id);
      persist();
      return { id, ok: true, output: '演示状态已保存；未安装本机软件包' };
    },
    upgradeAllTools: async () => {
      const outdated = currentTools.filter((tool) => tool.state === 'outdated' && tool.installable !== false);
      for (const tool of outdated) currentTools = upgradedTools(currentTools, tool.id);
      persist();
      return { ok: true, results: outdated.map((tool) => ({ id: tool.id, ok: true, output: '演示状态已保存；未安装本机软件包' })) };
    },
    installClaudeHook: async () => {
      hookInstallation = { installed: true, restartRequired: true, manualReviewRequired: false };
      persist();
      return hookStatus();
    },
    uninstallClaudeHook: async () => {
      hookInstallation = { installed: false, restartRequired: false, manualReviewRequired: false };
      persist();
      return hookStatus();
    },
    disableClaudeHook: async () => {
      currentConfig.tools.claude.stopHook.enabled = false;
      persist();
      return hookStatus();
    },
    start: async () => {
      if (!installed) throw new Error('演示 Watchdog 未安装，请先安装后启动');
      currentHealth.running = true; persist();
    },
    stop: async () => { currentHealth.running = false; persist(); },
    uninstall: async () => {
      installed = false; currentHealth.ok = false; currentHealth.running = false;
      startupInstalled = false; persist();
    },
    subscribe: () => () => undefined,
  };
}
