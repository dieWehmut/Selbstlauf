import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAndroidBackend } from './mobile-android-backend.mjs';
import { analyzeNativeInstrumentationResult } from './mobile-android-result.mjs';

// Run after building the CLI, mobile APK and :app:assembleDebugAndroidTest.
// Discovered sessions are disposable fixtures; the Shell is a real host PTY.
const root = fileURLToPath(new URL('../../', import.meta.url));
const evidence = path.resolve(process.env.SELBSTLAUF_MOBILE_EVIDENCE ?? path.join(root, 'tmp/mobile-android-live'));
const adbPath = process.env.SELBSTLAUF_ADB ?? 'adb';
const serial = process.env.ANDROID_SERIAL;
if (!/^emulator-\d+$/u.test(serial ?? '')) throw new Error('Set ANDROID_SERIAL to a dedicated emulator.');
await mkdir(evidence, { recursive: true });
let disposableCode;
let service;
let remotePort;

async function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.once('error', reject);
    child.once('close', (code) => {
      if (disposableCode) output = output.replaceAll(disposableCode, '[redacted]');
      if (code === 0) resolve(output);
      else reject(new Error(`${path.basename(command)} failed (${code}): ${output}`));
    });
  });
}
const adb = (...args) => run(adbPath, ['-s', serial, ...args]);
const devicePath = async (localPath) => process.platform === 'linux' && adbPath.endsWith('.exe')
  ? (await run('wslpath', ['-w', localPath])).trim() : localPath;

try {
  if ((await adb('get-state')).trim() !== 'device') throw new Error('The selected device is not online.');
  service = await startAndroidBackend();
  remotePort = new URL(service.url).port;
  console.log(`Testing ${serial}: isolated gateway and real Shell PTY`);
  await adb('reverse', `tcp:${remotePort}`, `tcp:${remotePort}`);
  for (const relative of ['debug/app-debug.apk', 'androidTest/debug/app-debug-androidTest.apk']) {
    await adb('install', '-r', await devicePath(path.join(root, 'apps/mobile/android/app/build/outputs/apk', relative)));
  }
  disposableCode = service.pairingCode().code;
  const scriptTimeout = process.env.SELBSTLAUF_ANDROID_SCRIPT_TIMEOUT_MS?.trim();
  const timeoutArguments = scriptTimeout ? ['-e', 'script_timeout_ms', scriptTimeout] : [];
  const log = await adb('shell', 'am', 'instrument', '-w', '-r',
    '-e', 'class', 'de.diewehmut.selbstlauf.NativeBridgeTest',
    ...timeoutArguments,
    '-e', 'gateway', `http://127.0.0.1:${remotePort}`,
    '-e', 'code', disposableCode,
    'de.diewehmut.selbstlauf.test/androidx.test.runner.AndroidJUnitRunner');
  await writeFile(path.join(evidence, 'instrumentation.log'), log);
  const nativeResult = analyzeNativeInstrumentationResult(log);
  if (!nativeResult.ok) {
    throw new Error(`Native remote journey failed: ${nativeResult.reason}; inspect ${path.join(evidence, 'instrumentation.log')}`);
  }
  await service.verify();
  await writeFile(path.join(evidence, 'result.json'), JSON.stringify({
    serial, success: true, nativeTests: 4, sessionBackend: 'disposable fixture',
    terminalBackend: 'real host Shell PTYs', executions: { A: 1, B: 0 }, gatewayRestart: true, link: 'adb reverse', physicalWifiVerified: false,
  }, null, 2) + '\n');
  console.log('Four native tests passed, including pairing, restored connection, session controls and real Shell input/output.');
} finally {
  if (remotePort) await adb('reverse', '--remove', `tcp:${remotePort}`).catch(() => undefined);
  await service?.stop();
}
