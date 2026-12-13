#!/usr/bin/env python3
"""Guards the manual Android KVM verification workflow.

The local WSL environment has no /dev/kvm, so TCG is not an acceptable fast
acceptance path. These checks pin the properties that make the hosted runner
journey reliable without weakening the test defaults:

* the workflow is manual-only and read-only,
* it uses a hosted Ubuntu runner, KVM and the API 36 Google APIs x86_64 image,
* the emulator uses software rendering and explicit KVM acceleration,
* the existing verifier runs NativeBridgeTest and requires all four tests,
* the verifier always supplies the disposable gateway and pairing code so the
  remote journey cannot be skipped by an assumption,
* the verifier captures raw instrumentation output (`-r`) and delegates success
  to a pure analyzer that requires exactly four passing status codes and rejects
  assumption skips, failures, crashes and INSTRUMENTATION_FAILED,
* script_timeout_ms is overridden only by this CI workflow, not in test defaults,
* the workflow never enables shell tracing or prints the disposable pairing code.
"""

import pathlib
import re
import unittest

REPOSITORY = pathlib.Path(__file__).resolve().parents[1]
WORKFLOW = REPOSITORY / ".github" / "workflows" / "android-native-kvm.yml"
VERIFIER = REPOSITORY / "scripts" / "verify" / "mobile-android-live.mjs"
RESULT_MODULE = REPOSITORY / "scripts" / "verify" / "mobile-android-result.mjs"
NATIVE_TEST = (
    REPOSITORY
    / "apps"
    / "mobile"
    / "android"
    / "app"
    / "src"
    / "androidTest"
    / "java"
    / "de"
    / "diewehmut"
    / "selbstlauf"
    / "NativeBridgeTest.java"
)


class AndroidNativeWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow = WORKFLOW.read_text(encoding="utf-8")
        cls.verifier = VERIFIER.read_text(encoding="utf-8")
        cls.result_module = RESULT_MODULE.read_text(encoding="utf-8")
        cls.native_test = NATIVE_TEST.read_text(encoding="utf-8")

    def test_workflow_is_manual_only_and_read_only(self):
        self.assertRegex(self.workflow, r"(?m)^on:\n  workflow_dispatch:\n")
        self.assertNotRegex(self.workflow, r"(?m)^  (?:push|pull_request):")
        self.assertRegex(self.workflow, r"(?m)^permissions:\n  contents: read\n")

    def test_hosted_runner_and_kvm_are_explicit(self):
        self.assertRegex(self.workflow, r"(?m)^    runs-on: ubuntu-latest$")
        self.assertRegex(self.workflow, r"(?m)^    timeout-minutes: 45$")
        # Hosted runners can expose /dev/kvm with restrictive permissions.
        # Print the device, make it writable when needed, then fail closed unless
        # both reads and writes work. No udev rule/reload is involved.
        self.assertIn("ls -l /dev/kvm", self.workflow)
        self.assertIn("if [ ! -w /dev/kvm ]; then", self.workflow)
        self.assertIn("sudo chmod 666 /dev/kvm", self.workflow)
        self.assertIn("test -r /dev/kvm", self.workflow)
        self.assertIn("test -w /dev/kvm", self.workflow)
        self.assertNotIn("udevadm", self.workflow)
        self.assertNotIn("/etc/udev", self.workflow)

    def test_api_36_google_apis_image_and_software_gpu_are_pinned(self):
        self.assertIn("platforms;android-36", self.workflow)
        self.assertIn(
            "system-images;android-36;google_apis;x86_64", self.workflow
        )
        self.assertRegex(self.workflow, r"(?m)^          api-level: 36$")
        self.assertRegex(self.workflow, r"(?m)^          target: google_apis$")
        self.assertRegex(self.workflow, r"(?m)^          arch: x86_64$")
        self.assertIn("-gpu swiftshader_indirect", self.workflow)
        self.assertIn("-accel on", self.workflow)

    def test_existing_verifier_runs_and_requires_all_four_tests(self):
        self.assertIn("node scripts/verify/mobile-android-live.mjs", self.workflow)
        self.assertIn("'-e', 'class', 'de.diewehmut.selbstlauf.NativeBridgeTest'", self.verifier)
        # The remote journey must actually run: always supply the disposable
        # gateway and code so NativeBridgeTest's assumption cannot skip it.
        self.assertIn("'-e', 'gateway'", self.verifier)
        self.assertIn("'-e', 'code'", self.verifier)
        # Raw output is required to observe per-test status codes.
        self.assertIn("'-w', '-r'", self.verifier)
        # Success is delegated to the pure analyzer, not a bare OK summary.
        self.assertIn("analyzeNativeInstrumentationResult", self.verifier)
        self.assertIn("OK \\(4 tests\\)", self.result_module)
        self.assertIn("INSTRUMENTATION_STATUS_CODE", self.result_module)
        self.assertIn("EXPECTED_TESTS = 4", self.result_module)
        self.assertIn("passCount !== EXPECTED_TESTS", self.result_module)
        self.assertIn("code === -4", self.result_module)
        self.assertIn("Process crashed", self.result_module)
        self.assertIn("INSTRUMENTATION_FAILED", self.result_module)

    def test_timeout_override_is_ci_only_and_default_stays_ten_seconds(self):
        self.assertIn("DEFAULT_SCRIPT_TIMEOUT_MS = 10000", self.native_test)
        self.assertIn("timeout < 1000 || timeout > 120000", self.native_test)
        self.assertIn(
            "SELBSTLAUF_ANDROID_SCRIPT_TIMEOUT_MS: '30000'", self.workflow
        )
        self.assertEqual(
            self.workflow.count("SELBSTLAUF_ANDROID_SCRIPT_TIMEOUT_MS"), 1
        )
        self.assertIn("'-e', 'script_timeout_ms'", self.verifier)

    def test_pairing_code_is_not_logged(self):
        self.assertNotRegex(self.workflow, r"(?m)^\s*set -x\s*$")
        self.assertNotRegex(
            self.verifier,
            r"console\.(?:log|error)\([^\n]*(?:pairingCode|\.code\b)",
        )

    def test_remote_journey_is_isolated_and_checks_both_desktop_terminals(self):
        self.assertNotIn("'pm', 'clear'", self.verifier)
        self.assertIn("WebView.setDataDirectorySuffix", self.native_test)
        self.assertIn("startAndroidBackend()", self.verifier)
        self.assertIn("await service.verify()", self.verifier)
        self.assertIn('sendCommand(app, "./mark", true)', self.native_test)
        self.assertIn('awaitLine(app, "QA-A-A1-B0")', self.native_test)


if __name__ == "__main__":
    unittest.main(verbosity=2)
