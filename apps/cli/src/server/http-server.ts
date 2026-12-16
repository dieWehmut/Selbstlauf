import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { chooseCodexPrompt } from '../domain/policy.js';
import type { AuditEvent, SessionSnapshot, WatchdogConfig } from '../domain/types.js';
import type { AuditStore } from '../store/audit-store.js';
import type { ConfigStore } from '../store/config-store.js';
import { CodexProfileStoreError, type CodexConfigProfiles } from '../codex/profile-store.js';
import type { EnvironmentCheck } from '../environment/environment-check.js';
import { isKnownToolId, type ToolUpgrader } from '../environment/upgrade.js';
import type { ManagedAgentSessions } from '../agents/managed-sessions.js';
import { AgentSessionError } from '../agents/types.js';
import { LiveSocketServer } from './live-socket.js';
import type { SessionOutput } from '../runtime/session-output.js';
import { RemoteControlError, type RemoteControlManager } from './remote-control.js';
type Awaitable<T> = T | Promise<T>;

export interface InjectionResult {
  readonly ok: boolean;
  readonly prompt?: string;
  readonly dryRun?: boolean;
  readonly error?: string;
}

export interface SessionController {
  list(): Awaitable<readonly SessionSnapshot[]>;
  output?(sessionId: string): Awaitable<SessionOutput | null>;
  configChanged?(config: WatchdogConfig): Awaitable<void>;
  pause(sessionId: string): Awaitable<boolean>;
  resume(sessionId: string): Awaitable<boolean>;
  inject(sessionId: string, prompt: string, dryRun: boolean): Awaitable<InjectionResult>;
  focus?(sessionId: string): Awaitable<{
    readonly ok: boolean;
    readonly focused?: boolean;
    readonly reason?: string;
  }>;
}

export interface WatchdogLifecycle {
  start?(): Awaitable<void>;
  stop?(): Awaitable<void>;
  install?(): Awaitable<void>;
  uninstall?(): Awaitable<void>;
  startupStatus?(): Awaitable<StartupTaskStatus>;
  installStartup?(): Awaitable<void>;
  uninstallStartup?(): Awaitable<void>;
  claudeHookStatus?(): Awaitable<ClaudeHookInstallationStatus>;
  installClaudeHook?(): Awaitable<ClaudeHookInstallationStatus>;
  uninstallClaudeHook?(): Awaitable<ClaudeHookInstallationStatus>;
  disableClaudeHook?(): Awaitable<ClaudeHookInstallationStatus>;
}

export interface StartupTaskStatus {
  readonly installed: boolean;
  readonly name?: string;
}

export interface ClaudeHookInstallationStatus {
  readonly installed: boolean;
  readonly restartRequired: boolean;
  readonly manualReviewRequired: boolean;
  readonly lastError?: string;
}

export interface ClaudeHookStatus extends ClaudeHookInstallationStatus {
  readonly enabled: boolean;
}

export interface WatchdogStatus {
  readonly lastPollAtMs: number | null;
}

export interface WatchdogHttpServerOptions {
  readonly configStore: ConfigStore;
  readonly auditStore: AuditStore;
  readonly codexProfiles?: CodexConfigProfiles;
  readonly environment?: EnvironmentCheck;
  readonly upgrader?: ToolUpgrader;
  readonly sessions: SessionController;
  readonly agents?: ManagedAgentSessions;
  readonly status?: () => Awaitable<WatchdogStatus>;
  readonly host?: string;
  readonly port?: number;
  readonly portAttempts?: number;
  readonly maxJsonBytes?: number;
  readonly staticDirectory?: string;
  /** Random per-start secret echoed on `/api/health` so desktop startup can verify the owner. */
  readonly healthToken?: string;
  readonly now?: () => number;
}

interface SseClient {
  readonly id: number;
  readonly response: ServerResponse;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class WatchdogHttpServer {
  private readonly configStore: ConfigStore;
  private readonly auditStore: AuditStore;
  private readonly codexProfiles?: CodexConfigProfiles;
  private readonly environment?: EnvironmentCheck;
  private readonly upgrader?: ToolUpgrader;
  private readonly sessions: SessionController;
  private readonly agents?: ManagedAgentSessions;
  private readonly sockets: LiveSocketServer;
  private readonly status: () => Awaitable<WatchdogStatus>;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly portAttempts: number;
  private readonly maxJsonBytes: number;
  private readonly staticDirectory?: string;
  private readonly healthToken?: string;
  private readonly now: () => number;
  private readonly startedAtMs: number;
  private readonly clients = new Map<number, SseClient>();
  private readonly terminalStreams = new Set<ServerResponse>();
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private server: Server | null = null;
  private activePort: number | null = null;
  private nextClientId = 1;
  private lifecycle: WatchdogLifecycle = {};
  private watchdogRunning = true;
  private remoteControl: RemoteControlManager | undefined;

  public constructor(options: WatchdogHttpServerOptions) {
    this.configStore = options.configStore;
    this.auditStore = options.auditStore;
    this.codexProfiles = options.codexProfiles;
    this.environment = options.environment;
    this.upgrader = options.upgrader;
    this.sessions = options.sessions;
    this.agents = options.agents;
    this.sockets = new LiveSocketServer(this.agents);
    this.status = options.status ?? (() => ({ lastPollAtMs: null }));
    this.host = options.host ?? '127.0.0.1';
    if (!LOOPBACK_HOSTS.has(this.host.toLocaleLowerCase())) {
      throw new TypeError('watchdog HTTP server must bind to a loopback host');
    }
    this.requestedPort = options.port ?? 48_920;
    if (!Number.isInteger(this.requestedPort) || this.requestedPort < 0 || this.requestedPort > 65_535) {
      throw new RangeError('port must be an integer between 0 and 65535');
    }
    this.portAttempts = options.portAttempts ?? 11;
    if (!Number.isInteger(this.portAttempts) || this.portAttempts <= 0) {
      throw new RangeError('portAttempts must be a positive integer');
    }
    this.maxJsonBytes = options.maxJsonBytes ?? 64 * 1_024;
    if (!Number.isInteger(this.maxJsonBytes) || this.maxJsonBytes <= 0) {
      throw new RangeError('maxJsonBytes must be a positive integer');
    }
    this.staticDirectory = options.staticDirectory === undefined ? undefined : resolve(options.staticDirectory);
    if (options.healthToken !== undefined && options.healthToken.length === 0) {
      throw new TypeError('healthToken must be a non-empty string');
    }
    this.healthToken = options.healthToken;
    this.now = options.now ?? Date.now;
    this.startedAtMs = this.now();
  }

  public setLifecycle(lifecycle: WatchdogLifecycle): void {
    this.lifecycle = lifecycle;
  }

  public setRemoteControl(control: RemoteControlManager): void {
    this.remoteControl = control;
  }

  public start(): Promise<void> {
    return this.enqueueLifecycle(() => this.startServer());
  }

  private async startServer(): Promise<void> {
    if (this.server !== null) return;
    let lastError: unknown;
    const attempts = this.requestedPort === 0 ? 1 : this.portAttempts;
    for (let offset = 0; offset < attempts; offset += 1) {
      const port = this.requestedPort === 0 ? 0 : this.requestedPort + offset;
      if (port > 65_535) break;
      const server = createServer((request, response) => {
        void this.handle(request, response).catch((error: unknown) => this.handleError(response, error));
      });
      server.on('upgrade', (request, socket, head) => {
        if (request.url !== '/api/socket' || !isLoopbackAddress(request.socket.remoteAddress) || !this.isAllowedOrigin(request.headers.origin)) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
          return;
        }
        this.sockets.upgrade(request, socket, head);
      });
      try {
        await listen(server, port, this.host);
        this.server = server;
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('HTTP server did not expose a TCP address');
        this.activePort = address.port;
        return;
      } catch (error) {
        lastError = error;
        await closeServer(server);
        if (!isAddressInUse(error)) throw error;
      }
    }
    throw lastError ?? new Error('no loopback port was available');
  }

  public stop(): Promise<void> {
    return this.enqueueLifecycle(() => this.stopServer());
  }

  private async stopServer(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    this.activePort = null;
    for (const client of this.clients.values()) client.response.end();
    this.clients.clear();
    for (const stream of this.terminalStreams) stream.end();
    this.terminalStreams.clear();
    this.sockets.stop();
    await closeServer(server);
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const result = this.lifecycleQueue.then(operation);
    this.lifecycleQueue = result.catch(() => undefined);
    return result;
  }

  public url(): string {
    if (this.activePort === null) throw new Error('HTTP server is not started');
    const host = this.host.includes(':') && !this.host.startsWith('[') ? `[${this.host}]` : this.host;
    return `http://${host}:${this.activePort}`;
  }

  /** Broadcast a redacted, already-persisted event to connected browsers. */
  public publish(event: string, data: unknown): boolean {
    if (!/^[a-z0-9-]+$/i.test(event)) throw new TypeError('invalid SSE event name');
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    let delivered = false;
    for (const [id, client] of this.clients) {
      if (client.response.destroyed || client.response.writableEnded) {
        this.clients.delete(id);
        continue;
      }
      client.response.write(frame);
      delivered = true;
    }
    return this.sockets.publish(event, data) || delivered;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.setSecurityHeaders(response);
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      throw new HttpError(403, 'loopback clients only');
    }
    const method = request.method ?? 'GET';
    if (MUTATING_METHODS.has(method) && !this.isAllowedOrigin(request.headers.origin)) {
      throw new HttpError(403, 'loopback origin required');
    }
    const base = this.url();
    const url = new URL(request.url ?? '/', base);

    if (url.pathname === '/api/remote' || url.pathname.startsWith('/api/remote/')) {
      // Pairing secrets must also resist DNS rebinding and cross-site reads.
      // Same-origin browser GETs omit Origin; their Host and Fetch Metadata
      // establish the local authority. Native local clients may omit metadata.
      if (!this.isAllowedOrigin(`http://${request.headers.host ?? ''}`) ||
          (request.headers.origin !== undefined && !this.isAllowedOrigin(request.headers.origin)) ||
          (request.headers['sec-fetch-site'] !== undefined && request.headers['sec-fetch-site'] !== 'same-origin')) {
        throw new HttpError(403, 'local management authority required');
      }
      if (method === 'GET' && url.pathname === '/api/remote') return this.json(response, 200, this.remoteControl?.view() ?? { enabled: false, host: '127.0.0.1', port: 48_921, name: 'Selbstlauf', devices: [] });
      if (this.remoteControl === undefined) throw new HttpError(501, 'mobile remote control is not configured');
      if (method === 'POST' && url.pathname === '/api/remote/enable') {
        const state = await this.remoteControl.enable(await readJson(request, this.maxJsonBytes, false));
        await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'remote-enable', host: state.host, port: state.port } });
        return this.json(response, 200, state);
      }
      if (method === 'POST' && url.pathname === '/api/remote/disable') {
        const state = await this.remoteControl.disable();
        await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'remote-disable' } });
        return this.json(response, 200, state);
      }
      if (method === 'POST' && url.pathname === '/api/remote/pairing') {
        return this.json(response, 200, await this.remoteControl.refreshPairing());
      }
      const deviceRoute = /^\/api\/remote\/devices\/([^/]+)$/u.exec(url.pathname);
      if (method === 'DELETE' && deviceRoute !== null) {
        const state = await this.remoteControl.revokeDevice(safeDecode(deviceRoute[1]));
        await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'remote-device-revoke' } });
        return this.json(response, 200, state);
      }
      throw new HttpError(404, 'not found');
    }

    if (url.pathname === '/api/agents/catalog' && method === 'GET') {
      if (this.agents === undefined) throw new HttpError(501, '智能体终端服务未配置。');
      return this.json(response, 200, await this.agents.catalog());
    }
    if (url.pathname === '/api/agents' && (method === 'GET' || method === 'POST')) {
      if (this.agents === undefined) throw new HttpError(501, '智能体终端服务未配置。');
      if (method === 'GET') return this.json(response, 200, { sessions: this.agents.list() });
      const session = await this.agents.launch(await readJson(request, this.maxJsonBytes, false));
      await this.audit({ timestampMs: this.now(), type: 'user-override', sessionId: session.id,
        details: { action: 'agent-launch', agent: session.tool, pid: session.pid } });
      this.publish('agents', { action: 'launch', sessionId: session.id });
      return this.json(response, 201, session);
    }
    const agentRoute = /^\/api\/agents\/([^/]+)(?:\/(input|resize|interrupt|terminate|output|events))?$/u.exec(url.pathname);
    if (agentRoute !== null) {
      if (this.agents === undefined) throw new HttpError(501, '智能体终端服务未配置。');
      const id = safeDecode(agentRoute[1]);
      const action = agentRoute[2];
      if (method === 'GET' && action === 'output') {
        return this.json(response, 200, this.agents.output(id, parseCursor(url.searchParams.get('after'))));
      }
      if (method === 'GET' && action === 'events') {
        return this.openTerminalStream(request, response, id, parseCursor(
          typeof request.headers['last-event-id'] === 'string' ? request.headers['last-event-id'] : url.searchParams.get('after'),
        ));
      }
      if (method === 'POST' && action === 'input') {
        const body = await readJson(request, this.maxJsonBytes, false) as { data?: unknown; requestId?: unknown };
        this.agents.input(id, body?.data, body?.requestId);
        return this.json(response, 200, { ok: true });
      }
      if (method === 'POST' && action === 'resize') {
        const body = await readJson(request, this.maxJsonBytes, false) as { cols?: unknown; rows?: unknown };
        return this.json(response, 200, this.agents.resize(id, body?.cols, body?.rows));
      }
      if (method === 'POST' && (action === 'interrupt' || action === 'terminate')) {
        if (action === 'interrupt') this.agents.interrupt(id);
        else await this.agents.terminate(id);
        await this.audit({ timestampMs: this.now(), type: 'user-override', sessionId: id, details: { action: `agent-${action}` } });
        this.publish('agents', { action, sessionId: id });
        return this.json(response, 200, { ok: true });
      }
      if (method === 'DELETE' && action === undefined) {
        this.agents.remove(id);
        this.publish('agents', { action: 'remove', sessionId: id });
        return this.json(response, 200, { ok: true });
      }
    }

    if (method === 'GET' && url.pathname === '/api/health') {
      const config = await this.configStore.load();
      const status = await this.status();
      return this.json(response, 200, {
        ok: true,
        running: this.watchdogRunning,
        watchdogRunning: this.watchdogRunning,
        dryRun: config.dryRun,
        loopbackOnly: true,
        startedAtMs: this.startedAtMs,
        lastPollAtMs: status.lastPollAtMs,
        nowMs: this.now(),
        ...(this.healthToken === undefined ? {} : { token: this.healthToken }),
        url: base,
      });
    }
    if (method === 'GET' && url.pathname === '/api/config') {
      return this.json(response, 200, await this.configStore.load());
    }
    if (method === 'PUT' && url.pathname === '/api/config') {
      const config = await this.configStore.save(await readJson(request, this.maxJsonBytes, false));
      await this.sessions.configChanged?.(config);
      await this.audit({ timestampMs: this.now(), type: 'config-change', details: { dryRun: config.dryRun } });
      this.publish('config', config);
      return this.json(response, 200, config);
    }
    if (method === 'GET' && url.pathname === '/api/sessions') {
      return this.json(response, 200, { sessions: await this.sessions.list() });
    }
    const outputRoute = /^\/api\/sessions\/([^/]+)\/output$/u.exec(url.pathname);
    if (method === 'GET' && outputRoute !== null) {
      if (this.sessions.output === undefined) throw new HttpError(501, 'session output is not configured');
      const output = await this.sessions.output(safeDecode(outputRoute[1]));
      if (output === null) throw new HttpError(404, 'session not found');
      return this.json(response, 200, output);
    }
    if (method === 'GET' && url.pathname === '/api/audit') {
      const limit = parseLimit(url.searchParams.get('limit'));
      return this.json(response, 200, { events: await this.auditStore.list(limit) });
    }
    if (method === 'GET' && url.pathname === '/api/events') {
      return this.openEventStream(request, response);
    }
    if (method === 'POST' && url.pathname === '/api/watchdog/start') {
      await this.lifecycle.start?.();
      this.watchdogRunning = true;
      await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'watchdog-start' } });
      this.publish('health', { running: true, watchdogRunning: true });
      return this.json(response, 200, { ok: true, running: true, watchdogRunning: true });
    }
    if (method === 'POST' && url.pathname === '/api/watchdog/stop') {
      await this.lifecycle.stop?.();
      this.watchdogRunning = false;
      await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'watchdog-stop' } });
      this.publish('health', { running: false, watchdogRunning: false });
      return this.json(response, 200, { ok: true, running: false, watchdogRunning: false });
    }
    if (method === 'POST' && url.pathname === '/api/install') {
      if (this.lifecycle.install === undefined) throw new HttpError(501, 'installer is not configured');
      await this.lifecycle.install();
      await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'install' } });
      return this.json(response, 200, { ok: true });
    }
    if (method === 'GET' && url.pathname === '/api/startup') {
      if (this.lifecycle.startupStatus === undefined) throw new HttpError(501, 'startup task manager is not configured');
      return this.json(response, 200, await this.lifecycle.startupStatus());
    }
    if (method === 'GET' && url.pathname === '/api/claude-hook') {
      if (this.lifecycle.claudeHookStatus === undefined) throw new HttpError(501, 'Claude Hook manager is not configured');
      const [config, hookStatus] = await Promise.all([
        this.configStore.load(),
        this.lifecycle.claudeHookStatus(),
      ]);
      return this.json(response, 200, claudeHookStatus(config, hookStatus));
    }
    if (method === 'POST' && url.pathname === '/api/claude-hook/install') {
      if (this.lifecycle.installClaudeHook === undefined) throw new HttpError(501, 'Claude Hook installer is not configured');
      const hookStatus = await this.lifecycle.installClaudeHook();
      const status = claudeHookStatus(await this.configStore.load(), hookStatus);
      await this.auditClaudeHookAction('install', status);
      this.publish('claude-hook', status);
      return this.json(response, 200, status);
    }
    if (method === 'POST' && url.pathname === '/api/claude-hook/uninstall') {
      if (this.lifecycle.uninstallClaudeHook === undefined) throw new HttpError(501, 'Claude Hook uninstaller is not configured');
      const hookStatus = await this.lifecycle.uninstallClaudeHook();
      const status = claudeHookStatus(await this.configStore.load(), hookStatus);
      await this.auditClaudeHookAction('uninstall', status);
      this.publish('claude-hook', status);
      return this.json(response, 200, status);
    }
    if (method === 'POST' && url.pathname === '/api/claude-hook/disable') {
      if (this.lifecycle.disableClaudeHook === undefined) throw new HttpError(501, 'Claude Hook disable action is not configured');
      const hookStatus = await this.lifecycle.disableClaudeHook();
      const config = await this.configStore.update((current) => ({
        ...current,
        tools: {
          ...current.tools,
          claude: {
            ...current.tools.claude,
            stopHook: { ...current.tools.claude.stopHook, enabled: false },
          },
        },
      }));
      await this.sessions.configChanged?.(config);
      const status = claudeHookStatus(config, hookStatus);
      await this.auditClaudeHookAction('disable', status);
      this.publish('config', config);
      this.publish('claude-hook', status);
      return this.json(response, 200, status);
    }
    if (method === 'GET' && url.pathname === '/api/codex/profiles') {
      if (this.codexProfiles === undefined) throw new HttpError(501, 'Codex profile store is not configured');
      return this.json(response, 200, await this.codexProfiles.describe());
    }
    if (method === 'GET' && url.pathname === '/api/environment') {
      if (this.environment === undefined) throw new HttpError(501, 'environment check is not configured');
      return this.json(response, 200, await this.environment.report());
    }
    if (method === 'POST' && url.pathname === '/api/environment/refresh') {
      if (this.environment === undefined) throw new HttpError(501, 'environment check is not configured');
      const report = await this.environment.report({ refresh: true });
      await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'environment-refresh' } });
      this.publish('environment', report);
      return this.json(response, 200, report);
    }
    if (method === 'POST' && url.pathname === '/api/environment/upgrade') {
      if (this.upgrader === undefined) throw new HttpError(501, 'tool upgrader is not configured');
      const body = await readJson(request, this.maxJsonBytes, false) as { id?: unknown };
      if (typeof body.id !== 'string' || !isKnownToolId(body.id)) {
        throw new HttpError(400, 'id must name a supported tool');
      }
      const result = await this.upgrader.upgrade(body.id);
      await this.audit({
        timestampMs: this.now(),
        type: 'user-override',
        details: { action: 'environment-upgrade', tool: body.id, ok: result.ok },
      });
      if (!result.ok) {
        throw new HttpError(409, result.error ?? 'the install failed');
      }
      this.publish('environment-upgraded', result);
      return this.json(response, 200, result);
    }
    if (method === 'POST' && url.pathname === '/api/environment/upgrade-all') {
      if (this.upgrader === undefined) throw new HttpError(501, 'tool upgrader is not configured');
      const results = await this.upgrader.upgradeAll();
      await this.audit({
        timestampMs: this.now(),
        type: 'user-override',
        details: { action: 'environment-upgrade-all', succeeded: results.filter((result) => result.ok).length },
      });
      this.publish('environment-upgraded', results);
      return this.json(response, 200, { ok: results.every((result) => result.ok), results });
    }
    if (method === 'PUT' && url.pathname === '/api/codex/profiles') {
      if (this.codexProfiles === undefined) throw new HttpError(501, 'Codex profile store is not configured');
      const body = await readJson(request, this.maxJsonBytes, false) as { fields?: unknown };
      if (!Array.isArray(body.fields) || body.fields.length === 0) {
        throw new HttpError(400, 'fields must be a non-empty array');
      }
      const fields = body.fields.map((entry) => {
        if (typeof entry !== 'object' || entry === null) throw new HttpError(400, 'invalid profile field');
        const record = entry as { key?: unknown; value?: unknown };
        if (typeof record.key !== 'string') throw new HttpError(400, 'profile field key must be a string');
        if (record.value !== null && typeof record.value !== 'string') throw new HttpError(400, 'profile field value must be a string or null');
        return { key: record.key, value: record.value };
      });
      const outcome = await this.codexProfiles.apply(fields);
      await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'codex-profile-apply', keys: fields.map((field) => field.key).join(',') } });
      this.publish('config', { codexProfile: outcome.changes });
      return this.json(response, 200, { ok: true, changes: outcome.changes });
    }

    if (method === 'POST' && url.pathname === '/api/startup/install') {
      if (this.lifecycle.installStartup === undefined) throw new HttpError(501, 'startup task installer is not configured');
      await this.lifecycle.installStartup();
      await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'startup-install' } });
      this.publish('health', { startupInstalled: true });
      return this.json(response, 200, { ok: true, installed: true });
    }
    if (method === 'POST' && url.pathname === '/api/startup/uninstall') {
      if (this.lifecycle.uninstallStartup === undefined) throw new HttpError(501, 'startup task uninstaller is not configured');
      await this.lifecycle.uninstallStartup();
      await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'startup-uninstall' } });
      this.publish('health', { startupInstalled: false });
      return this.json(response, 200, { ok: true, installed: false });
    }
    if (method === 'POST' && url.pathname === '/api/uninstall') {
      if (this.lifecycle.uninstall === undefined) throw new HttpError(501, 'uninstaller is not configured');
      await this.lifecycle.uninstall();
      await this.audit({ timestampMs: this.now(), type: 'user-override', details: { action: 'uninstall' } });
      return this.json(response, 200, { ok: true });
    }

    const sessionRoute = /^\/api\/sessions\/([^/]+)\/(pause|resume|inject|focus)$/.exec(url.pathname);
    if (method === 'POST' && sessionRoute !== null) {
      const sessionId = safeDecode(sessionRoute[1]);
      const action = sessionRoute[2];
      if (action === 'focus') {
        if (this.sessions.focus === undefined) throw new HttpError(501, 'window focus is not configured');
        const result = await this.sessions.focus(sessionId);
        await this.audit({
          timestampMs: this.now(),
          type: 'user-override',
          sessionId,
          details: { action: 'focus', ok: result.ok, reason: result.reason ?? null },
        });
        if (!result.ok) throw new HttpError(409, result.reason ?? 'session window is unavailable');
        this.publish('sessions', { action: 'focus', sessionId });
        return this.json(response, 200, {
          ok: true,
          sessionId,
          focused: result.focused ?? true,
          ...(result.reason === undefined ? {} : { reason: result.reason }),
        });
      }
      if (action === 'pause' || action === 'resume') {
        const ok = await this.sessions[action](sessionId);
        if (!ok) throw new HttpError(404, 'session not found');
        await this.audit({ timestampMs: this.now(), type: 'user-override', sessionId, details: { action } });
        this.publish('sessions', { action, sessionId });
        return this.json(response, 200, { ok: true, sessionId, paused: action === 'pause' });
      }

      const body = await readJson(request, this.maxJsonBytes, true);
      const config = await this.configStore.load();
      const session = (await this.sessions.list()).find((entry) => entry.id === sessionId);
      if (session === undefined) throw new HttpError(404, 'session not found');
      const prompt = parsePrompt((body as Record<string, unknown>).prompt, session, config);
      if (config.dryRun) {
        const event = await this.audit({
          timestampMs: this.now(),
          type: 'skip',
          sessionId,
          tool: session.tool,
          prompt,
          details: { reason: 'dry-run', action: 'manual-inject' },
        });
        return this.json(response, 200, { ok: true, dryRun: true, prompt, sessionId, eventId: event.id });
      }
      const result = await this.sessions.inject(sessionId, prompt, false);
      if (!result.ok) throw new HttpError(409, result.error ?? 'session cannot accept input');
      const event = await this.audit({
        timestampMs: this.now(),
        type: 'injection',
        sessionId,
        tool: session.tool,
        prompt,
        details: { action: 'manual-inject' },
      });
      this.publish('sessions', { action: 'inject', sessionId });
      return this.json(response, 200, { ...result, eventId: event.id, prompt, dryRun: false });
    }

    if (method === 'GET' && !url.pathname.startsWith('/api/') && this.staticDirectory !== undefined) {
      if (await this.serveStatic(url.pathname, response)) return;
    }
    throw new HttpError(404, 'not found');
  }

  private openEventStream(request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    response.flushHeaders();
    const id = this.nextClientId++;
    this.clients.set(id, { id, response });
    response.write(`event: ready\ndata: ${JSON.stringify({ nowMs: this.now() })}\n\n`);
    request.once('close', () => this.clients.delete(id));
  }

  private openTerminalStream(request: IncomingMessage, response: ServerResponse, id: string, after: number): void {
    // Validate before sending headers; output and subscription setup are synchronous, so there is no gap.
    const initial = this.agents!.output(id, after);
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    response.flushHeaders();
    this.terminalStreams.add(response);
    let cursor = initial.offset;
    let blocked = false;
    const send = (output: typeof initial) => {
      blocked = !response.write(`id: ${output.offset}\nevent: output\ndata: ${JSON.stringify(output)}\n\n`);
      cursor = output.offset;
    };
    send(initial);
    const flush = () => {
      if (blocked || response.destroyed || response.writableEnded) return;
      try {
        const output = this.agents!.output(id, cursor);
        // State changes also use this event, even if the process produced no additional output.
        send(output);
      } catch { response.end(); }
    };
    const unsubscribe = this.agents!.subscribe(id, flush);
    response.on('drain', () => { blocked = false; flush(); });
    const heartbeat = setInterval(() => {
      if (!blocked) blocked = !response.write(': keep-alive\n\n');
    }, 15000);
    heartbeat.unref();
    response.once('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      this.terminalStreams.delete(response);
    });
  }

  private async audit(event: Omit<AuditEvent, 'id'>): Promise<AuditEvent> {
    const stored = await this.auditStore.append(event);
    this.publish('audit', stored);
    return stored;
  }

  private async auditClaudeHookAction(
    action: 'disable' | 'install' | 'uninstall',
    status: ClaudeHookStatus,
  ): Promise<void> {
    await this.audit({
      timestampMs: this.now(),
      type: 'user-override',
      tool: 'claude',
      details: {
        action: `claude-hook-${action}`,
        installed: status.installed,
        enabled: status.enabled,
        restartRequired: status.restartRequired,
        manualReviewRequired: status.manualReviewRequired,
      },
    });
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (origin === undefined) return false;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname.toLocaleLowerCase())) return false;
      return parsed.port === String(this.activePort);
    } catch {
      return false;
    }
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    if (response.headersSent || response.writableEnded) return;
    const encoded = JSON.stringify(body);
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(encoded),
      'cache-control': 'no-store',
    });
    response.end(encoded);
  }

  private handleError(response: ServerResponse, error: unknown): void {
    if (response.writableEnded) return;
    const status = error instanceof HttpError || error instanceof AgentSessionError || error instanceof CodexProfileStoreError || error instanceof RemoteControlError ? error.status : isValidationError(error) ? 400 : 500;
    const message = status >= 500 && !(error instanceof AgentSessionError) ? 'internal server error' : error instanceof Error ? error.message : 'bad request';
    this.json(response, status, { ok: false, error: message });
  }

  private setSecurityHeaders(response: ServerResponse): void {
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('x-frame-options', 'DENY');
    response.setHeader('referrer-policy', 'no-referrer');
    // Deliberately no 'unsafe-inline' for scripts: the one script that has to run before the bundle
    // (painting the saved theme) is a same-origin file instead — see apps/web/public/theme-boot.js.
    response.setHeader('content-security-policy', "default-src 'self'; frame-src http://127.0.0.1:48921; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'");
  }

  private async serveStatic(requestPath: string, response: ServerResponse): Promise<boolean> {
    const resolved = resolveStaticPath(this.staticDirectory!, requestPath);
    const relativePath = resolved.relativePath;
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(this.staticDirectory!);
    } catch {
      return false;
    }
    // The lexical check above cannot see symlinks. Resolve the real target, require it to stay
    // inside the real static root, and only then read that verified target.
    const verifiedFile = async (candidate: string): Promise<{ readonly filePath: string; readonly body: Buffer } | null> => {
      let target: string;
      try {
        target = await realpath(candidate);
      } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
      }
      if (!isPathWithinRoot(canonicalRoot, target)) throw new HttpError(403, 'invalid static path');
      if ((await stat(target)).isDirectory()) {
        target = await realpath(resolve(target, 'index.html'));
        if (!isPathWithinRoot(canonicalRoot, target)) throw new HttpError(403, 'invalid static path');
      }
      const body = await readFile(target);
      return { filePath: target, body };
    };
    let served: { readonly filePath: string; readonly body: Buffer } | null;
    try {
      served = await verifiedFile(resolved.filePath);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (!isMissingFile(error) || extname(relativePath) !== '') return false;
      served = null;
    }
    if (served === null) {
      if (extname(relativePath) !== '') return false;
      try {
        served = await verifiedFile(resolve(canonicalRoot, 'index.html'));
      } catch (error) {
        if (error instanceof HttpError) throw error;
        return false;
      }
      if (served === null) return false;
    }
    response.writeHead(200, { 'content-type': contentType(served.filePath), 'content-length': served.body.length });
    response.end(served.body);
    return true;
  }
}

function claudeHookStatus(
  config: WatchdogConfig,
  installation: ClaudeHookInstallationStatus,
): ClaudeHookStatus {
  return Object.freeze({
    installed: installation.installed,
    enabled: config.tools.claude.stopHook.enabled,
    restartRequired: installation.restartRequired,
    manualReviewRequired: installation.manualReviewRequired,
    ...(installation.lastError === undefined ? {} : { lastError: installation.lastError }),
  });
}

/**
 * Resolve a request path below the static directory.
 *
 * `path.relative(root, target)` returns an absolute path on Windows when `target` is on another
 * drive or is a UNC path, so checking only for a `..` prefix lets an encoded `%5C%5Cserver...` or
 * `..%5C` request escape the directory. Validate the decoded path itself (both separators, drive
 * and UNC prefixes, traversal segments, control characters) and the resolved relation to the root.
 */
function resolveStaticPath(
  rootDirectory: string,
  requestPath: string,
): { readonly relativePath: string; readonly filePath: string } {
  let relativePath: string;
  try {
    relativePath = requestPath === '/' ? 'index.html' : decodeURIComponent(requestPath.slice(1));
  } catch {
    throw new HttpError(403, 'invalid static path');
  }
  if (relativePath.length === 0 || /[\u0000-\u001f\u007f-\u009f]/u.test(relativePath)) {
    throw new HttpError(403, 'invalid static path');
  }
  const segments = relativePath.split(/[\\/]+/u);
  if (
    relativePath.startsWith('/') || relativePath.startsWith('\\') ||
    relativePath.includes(':') ||
    segments.includes('..')
  ) {
    throw new HttpError(403, 'invalid static path');
  }
  const filePath = resolve(rootDirectory, relativePath);
  const relativeResolved = relative(rootDirectory, filePath);
  if (
    relativeResolved === '..' ||
    relativeResolved.startsWith(`..${sep}`) ||
    relativeResolved.startsWith('../') ||
    relativeResolved.startsWith('..\\') ||
    isAbsolute(relativeResolved) ||
    relativeResolved.startsWith('/') ||
    relativeResolved.startsWith('\\') ||
    /^[A-Za-z]:/u.test(relativeResolved)
  ) {
    throw new HttpError(403, 'invalid static path');
  }
  return { relativePath, filePath };
}

/** True when `targetPath` (after realpath canonicalization) stays below `rootDirectory`. */
function isPathWithinRoot(rootDirectory: string, targetPath: string): boolean {
  const relation = relative(rootDirectory, targetPath);
  if (relation === '') return true;
  return relation !== '..' &&
    !relation.startsWith(`..${sep}`) &&
    !relation.startsWith('../') &&
    !relation.startsWith('..\\') &&
    !isAbsolute(relation) &&
    !relation.startsWith('/') &&
    !relation.startsWith('\\') &&
    !/^[A-Za-z]:/u.test(relation);
}

class HttpError extends Error {
  public readonly status: number;
  public constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(request: IncomingMessage, maxBytes: number, allowEmpty: boolean): Promise<unknown> {
  const contentType = request.headers['content-type'];
  const contentLength = Number(request.headers['content-length'] ?? 0);
  if (contentLength > maxBytes) {
    request.resume();
    throw new HttpError(413, 'JSON body is too large');
  }
  if (contentLength > 0 && (contentType === undefined || !contentType.toLocaleLowerCase().startsWith('application/json'))) {
    request.resume();
    throw new HttpError(415, 'content-type must be application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      tooLarge = true;
      continue;
    }
    chunks.push(buffer);
  }
  if (tooLarge) throw new HttpError(413, 'JSON body is too large');
  if (size === 0) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'JSON body is required');
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

function parsePrompt(value: unknown, session: SessionSnapshot, config: WatchdogConfig): string {
  if (value !== undefined) {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 4_096 || /[\r\n\0]/.test(value)) {
      throw new HttpError(400, 'prompt must be a non-empty single line of at most 4096 characters');
    }
    return value;
  }
  if (session.tool === 'codex') {
    return chooseCodexPrompt(session.goal, config.tools.codex);
  }
  if (session.tool === 'dsh') {
    return config.tools.dsh.normalPrompt;
  }
  return config.tools.claude.normalPrompt;
}

function parseLimit(value: string | null): number {
  if (value === null) return 500;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit <= 0 || limit > 2_000) throw new HttpError(400, 'limit must be between 1 and 2000');
  return limit;
}

function parseCursor(value: string | null): number {
  if (value === null) return 0;
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new HttpError(400, '输出游标必须是非负整数。');
  return Number(value);
}

function safeDecode(value: string): string {
  try {
    const result = decodeURIComponent(value);
    if (result.trim().length === 0 || result.includes('/')) throw new Error('invalid');
    return result;
  } catch {
    throw new HttpError(400, 'invalid session id');
  }
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const normalized = address.toLocaleLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

function isAddressInUse(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'EADDRINUSE');
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT');
}

function isValidationError(error: unknown): boolean {
  return error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError;
}

function contentType(path: string): string {
  switch (extname(path).toLocaleLowerCase()) {
    case '.html': return 'text/html; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.js': return 'text/javascript; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    default: return 'application/octet-stream';
  }
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolvePromise();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolvePromise, reject) => {
    server.close((error) => (error === undefined ? resolvePromise() : reject(error)));
    // A stalled request or browser preconnect must not keep desktop quit waiting.
    // Upgraded WebSockets are terminated separately before this helper is called.
    server.closeAllConnections();
  });
}
