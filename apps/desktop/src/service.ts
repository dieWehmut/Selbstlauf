import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface WatchdogRecord {
  readonly pid: number;
  readonly port: string;
  readonly entryPath: string;
  /**
   * Random per-start secret written by the watchdog and echoed on `/api/health`.
   * `null` for a legacy pre-token record: it may only be adopted while its
   * recorded watchdog PID is alive and `/api/health` matches the pre-token
   * identity contract.
   */
  readonly token: string | null;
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
  const rawToken = record.token;
  if (!Number.isInteger(pid) || pid <= 0 || !/^\d{2,5}$/u.test(port)) return null;
  // A missing token is a pre-hardening legacy record. It is returned as
  // `token: null` so callers can try the stricter legacy adoption path rather
  // than ignoring a live watchdog and colliding with its reserved PID record.
  let token: string | null = null;
  if (rawToken !== undefined) {
    if (typeof rawToken !== 'string' || rawToken.length === 0 || rawToken.length > 256
      || /[\s\u0000-\u001f\u007f]/u.test(rawToken)) {
      return null;
    }
    token = rawToken;
  }
  return {
    pid,
    port,
    entryPath: typeof record.entryPath === 'string' ? record.entryPath : '',
    token,
  };
}

/**
 * Signal 0 only checks that the recorded PID exists. Permission errors count
 * as alive; only ESRCH proves the process is gone. A live PID is what makes a
 * tokenless legacy record safe enough to probe against the pre-token contract.
 */
export function isWatchdogProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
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

function isWatchdogHealthPayload(value: unknown, origin: string): value is Record<string, unknown> {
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

export function isWatchdogHealth(value: unknown, origin: string, token: string): value is WatchdogHealth {
  if (typeof token !== 'string' || token.length === 0) return false;
  if (!isWatchdogHealthPayload(value, origin)) return false;
  return typeof value.token === 'string' && value.token === token;
}

/** The `/api/health` shape served by watchdogs released before per-start tokens. */
export type LegacyWatchdogHealth = Omit<WatchdogHealth, 'token'>;

/**
 * The pre-token identity contract. A tokenless record cannot authenticate a
 * token-bearing listener, so legacy health must not contain a `token` field at
 * all; the caller separately requires the recorded PID to still be alive.
 */
export function isLegacyWatchdogHealth(value: unknown, origin: string): value is LegacyWatchdogHealth {
  if (!isWatchdogHealthPayload(value, origin)) return false;
  return value.token === undefined;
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

type WatchdogHealthValidator = (value: unknown, origin: string) => boolean;

async function probeWatchdogHealth(
  origin: string,
  validate: WatchdogHealthValidator,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<boolean> {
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
    return validate(payload, origin);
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

export type LegacyWaitForHealthOptions = Omit<WaitForHealthOptions, 'token'>;

async function waitForHealthWith(
  origin: string,
  options: LegacyWaitForHealthOptions,
  validate: WatchdogHealthValidator,
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 250;
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    const probeTimeoutMs = Math.max(1, Math.min(MAX_HEALTH_PROBE_MS, remainingMs));
    if (await probeWatchdogHealth(origin, validate, fetchImpl, probeTimeoutMs)) return true;
    const remainingAfterProbe = deadline - Date.now();
    if (remainingAfterProbe <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remainingAfterProbe)));
  }
}

export async function waitForHealth(
  origin: string,
  options: WaitForHealthOptions,
): Promise<boolean> {
  const token = options.token;
  if (token.length === 0) return false;
  return waitForHealthWith(origin, options, (value, target) => isWatchdogHealth(value, target, token));
}

/**
 * Wait for a pre-token watchdog's `/api/health`. Only use this after proving
 * that the tokenless record's PID is alive; a token-bearing response is not a
 * legacy match and is refused.
 */
export async function waitForLegacyHealth(
  origin: string,
  options: LegacyWaitForHealthOptions = {},
): Promise<boolean> {
  return waitForHealthWith(origin, options, isLegacyWatchdogHealth);
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT');
}
