import { defineConfig } from '@playwright/test';

/**
 * Two servers, because the app has two ways to reach its data.
 *
 * The **demo** server sets `VITE_STATIC_DEMO`, so the bundle uses the in-memory demo API and never
 * touches the network. That is what most specs want: deterministic data, no service to run.
 *
 * The **live** server leaves it unset, so the bundle uses the real HTTP client. That is the only way
 * to exercise anything about the *transport* — an outage, a rejected poll, a recovery, or the state
 * the app starts in when no service is running at all, which is the first screen of every launch.
 *
 * It matters because the demo server was the only one for a long time, and every request-based claim
 * in the suite was therefore untested. `service-outage.spec.ts` intercepted the API and aborted it to
 * kill the service; the app never made the request. Measured with the demo server: **0** API
 * requests (the only URLs containing `/api/` were Vite serving `src/api/*.ts` modules).
 */
function readPort(variable: string, fallback: number) {
  const value = process.env[variable]?.trim();
  if (!value) return fallback;

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${variable} must be an integer between 1 and 65535`);
  }
  return port;
}

const serverHost = process.env.PLAYWRIGHT_SERVER_HOST?.trim() || '127.0.0.1';
const demoPort = readPort('PLAYWRIGHT_DEMO_PORT', 4174);
const livePort = readPort('PLAYWRIGHT_LIVE_PORT', 4175);
if (demoPort === livePort) throw new Error('Demo and live servers must use different ports');

const demoURL = `http://${serverHost}:${demoPort}`;
const liveURL = `http://${serverHost}:${livePort}`;

/** Specs that need the real client, and so run on the live server. */
const liveSpecs = /(service-outage|no-service|phone-pairing|extreme-content|scale|monitor-tools)\.spec\.ts$/u;

/** The live server must not inherit the demo switch from the shell that started the run. */
const liveEnv = { ...process.env };
delete liveEnv.VITE_STATIC_DEMO;

// This suite is visual and spawns two Vite servers plus Chromium contexts. On a
// high-core, low-memory WSL host even two workers starved animation-heavy pages
// while other local verification ran, producing 30-second timeouts. Keep the
// default within a predictable memory budget; callers can opt into more workers.
const configuredWorkers = Number(process.env.PLAYWRIGHT_WORKERS ?? 1);
const workers = Number.isSafeInteger(configuredWorkers) && configuredWorkers > 0 ? configuredWorkers : 1;

export default defineConfig({
  testDir: './test/browser',
  workers,
  outputDir: './test-results',
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  projects: [
    { name: 'demo', testIgnore: liveSpecs, metadata: { liveURL }, use: { baseURL: demoURL } },
    { name: 'live-api', testMatch: liveSpecs, metadata: { liveURL }, use: { baseURL: liveURL } },
  ],
  use: {
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: `npm run dev -- --host ${serverHost} --port ${demoPort} --strictPort`,
      url: demoURL,
      reuseExistingServer: !process.env.CI,
      env: {
        ...process.env,
        VITE_STATIC_DEMO: 'true',
      },
    },
    {
      command: `npm run dev -- --host ${serverHost} --port ${livePort} --strictPort`,
      url: liveURL,
      reuseExistingServer: !process.env.CI,
      env: liveEnv,
    },
  ],
});
