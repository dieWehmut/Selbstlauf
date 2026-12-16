import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface WatchdogRecord {
  readonly pid: number;
  readonly port: string;
  readonly entryPath: string;
}

export function resolveStateDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  const localAppData = environment.LOCALAPPDATA?.trim();
  const stateRoot = localAppData && localAppData.length > 0
    ? localAppData
    : environment.XDG_STATE_HOME?.trim() || join(homedir(), '.local', 'state');
  return join(stateRoot, 'ai-cli-bypass', 'continuation');
}

export async function readWatchdogRecord(stateDirectory: string): Promise<WatchdogRecord | null> {
  let text: string;
  try {
    text = await readFile(join(stateDirectory, 'watchdog.pid.json'), 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const pid = Number(record.pid);
  const port = String(record.port ?? '');
  if (!Number.isInteger(pid) || pid <= 0 || !/^\d{2,5}$/u.test(port)) return null;
  return {
    pid,
    port,
    entryPath: typeof record.entryPath === 'string' ? record.entryPath : '',
  };
}

export function watchdogOrigin(port: string | number): string {
  return `http://127.0.0.1:${String(port)}`;
}

/**
 * The watchdog's `/api/health` identity contract.
 *
 * A probe must not treat an arbitrary local HTTP server that happens to answer
 * 2xx on the recorded port as the bundled service: the window it opens carries
 * the preload bridge, so a wrong origin would be handed desktop capabilities.
 * These are the fields the bundled service always reports, including the exact
 * loopback origin it serves. A stale record pointing at another server fails
 * this check and the caller starts its own service (or refuses to open a
 * window) instead.
 */
export interface WatchdogHealth {
  readonly ok: true;
  readonly running: boolean;
  readonly watchdogRunning: boolean;
  readonly dryRun: boolean;
  readonly loopbackOnly: true;
  readonly startedAtMs: number;
  readonly lastPollAtMs: number | null;
  readonly nowMs: number;
  readonly url: string;
}

export function isWatchdogHealth(value: unknown, origin: string): value is WatchdogHealth {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const health = value as Record<string, unknown>;
  if (health.ok !== true || health.loopbackOnly !== true) return false;
  if (typeof health.running !== 'boolean' || typeof health.watchdogRunning !== 'boolean') return false;
  if (health.running !== health.watchdogRunning) return false;
  if (typeof health.dryRun !== 'boolean') return false;
  if (typeof health.startedAtMs !== 'number' || !Number.isFinite(health.startedAtMs) || health.startedAtMs <= 0) return false;
  if (typeof health.nowMs !== 'number' || !Number.isFinite(health.nowMs) || health.nowMs <= 0) return false;
  if (health.lastPollAtMs !== null
    && (typeof health.lastPollAtMs !== 'number' || !Number.isFinite(health.lastPollAtMs))) return false;
  return health.url === origin;
}

function hasJsonContentType(response: { readonly headers: { get(name: string): string | null } }): boolean {
  const contentType = response.headers.get('content-type');
  if (contentType === null) return false;
  return (contentType.split(';', 1)[0] ?? '').trim().toLowerCase() === 'application/json';
}

async function probeWatchdogHealth(origin: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(`${origin}/api/health`);
    if (!response.ok || !hasJsonContentType(response)) return false;
    const payload = (await response.json()) as unknown;
    return isWatchdogHealth(payload, origin);
  } catch {
    return false;
  }
}

export async function waitForHealth(
  origin: string,
  options: { readonly timeoutMs?: number; readonly intervalMs?: number; readonly fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 250;
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeWatchdogHealth(origin, fetchImpl)) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT');
}
