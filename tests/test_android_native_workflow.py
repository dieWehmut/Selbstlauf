#!/usr/bin/env python3
"""Guards the manual Android KVM verification workflow.

The local WSL environment has no /dev/kvm, so TCG is not an acceptable fast
acceptance path. These checks pin the properties that make the hosted runner
journey reliable without weakening the test defaults:

* the workflow is manual-only and read-only,
* it uses a hosted Ubuntu runner, KVM and the API 36 Google APIs x86_64 image,
* the emulator uses software rendering and explicit KVM acceleration,
* the existing verifier runs NativeBridgeTest and requires all four tests,
* script_timeout_ms is overridden only by this CI workflow, not in test defaults,
* the workflow never enables shell tracing or prints the disposable pairing code.
"""

import pathlib
import unittest

REPOSITORY = pathlib.Path(__file__).resolve().parents[1]
WORKFLOW = REPOSITORY / ".github" / "workflows" / "android-native-kvm.yml"
VERIFIER = REPOSITORY / "scripts" / "verify" / "mobile-android-live.mjs"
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
        cls.native_test = NATIVE_TEST.read_text(encoding="utf-8")

    def test_workflow_is_manual_only_and_read_only(self):
        self.assertRegex(self.workflow, r"(?m)^on:\n  workflow_dispatch:\n")
        self.assertNotRegex(self.workflow, r"(?m)^  (?:push|pull_request):")
        self.assertRegex(self.workflow, r"(?m)^permissions:\n  contents: read\n")

    def test_hosted_runner_and_kvm_are_explicit(self):
        self.assertRegex(self.workflow, r"(?m)^    runs-on: ubuntu-latest$")
        self.assertRegex(self.workflow, r"(?m)^    timeout-minutes: 45$")
        self.assertIn("test -e /dev/kvm", self.workflow)
        self.assertIn("sudo udevadm trigger --name-match=kvm", self.workflow)
        self.assertIn("test -r /dev/kvm", self.workflow)
        self.assertIn("test -w /dev/kvm", self.workflow)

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
        self.assertRegex(self.verifier, r"/OK \\\(4 tests\\\)/")
        self.assertIn("'-e', 'class', 'de.diewehmut.selbstlauf.NativeBridgeTest'", self.verifier)

    def test_timeout_override_is_ci_only_and_default_stays_ten_seconds(self):
        self.assertIn("DEFAULT_SCRIPT_TIMEOUT_MS = 10000", self.native_test)
        self.assertIn(
            "SELBSTLAUF_ANDROID_SCRIPT_TIMEOUT_MS: '30000'", self.workflow
        )
        self.assertEqual(
            self.workflow.count("SELBSTLAUF_ANDROID_SCRIPT_TIMEOUT_MS"), 1
        )
        self.assertIn("script_timeout_ms", self.verifier)

    def test_pairing_code_is_not_logged(self):
        self.assertNotRegex(self.workflow, r"(?m)^\s*set -x\s*$")
        self.assertNotRegex(
            self.verifier,
            r"console\.(?:log|error)\([^\n]*(?:pairingCode|\.code\b)",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
