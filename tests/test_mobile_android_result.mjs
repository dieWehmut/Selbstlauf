import assert from 'node:assert/strict';
import test from 'node:test';

import { analyzeNativeInstrumentationResult } from '../scripts/verify/mobile-android-result.mjs';

const TESTS = [
  'nativeHttpCanReachCleartextServerWithBearerHeaderWithoutCors',
  'credentialsSurviveRecreationAndAreEncryptedAtRest',
  'themeChangesAllSurfacesAndSurvivesActivityRecreation',
  'pairedAppControlsDesktopSessionsAndRealShell',
];

function status(name, current, code, stream = '') {
  return [
    'INSTRUMENTATION_STATUS: class=de.diewehmut.selbstlauf.NativeBridgeTest',
    `INSTRUMENTATION_STATUS: current=${current}`,
    'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
    'INSTRUMENTATION_STATUS: numtests=4',
    `INSTRUMENTATION_STATUS: stream=${stream}`,
    `INSTRUMENTATION_STATUS: test=${name}`,
    `INSTRUMENTATION_STATUS_CODE: ${code}`,
  ].join('\n');
}

// Mirrors real `am instrument -w -r` output: each test emits a start (1) and a
// finish code, then a trailing INSTRUMENTATION_RESULT summary.
function runLog(finishCodes, { summary = true, failure = false } = {}) {
  const lines = [];
  TESTS.forEach((name, index) => {
    lines.push(status(name, index + 1, 1, ''));
    const code = finishCodes[index];
    lines.push(status(name, index + 1, code, code === 0 ? '.' : ''));
  });
  lines.push('INSTRUMENTATION_RESULT: stream=');
  if (failure) {
    lines.push('', 'FAILURES!!!', 'Tests run: 4,  Failures: 1');
  } else if (summary) {
    lines.push('', 'Time: 30.002', '', 'OK (4 tests)', '');
  }
  lines.push('', 'INSTRUMENTATION_CODE: -1');
  return lines.join('\n');
}

test('four passing tests are accepted', () => {
  const result = analyzeNativeInstrumentationResult(runLog([0, 0, 0, 0]));
  assert.equal(result.ok, true, result.reason ?? '');
  assert.equal(result.passCount, 4);
  assert.equal(result.assumptionSkips, 0);
  assert.equal(result.statusCodes.filter((code) => code === 0).length, 4);
});

test('an assumption skip is rejected even though JUnit still prints OK (4 tests)', () => {
  const log = runLog([0, 0, 0, -4]);
  assert.match(log, /OK \(4 tests\)/);
  const result = analyzeNativeInstrumentationResult(log);
  assert.equal(result.ok, false);
  assert.equal(result.passCount, 3);
  assert.equal(result.assumptionSkips, 1);
  assert.match(result.reason, /assumption/i);
});

test('a failing test is rejected', () => {
  const result = analyzeNativeInstrumentationResult(
    runLog([0, 0, 0, -2], { summary: false, failure: true }),
  );
  assert.equal(result.ok, false);
  assert.match(result.reason, /failure|crash/i);
});

test('a crashed run is rejected', () => {
  const log = [
    'INSTRUMENTATION_RESULT: shortMsg=Process crashed.',
    'INSTRUMENTATION_CODE: 0',
  ].join('\n');
  const result = analyzeNativeInstrumentationResult(log);
  assert.equal(result.ok, false);
  assert.match(result.reason, /crash|failure/i);
});

test('a pretty-only log without status codes is rejected', () => {
  const log = '\nde.diewehmut.selbstlauf.NativeBridgeTest:....\n\nTime: 18.613\n\nOK (4 tests)\n';
  const result = analyzeNativeInstrumentationResult(log);
  assert.equal(result.ok, false);
  assert.equal(result.passCount, 0);
  assert.match(result.reason, /passing tests/i);
});
