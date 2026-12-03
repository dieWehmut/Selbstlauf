import { AGENT_CATALOG, type AgentCatalogEntry } from './catalog.js';
import type { EnvironmentCheck, EnvironmentReport } from './environment-check.js';
import { runNpmCommand } from './npm-runtime.js';

/**
 * Install and upgrade the agent CLIs the panel reports on.
 *
 * This is the one place the watchdog mutates the machine outside its own state
 * directory, so the rules are deliberately narrow:
 *
 *  - Only catalog ids are accepted. The id is looked up in the catalog and the
 *    command is built from the catalog entry, so a caller can never hand an
 *    arbitrary package name or extra npm argument to the runner.
 *  - Installs run one at a time. Concurrent global npm installs fight over the
 *    same prefix and can leave a half-written tree behind.
 *  - The scan is refreshed afterwards so the panel shows what actually
 *    happened rather than what was requested.
 */

export interface UpgradeResult {
  readonly id: string;
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
}

export interface ToolUpgraderOptions {
  /** Runs the npm CLI with the given arguments; overridable for tests. */
  readonly runNpm?: (args: readonly string[]) => Promise<string>;
  /** Reads the npm CLI version so version-gated install options remain compatible. */
  readonly readNpmVersion?: () => Promise<string>;
  /** The environment check whose scan is refreshed after an install. */
  readonly check?: EnvironmentCheck;
  /** Supplies the current report for upgradeAll; overridable for tests. */
  readonly report?: () => Promise<EnvironmentReport>;
}

/** True when the id names a catalog entry, ignoring anything else. */
export function isKnownToolId(id: string): boolean {
  return AGENT_CATALOG.some((entry) => entry.id === id);
}

function findEntry(id: string): AgentCatalogEntry | undefined {
  return AGENT_CATALOG.find((entry) => entry.id === id);
}

/**
 * Turn a catalog install command into an argv array.
 *
 * The catalog is authored as display text (`npm i -g <package>@latest`), so the
 * arguments are derived from the parsed command rather than by handing the whole
 * string to a shell interpreter.
 */
export function installArguments(entry: AgentCatalogEntry, npmVersion?: string): readonly string[] {
  if (entry.updateSource !== 'npm' || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu.test(entry.packageName)
    || entry.installArgs.some((argument) => !['--ignore-scripts', '--allow-scripts=openclaw'].includes(argument))) {
    throw new TypeError(`catalog entry is not an npm installer: ${entry.id}`);
  }
  const installArgs = entry.installArgs.filter((argument) => {
    if (argument !== '--allow-scripts=openclaw' || npmVersion === undefined) return true;
    const version = parseNpmVersion(npmVersion);
    if (version === null) throw new TypeError('npm returned an invalid version');
    return version.major > 11 || (version.major === 11 && version.minor >= 16);
  });
  return ['i', '-g', `${entry.packageName}@latest`, ...installArgs];
}

function parseNpmVersion(version: string): { readonly major: number; readonly minor: number } | null {
  const match = /^v?(\d+)\.(\d+)(?:\.|$)/u.exec(version.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return Number.isSafeInteger(major) && Number.isSafeInteger(minor) ? { major, minor } : null;
}

export class ToolUpgrader {
  private readonly runNpm: (args: readonly string[]) => Promise<string>;
  private readonly readNpmVersion: () => Promise<string>;
  private readonly check?: EnvironmentCheck;
  private readonly reportFn?: () => Promise<EnvironmentReport>;
  /** Tail of the install queue; serializes every install on one promise chain. */
  private queue: Promise<unknown> = Promise.resolve();

  public constructor(options: ToolUpgraderOptions = {}) {
    this.runNpm = options.runNpm ?? defaultRunNpm;
    this.readNpmVersion = options.readNpmVersion ?? defaultReadNpmVersion;
    this.check = options.check;
    this.reportFn = options.report;
  }

  /** Install or upgrade one catalog tool. */
  public async upgrade(id: string): Promise<UpgradeResult> {
    const entry = findEntry(id);
    if (entry === undefined) {
      return { id, ok: false, error: `unknown tool: ${id}` };
    }
    if (entry.updateSource !== 'npm') {
      return { id, ok: false, error: `Use the official installation guide: ${entry.installUrl}` };
    }

    const run = async (): Promise<UpgradeResult> => {
      try {
        const npmVersion = entry.installArgs.includes('--allow-scripts=openclaw') ? await this.readNpmVersion() : undefined;
        const output = await this.runNpm(installArguments(entry, npmVersion));
        await this.refresh();
        return { id, ok: true, output: output.trim() };
      } catch (error) {
        return { id, ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    };

    // Chain onto the tail so a second install waits for the first to finish even
    // when it is requested while one is already running.
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /**
   * Upgrade every tool the report marks outdated.
   *
   * Tools that are not installed are skipped rather than installed, because a
   * bulk action must not add software the person never had.
   */
  public async upgradeAll(): Promise<UpgradeResult[]> {
    const report = await (this.reportFn ?? (async () => {
      if (this.check === undefined) throw new TypeError('no environment check is configured');
      return this.check.report();
    }))();

    const results: UpgradeResult[] = [];
    for (const tool of report.tools) {
      if (tool.state !== 'outdated') continue;
      results.push(await this.upgrade(tool.id));
    }
    return results;
  }

  private async refresh(): Promise<void> {
    // A failed refresh must not turn a successful install into a failure.
    await this.check?.report({ refresh: true }).catch(() => undefined);
  }
}

function defaultRunNpm(args: readonly string[]): Promise<string> {
  // A global install downloads and links the whole tree.
  return runNpmCommand(args, 600_000);
}

function defaultReadNpmVersion(): Promise<string> {
  return runNpmCommand(['--version'], 30_000);
}
