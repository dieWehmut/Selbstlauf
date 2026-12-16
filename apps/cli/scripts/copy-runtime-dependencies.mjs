import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyRuntimeDependency } from './runtime-dependency-copy.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(appRoot, 'package.json'));
// The service lives outside app.asar in packaged desktop builds. Its pure-JS runtime dependency must too.
const packageRoot = dirname(require.resolve('ws/package.json'));
const target = resolve(appRoot, 'dist', 'node_modules', 'ws');
await copyRuntimeDependency(packageRoot, target);

// tsc never emits the PowerShell asset. The desktop packager copies apps/cli/dist wholesale to
// resources/service-dist, so staging the script beside the compiled transport module makes the
// packaged app resolve it without a separate packager entry.
const repositoryRoot = resolve(appRoot, '..', '..');
const consoleBridgeSource = resolve(repositoryRoot, 'native', 'windows', 'ConsoleBridge.ps1');
const consoleBridgeTarget = resolve(appRoot, 'dist', 'src', 'transport', 'ConsoleBridge.ps1');
await copyRuntimeAsset(consoleBridgeSource, consoleBridgeTarget);

async function copyRuntimeAsset(source, destination) {
  const [sourceContents, existingContents] = await Promise.all([
    readFile(source),
    readFile(destination).catch((error) => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    }),
  ]);
  if (existingContents !== undefined && sourceContents.equals(existingContents)) return;
  await mkdir(dirname(destination), { recursive: true });
  const staging = `${destination}.stage-${process.pid}-${randomUUID()}`;
  try {
    await copyFile(source, staging);
    try {
      await rename(staging, destination);
    } catch (error) {
      // A concurrent build may have published the same asset first.
      const published = await readFile(destination).catch(() => undefined);
      if (published === undefined || !published.equals(sourceContents)) throw error;
    }
  } finally {
    await rm(staging, { force: true });
  }
}
