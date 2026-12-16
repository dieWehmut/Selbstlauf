/**
 * Static file serving from the bundled WebUI directory.
 *
 * This is the code path that serves the entire renderer, and it was entirely
 * uncovered: no test ever passed a `staticDirectory`, so neither its routing (a
 * deep link falling back to `index.html`) nor its directory-escape guard had ever
 * run. The guard is security-relevant — the service is reachable from any process on
 * loopback — so it is tested here with real attack strings rather than by reading it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WatchdogHttpServer } from '../src/server/http-server.js';
import { ConfigStore } from '../src/store/config-store.js';
import { AuditStore } from '../src/store/audit-store.js';

/** A static directory with an index, an asset and a nested route directory. */
async function startStaticServer() {
  const root = await mkdtemp(join(tmpdir(), 'watchdog-static-'));
  const webRoot = join(root, 'web-dist');
  await mkdir(join(webRoot, 'assets'), { recursive: true });
  await mkdir(join(webRoot, 'deep'), { recursive: true });
  await writeFile(join(webRoot, 'index.html'), '<!doctype html><title>shell</title>', 'utf8');
  await writeFile(join(webRoot, 'assets', 'app.js'), 'export const x = 1;', 'utf8');
  await writeFile(join(webRoot, 'assets', 'hello world.txt'), 'static text', 'utf8');
  await writeFile(join(webRoot, 'deep', 'index.html'), '<!doctype html><title>deep</title>', 'utf8');
  // A file outside the served directory: the traversal tests must never reach it.
  await writeFile(join(root, 'secret.txt'), 'do not serve this', 'utf8');

  const service = new WatchdogHttpServer({
    configStore: new ConfigStore(join(root, 'config.json')),
    auditStore: new AuditStore(join(root, 'audit.jsonl')),
    sessions: { list: () => [], pause: async () => true, resume: async () => true, inject: async () => ({ ok: true }) },
    port: 0,
    staticDirectory: webRoot,
  });
  await service.start();
  return { service, base: service.url(), webRoot, root };
}

/** Send the request target verbatim; fetch/URL would normalise dot segments before the server sees them. */
function rawGet(base: string, rawPath: string): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolvePromise, rejectPromise) => {
    const request = httpRequest({
      hostname: url.hostname,
      port: Number(url.port),
      path: rawPath,
      method: 'GET',
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      response.on('end', () => resolvePromise({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', rejectPromise);
    request.end();
  });
}

test('serves the shell at the root and a real asset with its content type', async (t) => {
  const { service, base } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type') ?? '', /text\/html/u);
  assert.match(await index.text(), /<title>shell<\/title>/u);

  const asset = await fetch(`${base}/assets/app.js`);
  assert.equal(asset.status, 200);
  // A wrong content type would make the browser refuse to execute the bundle.
  assert.match(asset.headers.get('content-type') ?? '', /javascript/u);
  assert.match(await asset.text(), /export const x = 1;/u);
});

test('serves a nested directory index and falls back to the shell for a deep link', async (t) => {
  const { service, base } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  // A real directory with its own index is served as that index.
  const deep = await fetch(`${base}/deep`);
  assert.equal(deep.status, 200);
  assert.match(await deep.text(), /<title>deep<\/title>/u);

  // A client-side route that has no file falls back to the shell, otherwise a
  // refresh on a settings deep link would show a 404 instead of the app.
  const route = await fetch(`${base}/settings/appearance`);
  assert.equal(route.status, 200);
  assert.match(await route.text(), /<title>shell<\/title>/u);
});

test('a missing file with an extension is not answered with the shell', async (t) => {
  const { service, base } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  // Falling back to HTML for a missing script would make the browser parse the
  // shell as JavaScript and fail with a confusing syntax error.
  const missing = await fetch(`${base}/assets/missing.js`);
  assert.notEqual(missing.status, 200);
  assert.doesNotMatch(await missing.text(), /<title>shell<\/title>/u);
});

test('refuses to serve anything outside the static directory', async (t) => {
  const { service, base } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  const attacks = [
    '/../secret.txt',
    '/../../secret.txt',
    '/assets/../../secret.txt',
    '/..%2fsecret.txt',
    '/%2e%2e/secret.txt',
    '/%2e%2e%2fsecret.txt',
    '/....//secret.txt',
    '/deep/../../secret.txt',
  ];

  for (const attack of attacks) {
    const response = await fetch(`${base}${attack}`, { redirect: 'manual' });
    const body = await response.text();
    assert.ok(
      response.status === 403 || response.status === 404,
      `${attack} must be refused, got ${response.status}`,
    );
    assert.doesNotMatch(body, /do not serve this/u, `${attack} leaked a file outside the static directory`);
  }
});

test('does not serve the shell for an encoded traversal', async (t) => {
  const { service, base } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  // The shell fallback must not become a way to confirm the directory layout: an
  // encoded traversal is a request for a missing file, so it is refused outright.
  const response = await fetch(`${base}/%2e%2e%2fsecret.txt`, { redirect: 'manual' });
  assert.doesNotMatch(await response.text(), /do not serve this/u);
});

test('leaves the API routes alone when a static directory is configured', async (t) => {
  const { service, base } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  // The static handler runs for any non-/api path, so it must never shadow the API.
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  const payload = (await health.json()) as { ok?: boolean };
  assert.equal(typeof payload.ok, 'boolean');
});

test('refuses encoded Windows absolute, UNC, traversal, and control-character paths', async (t) => {
  const { service, base } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  // On Windows path.resolve(root, '\\\\server\\share\\...') produces a UNC path and
  // path.relative() returns that absolute path instead of a '..'-prefixed relative one,
  // which used to pass the escape check. Cover both separator spellings and case variants.
  const attacks = [
    '/%5C%5Cserver%5Cshare%5Csecret.txt',
    '/%5c%5cserver%5cshare%5csecret.txt',
    '/%5C%5C%3F%5CC:%5CWindows%5Cwin.ini',
    '/%5C%5C.%5CPhysicalDrive0',
    '/..%5csecret.txt',
    '/..%5Csecret.txt',
    '/%2e%2e%5csecret.txt',
    '/%2E%2E%5C%2E%2E%5Csecret.txt',
    '/assets%5c..%5c..%5csecret.txt',
    '/..%2fsecret.txt',
    '/assets%2f..%2f..%2fsecret.txt',
    '/%2fetc%2fpasswd',
    '/C:%5CWindows%5Cwin.ini',
    '/c:%2fWindows%2fwin.ini',
    '/C:secret.txt',
    '/%00',
    '/assets%00/app.js',
    '/assets%0aapp.js',
    '/assets%7fapp.js',
  ];

  for (const attack of attacks) {
    const response = await rawGet(base, attack);
    assert.equal(response.status, 403, `${attack} must be refused with 403, got ${response.status}`);
    assert.doesNotMatch(response.body, /do not serve this/u, `${attack} leaked a file outside the static directory`);
  }
});

test('still serves normal relative paths and deep links over raw requests', async (t) => {
  const { service, base } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  const root = await rawGet(base, '/');
  assert.equal(root.status, 200);
  assert.match(root.body, /<title>shell<\/title>/u);

  const asset = await rawGet(base, '/assets/app.js');
  assert.equal(asset.status, 200);
  assert.match(asset.body, /export const x = 1;/u);

  const encodedAsset = await rawGet(base, '/%61ssets/app.js');
  assert.equal(encodedAsset.status, 200);
  assert.match(encodedAsset.body, /export const x = 1;/u);

  const spaced = await rawGet(base, '/assets/hello%20world.txt');
  assert.equal(spaced.status, 200);
  assert.equal(spaced.body, 'static text');

  const deepLink = await rawGet(base, '/settings/appearance');
  assert.equal(deepLink.status, 200);
  assert.match(deepLink.body, /<title>shell<\/title>/u);
});

test('refuses symlinked files and directories that resolve outside the static root', async (t) => {
  const { service, base, webRoot, root } = await startStaticServer();
  t.after(async () => { await service.stop(); });

  const outsideDirectory = join(root, 'outside');
  await mkdir(outsideDirectory, { recursive: true });
  await writeFile(join(outsideDirectory, 'index.html'), '<!doctype html><title>outside secret</title>', 'utf8');
  try {
    await symlink(join(root, 'secret.txt'), join(webRoot, 'leak.txt'));
    await symlink(outsideDirectory, join(webRoot, 'leak-dir'), 'dir');
    await symlink(join(webRoot, 'assets'), join(webRoot, 'inside-link'), 'dir');
    await symlink(join(webRoot, 'missing-target.txt'), join(webRoot, 'dangling.txt'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'UNKNOWN') {
      t.skip(`symlinks are unavailable on this platform: ${code}`);
      return;
    }
    throw error;
  }

  for (const attack of ['/leak.txt', '/leak-dir', '/leak-dir/', '/leak-dir/index.html']) {
    const response = await rawGet(base, attack);
    assert.equal(response.status, 403, `${attack} must be refused with 403, got ${response.status}`);
    assert.doesNotMatch(response.body, /do not serve this|outside secret/u, `${attack} leaked a symlink target outside the static root`);
  }

  // A symlink that stays inside the canonical root is still a legitimate asset.
  const inside = await rawGet(base, '/inside-link/app.js');
  assert.equal(inside.status, 200);
  assert.match(inside.body, /export const x = 1;/u);

  // A dangling symlink is a missing file: no shell fallback for an extension, shell for a deep link.
  const danglingAsset = await rawGet(base, '/dangling.txt');
  assert.equal(danglingAsset.status, 404);
  const danglingRoute = await rawGet(base, '/dangling-route');
  assert.equal(danglingRoute.status, 200);
  assert.doesNotMatch(danglingRoute.body, /outside secret/u);
  assert.match(danglingRoute.body, /<title>shell<\/title>/u);
});
