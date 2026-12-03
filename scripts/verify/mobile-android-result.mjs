// Pure analysis of `adb shell am instrument -w -r` output for NativeBridgeTest.
// Keeping this free of I/O lets tests feed exact fixtures (four passes, an
// assumption skip, a failure and a crash) without a device.
//
// A successful run must satisfy ALL of:
//   * the JUnit summary line `OK (4 tests)`,
//   * exactly four `INSTRUMENTATION_STATUS_CODE: 0` (one per passing test),
//   * zero `INSTRUMENTATION_STATUS_CODE: -4` (assumption skips),
//   * no FAILURES / Process crashed / INSTRUMENTATION_FAILED marker.
//
// JUnit 4 still prints `OK (4 tests)` when a test is skipped by an assumption
// (wasSuccessful() only counts real failures), so the summary alone is not a
// trustworthy pass signal. The per-test status codes are the real evidence.

export const EXPECTED_TESTS = 4;

const OK_SUMMARY = /^OK \(4 tests\)\r?$/mu;
const FAILURE_OR_CRASH = /FAILURES|Process crashed|INSTRUMENTATION_FAILED/u;

/**
 * @param {unknown} log raw `am instrument -w -r` output
 * @returns {{ ok: boolean, reason: string | null, passCount: number, assumptionSkips: number, statusCodes: number[] }}
 */
export function analyzeNativeInstrumentationResult(log) {
  if (typeof log !== 'string' || log.trim().length === 0) {
    return { ok: false, reason: 'Instrumentation log is empty', passCount: 0, assumptionSkips: 0, statusCodes: [] };
  }

  // Build a fresh global regex per call so lastIndex never leaks between calls.
  const statusCodes = [...log.matchAll(/^INSTRUMENTATION_STATUS_CODE: (-?\d+)\r?$/gmu)]
    .map((match) => Number(match[1]));
  const passCount = statusCodes.filter((code) => code === 0).length;
  const assumptionSkips = statusCodes.filter((code) => code === -4).length;
  const negative = statusCodes.filter((code) => code < 0);

  if (FAILURE_OR_CRASH.test(log)) {
    return {
      ok: false,
      reason: 'Instrumentation reported FAILURES, a process crash or INSTRUMENTATION_FAILED',
      passCount, assumptionSkips, statusCodes,
    };
  }
  if (!OK_SUMMARY.test(log)) {
    return { ok: false, reason: 'Missing "OK (4 tests)" summary', passCount, assumptionSkips, statusCodes };
  }
  if (assumptionSkips > 0) {
    return {
      ok: false,
      reason: `Instrumentation skipped ${assumptionSkips} test(s) via assumption`,
      passCount, assumptionSkips, statusCodes,
    };
  }
  if (negative.length > 0) {
    return {
      ok: false,
      reason: `Non-passing test status code(s): ${negative.join(', ')}`,
      passCount, assumptionSkips, statusCodes,
    };
  }
  if (passCount !== EXPECTED_TESTS) {
    return {
      ok: false,
      reason: `Expected ${EXPECTED_TESTS} passing tests, saw ${passCount}`,
      passCount, assumptionSkips, statusCodes,
    };
  }
  return { ok: true, reason: null, passCount, assumptionSkips, statusCodes };
}
