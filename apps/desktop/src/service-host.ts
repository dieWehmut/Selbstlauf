import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';

export type DesktopPtyBackend = Pick<typeof import('node-pty'), 'spawn'> & { readonly native?: boolean };

/** Resolve native PTY from the Electron app, including app.asar.unpacked in an installed build. */
export function createDesktopPtyBackend(appRoot: string): DesktopPtyBackend {
  const requireFromApp = createRequire(join(resolve(appRoot), 'package.json'));
  let backend: DesktopPtyBackend | null = null;
  return { native: true, spawn: (file, args, options) => {
    backend ??= requireFromApp('node-pty') as DesktopPtyBackend;
    return backend.spawn(file, args, options);
  } };
}

import {
  isWatchdogProcessAlive,
  readWatchdogRecord,
  resolveStateDirectory,
  waitForHealth,
  waitForLegacyHealth,
  watchdogOrigin,
  type WatchdogRecord,
} from './service.js';

/** The bundled watchdog service and the web UI it serves for this launch. */
export interface BundledDistribution {
  readonly serviceEntry: string;
  readonly staticDirectory: string;
}

export interface ResolveDistributionOptions {
  /** Directory that contains the compiled desktop app (the apps/desktop root). */
  readonly appRoot: string;
  /** Electron resources directory; present only in a packaged build. */
  readonly resourcesPath?: string;
}

export const SERVICE_ENTRY_SEGMENTS = Object.freeze(['service-dist', 'src', 'index.js']);
export const STATIC_DIRECTORY_NAME = 'web-dist';

function normalizeOptionalPath(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : resolve(trimmed);
}

export function resolveBundledDistribution(options: ResolveDistributionOptions): BundledDistribution {
  const packagedResources = normalizeOptionalPath(options.resourcesPath);
  if (packagedResources !== null) {
    return {
      serviceEntry: join(packagedResources, ...SERVICE_ENTRY_SEGMENTS),
      staticDirectory: join(packagedResources, STATIC_DIRECTORY_NAME),
    };
  }
  const appRoot = resolve(options.appRoot);
  const repositoryRoot = resolve(appRoot, '..', '..');
  return {
    serviceEntry: join(repositoryRoot, 'apps', 'cli', 'dist', 'src', 'index.js'),
    staticDirectory: join(repositoryRoot, 'apps', 'web', 'dist'),
  };
}

/** Fail early with a path that names the missing artifact instead of opening an empty window. */
export function assertBundledDistribution(distribution: BundledDistribution): void {
  if (!existsSync(distribution.serviceEntry)) {
    throw new Error(
      `bundled watchdog service not found: ${distribution.serviceEntry}\nRun "npm --workspace apps/cli run build" before starting the desktop app.`,
    );
  }
  if (!existsSync(distribution.staticDirectory)) {
    throw new Error(
      `bundled web UI not found: ${distribution.staticDirectory}\nRun "npm --workspace apps/web run build" before starting the desktop app.`,
    );
  }
}

export interface WatchdogServiceHandle {
  readonly server: { url(): string };
  stop(): Promise<void>;
}

export interface WatchdogServiceOptions {
  readonly host?: string;
  readonly port?: number;
  readonly staticDirectory?: string;
  readonly ptyBackend?: DesktopPtyBackend;
  readonly agentWorkingDirectory?: string;
}

export interface WatchdogServiceModule {
  startWatchdogProcess(options?: WatchdogServiceOptions): Promise<WatchdogServiceHandle>;
}

export interface BundledServiceHost {
  readonly origin: string;
  readonly pid: number;
  /** True when an already-running service was adopted instead of started. */
  readonly reused: boolean;
  stop(): Promise<void>;
}

export interface StartBundledServiceOptions extends ResolveDistributionOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly port?: number;
  readonly loadServiceModule?: (entry: string) => Promise<WatchdogServiceModule>;
  readonly probeHealth?: (origin: string, token: string) => Promise<boolean>;
  /** Test seam for the pre-token health probe used when adopting a legacy record. */
  readonly probeLegacyHealth?: (origin: string) => Promise<boolean>;
  readonly ptyBackend?: DesktopPtyBackend;
}

const SERVICE_MODULE = 'startWatchdogProcess';

export async function loadWatchdogServiceModule(entry: string): Promise<WatchdogServiceModule> {
  const imported = (await import(pathToFileURL(entry).href)) as Partial<WatchdogServiceModule>;
  if (typeof imported[SERVICE_MODULE] !== 'function') {
    throw new Error(`bundled watchdog service does not export ${SERVICE_MODULE}: ${entry}`);
  }
  return imported as WatchdogServiceModule;
}

async function readExistingRecord(environment: NodeJS.ProcessEnv): Promise<WatchdogRecord | null> {
  try {
    return await readWatchdogRecord(resolveStateDirectory(environment));
  } catch {
    return null;
  }
}

export async function startBundledService(
  options: StartBundledServiceOptions,
): Promise<BundledServiceHost> {
  const environment = options.environment ?? process.env;
  const probeHealth = options.probeHealth ?? ((origin: string, token: string) => waitForHealth(origin, { token }));
  const probeLegacyHealth = options.probeLegacyHealth ?? (options.probeHealth === undefined
    ? (origin: string) => waitForLegacyHealth(origin)
    : async (origin: string) => {
      // A caller-supplied probe may be a test double for adoption; otherwise
      // fall back to the real pre-token contract with a bounded wait.
      if (await options.probeHealth!(origin, '').catch(() => false)) return true;
      return await waitForLegacyHealth(origin, { timeoutMs: 2_000 });
    });
  const distribution = resolveBundledDistribution(options);
  assertBundledDistribution(distribution);

  const existing = await readExistingRecord(environment);
  if (existing !== null) {
    const origin = watchdogOrigin(existing.port);
    const healthy = existing.token === null
      ? isWatchdogProcessAlive(existing.pid) && await probeLegacyHealth(origin)
      : await probeHealth(origin, existing.token);
    if (healthy) {
      return { origin, pid: existing.pid, reused: true, stop: async () => undefined };
    }
    // An idle or starting service can miss a probe. Only the watchdog can
    // establish that the recorded owner exited and claim its record safely.
  }

  const loadServiceModule = options.loadServiceModule ?? loadWatchdogServiceModule;
  const serviceModule = await loadServiceModule(distribution.serviceEntry);
  const handle = await serviceModule.startWatchdogProcess({
    host: '127.0.0.1',
    ...(options.port === undefined ? {} : { port: options.port }),
    staticDirectory: distribution.staticDirectory,
    ptyBackend: options.ptyBackend ?? createDesktopPtyBackend(options.appRoot),
    agentWorkingDirectory: process.platform === 'win32' ? environment.USERPROFILE ?? homedir() : environment.HOME ?? homedir(),
  });
  return {
    origin: handle.server.url(),
    pid: process.pid,
    reused: false,
    stop: () => handle.stop(),
  };
}

