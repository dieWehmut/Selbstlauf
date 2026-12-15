import { randomUUID } from 'node:crypto';
import { link, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';

async function readRecord(path: string): Promise<string | null> {
  try {
    if (!(await lstat(path)).isFile()) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function ownerExited(text: string): boolean {
  try {
    const record = JSON.parse(text);
    if (record?.entry !== 'watchdog' || !Number.isSafeInteger(record.pid)
      || record.pid <= 0 || record.pid > 0x7fffffff) return false;
    // Signal 0 only checks existence. Permission errors and reused PIDs are
    // deliberately treated as live, even if the health endpoint times out.
    process.kill(record.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Reserve startup before either listener writes config or pairing state. A
 * losing start must leave a running service's settings unchanged. Keep the
 * public PID record reserved for fully initialized listeners with real ports.
 */
export async function reserveWatchdogStart(path: string): Promise<() => Promise<void>> {
  const release = await claimWatchdogRecord(path + '.starting', JSON.stringify({ pid: process.pid, entry: 'watchdog' }));
  try {
    await lstat(path);
    const previous = await readRecord(path);
    if (previous === null || !ownerExited(previous)) {
      throw Object.assign(new Error('Cannot claim watchdog record: ' + path), { code: 'EEXIST', path });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      await release();
      throw error;
    }
  }
  return release;
}

async function publish(candidate: string, path: string): Promise<void> {
  try {
    // An exclusive hard link publishes complete JSON in a single operation.
    await link(candidate, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const previous = await readRecord(path);
    if (previous === null || !ownerExited(previous)) throw error;

    // Serialize contenders and recheck under the claim before replacing the
    // stale record. The claim is itself a PID record so recovery can resume
    // even if the machine restarted during an earlier recovery.
    const claim = path + '.claim';
    await publish(candidate, claim);
    try {
      if (await readRecord(path) !== previous || !ownerExited(previous)) throw error;
      await rename(claim, path);
    } catch (cause) {
      await rm(claim, { force: true });
      throw cause;
    }
  }
}

export async function claimWatchdogRecord(path: string, record: string): Promise<() => Promise<void>> {
  const candidate = path + '.' + randomUUID() + '.tmp';
  await writeFile(candidate, record, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await publish(candidate, path);
  } finally {
    await rm(candidate, { force: true });
  }
  return async () => {
    if (await readRecord(path) === record) await rm(path, { force: true });
  };
}
