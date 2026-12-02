import { AGENT_REGISTRY, agentInstallCommand } from '../agents/registry.js';

// Pages shares this data without a Node runtime; its commands are manual samples.
const catalogPlatform = typeof process === 'undefined' ? 'linux' : process.platform;

/** CLI-only view of the shared registry; desktop and extension installers remain publisher links. */
export interface AgentCatalogEntry {
  readonly id: string;
  readonly label: string;
  /** Empty for tools distributed outside npm (Hermes). */
  readonly packageName: string;
  readonly executable: string;
  readonly installCommand: string;
  readonly installUrl?: string;
  readonly installArgs: readonly string[];
  readonly updateSource: 'npm' | 'none';
}

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = Object.freeze(
  AGENT_REGISTRY.filter((entry) => entry.kind === 'cli').map((entry) => Object.freeze({
    id: entry.id,
    label: entry.label,
    packageName: entry.packageName ?? '',
    executable: entry.command!,
    installCommand: agentInstallCommand(entry, catalogPlatform)!,
    installUrl: entry.installUrl,
    installArgs: entry.installArgs ?? [],
    updateSource: entry.packageName === undefined ? 'none' as const : 'npm' as const,
  })),
);

interface ParsedVersion {
  readonly core: readonly string[];
  readonly prerelease: readonly string[] | null;
}

const VERSION_PATTERN = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const NUMERIC_IDENTIFIER_PATTERN = /^\d+$/u;

/** Parse dotted release segments plus an optional SemVer prerelease suffix. */
function parseVersion(value: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(value.trim());
  if (match === null) return null;
  return {
    core: match[1].split('.'),
    prerelease: match[2]?.split('.') ?? null,
  };
}

/** Compare numeric identifiers without losing precision for large date components. */
function compareNumericIdentifiers(left: string, right: string): number {
  const a = left.replace(/^0+/u, '') || '0';
  const b = right.replace(/^0+/u, '') || '0';
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a === b ? 0 : (a < b ? -1 : 1);
}

function comparePrerelease(left: readonly string[] | null, right: readonly string[] | null): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;

  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === b) continue;
    const aNumeric = NUMERIC_IDENTIFIER_PATTERN.test(a);
    const bNumeric = NUMERIC_IDENTIFIER_PATTERN.test(b);
    if (aNumeric && bNumeric) return compareNumericIdentifiers(a, b);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return left.length === right.length ? 0 : (left.length < right.length ? -1 : 1);
}

/**
 * Compare dotted versions numerically, including SemVer prerelease ordering.
 *
 * A plain string compare would order `2.1.9` after `2.1.10`, and date-style
 * versions such as OpenClaw's `2026.3.28` depend on numeric ordering too.
 * Prerelease builds such as DSH's `0.2.2-rc.5` compare below the matching
 * release and order their numeric identifiers numerically. Returns -1, 0, or 1;
 * invalid input compares as equal so callers can fail closed instead of
 * reporting a bogus upgrade.
 */
export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return 0;
  const length = Math.max(a.core.length, b.core.length);
  for (let index = 0; index < length; index += 1) {
    const difference = compareNumericIdentifiers(a.core[index] ?? '0', b.core[index] ?? '0');
    if (difference !== 0) return difference;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

export type ToolState = 'current' | 'outdated' | 'missing' | 'unknown';

export interface ToolVersionInput {
  readonly installed: string | null;
  readonly latest: string | null;
}

/**
 * Decide what the panel says about one tool.
 *
 * `unknown` is deliberately distinct from `current`: when the published
 * version could not be read (offline, registry error) the panel must not claim
 * the install is up to date, and it must not offer an upgrade either.
 */
export function decideToolState(input: ToolVersionInput): ToolState {
  if (input.installed === null) return 'missing';
  if (parseVersion(input.installed) === null
    || input.latest === null || parseVersion(input.latest) === null) return 'unknown';
  return compareVersions(input.installed, input.latest) < 0 ? 'outdated' : 'current';
}
