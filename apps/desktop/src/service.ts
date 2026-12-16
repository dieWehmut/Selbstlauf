import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface WatchdogRecord {
  readonly pid: number;
  readonly port: string;
  readonly entryPath: string;
  /** Random per-start secret written by the watchdog and echoed on `/api/health`. */
  readonly token: string;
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
  const token = record.token;
  if (!Number.isInteger(pid) || pid <= 0 || !/^\d{2,5}$/u.test(port)) return null;
  // A record without a usable token cannot prove who owns the recorded port, so it is ignored.
  if (typeof token !== 'string' || token.length === 0 || token.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(token)) {
    return null;
  }
  return {
    pid,
    port,
    entryPath: typeof record.entryPath === 'string' ? record.entryPath : '',
    token,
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
 * loopback origin it serves and the random per-start token written into the
 * watchdog's PID record. A stale record pointing at another server (even one
 * replaying the rest of the health JSON) fails this check and the caller starts
 * its own service (or refuses to open a window) instead.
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
  readonly token: string;
  readonly url: string;
}

export function isWatchdogHealth(value: unknown, origin: string, token: string): value is WatchdogHealth {
  if (typeof token !== 'string' || token.length === 0) return false;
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
  if (typeof health.token !== 'string' || health.token !== token) return false;
  return health.url === origin;
}

function hasJsonContentType(response: { readonly headers: { get(name: string): string | null } }): boolean {
  const contentType = response.headers.get('content-type');
  if (contentType === null) return false;
  return (contentType.split(';', 1)[0] ?? '').trim().toLowerCase() === 'application/json';
}

/** Upper bound for one health probe, also clipped to the caller's remaining deadline. */
const MAX_HEALTH_PROBE_MS = 2_000;
/** The real health payload is a few hundred bytes; anything larger is not trusted or buffered. */
const MAX_HEALTH_RESPONSE_BYTES = 64 * 1_024;

async function readBoundedBody(response: Response, maxBytes: number): Promise<string | null> {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream is already closed or errored; nothing left to unlock.
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))).toString('utf8');
}

async function probeWatchdogHealth(
  origin: string,
  token: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<boolean> {
  if (token.length === 0) return false;
  try {
    // A stale port held by a hanging listener must not outlive the caller's deadline:
    // abort the request (and its body read) when the per-probe budget expires.
    const response = await fetchImpl(`${origin}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || !hasJsonContentType(response)) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const text = await readBoundedBody(response, MAX_HEALTH_RESPONSE_BYTES);
    if (text === null) return false;
    const payload = JSON.parse(text) as unknown;
    return isWatchdogHealth(payload, origin, token);
  } catch {
    return false;
  }
}

export interface WaitForHealthOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** Token from the watchdog PID record; a response without this exact token is not the watchdog. */
  readonly token: string;
}

export async function waitForHealth(
  origin: string,
  options: WaitForHealthOptions,
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 250;
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = options.token;
  if (token.length === 0) return false;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    const probeTimeoutMs = Math.max(1, Math.min(MAX_HEALTH_PROBE_MS, remainingMs));
    if (await probeWatchdogHealth(origin, token, fetchImpl, probeTimeoutMs)) return true;
    const remainingAfterProbe = deadline - Date.now();
    if (remainingAfterProbe <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remainingAfterProbe)));
  }
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT');
}
