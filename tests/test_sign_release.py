"""scripts/sign-release.sh with stand-ins for Apple's tools: what it refuses, and that a failed run leaves no signed bundle."""
from __future__ import annotations

import hashlib
import io
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILES = ("overseer-browser.tar.gz", "overseer-browser.zip", "install.sh", "install.ps1")


@unittest.skipUnless(sys.platform == "darwin", "signing needs macOS")
class SignReleaseTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.tools, self.out = Path(temp.name) / "tools", Path(temp.name) / "out"
        self.tools.mkdir()
        self.out.mkdir()
        self.signed = self.out / "overseer-browser-signed-release.zip"
        self.tool("codesign", "exit 0")
        self.tool("spctl", "exit 0")
        self.tool("xcrun", "echo '  status: Accepted'")
        with tarfile.open(self.out / FILES[0], "w:gz") as tar:
            source = b'CLI_VERSION = "9.8.7"\n'
            info = tarfile.TarInfo("cli/main.py")
            info.size = len(source)
            tar.addfile(info, io.BytesIO(source))
        for name in FILES[1:]:
            (self.out / name).write_text(name, encoding="utf-8")
        self.sums(FILES)
        self.signed.write_text("of an earlier build", encoding="utf-8")

    def tool(self, name: str, body: str) -> None:
        path = self.tools / name
        path.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
        path.chmod(0o755)

    def sums(self, names) -> None:
        lines = [f"{hashlib.sha256((self.out / name).read_bytes()).hexdigest()}  {name}\n" for name in names]
        (self.out / "SHA256SUMS").write_text("".join(lines), encoding="utf-8")

    def sign(self, **changes: str) -> subprocess.CompletedProcess:
        env = {**os.environ, "PATH": f"{self.tools}:{os.environ['PATH']}",
               "OVERSEER_BROWSER_SIGN_IDENTITY": "Test", "OVERSEER_BROWSER_NOTARY_PROFILE": "test", **changes}
        return subprocess.run([str(ROOT / "scripts" / "sign-release.sh"), str(self.out)], env=env, capture_output=True, text=True, timeout=60)

    def refused(self, cause: str, **changes: str) -> None:
        run = self.sign(**changes)
        self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
        self.assertIn(cause, run.stderr)
        self.assertEqual([p.name for p in self.out.glob("*signed*")], [])

    def test_the_bundle_holds_the_exact_files_and_their_version(self) -> None:
        run = self.sign()
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        with zipfile.ZipFile(self.signed) as bundle:
            for name in (*FILES, "SHA256SUMS"):
                self.assertEqual(bundle.read(f"OverSeerBrowserRelease.bundle/Contents/Resources/{name}"), (self.out / name).read_bytes())
            self.assertIn(b"<string>9.8.7</string>", bundle.read("OverSeerBrowserRelease.bundle/Contents/Info.plist"))

    def test_a_changed_file_is_refused(self) -> None:
        (self.out / "install.sh").write_text("changed", encoding="utf-8")
        self.refused("is not the checksum list of the four release files")

    def test_a_file_that_the_checksums_leave_out_is_refused(self) -> None:
        whole = (self.out / "SHA256SUMS").read_text(encoding="utf-8")
        for bad in (whole.partition("\n")[2], whole.replace(whole[:64], "garbage"), "# " + whole):
            (self.out / "SHA256SUMS").write_text(bad, encoding="utf-8")
            self.signed.write_text("of an earlier build", encoding="utf-8")
            self.refused("is not the checksum list of the four release files")

    def test_missing_settings_and_files_leave_no_earlier_bundle(self) -> None:
        for name in ("OVERSEER_BROWSER_SIGN_IDENTITY", "OVERSEER_BROWSER_NOTARY_PROFILE"):
            self.signed.write_text("of an earlier build", encoding="utf-8")
            self.refused(name, **{name: ""})
        self.signed.write_text("of an earlier build", encoding="utf-8")
        (self.out / "install.ps1").unlink()
        self.refused("install.ps1 is missing")

    def test_a_bundle_that_apple_refuses_is_not_kept(self) -> None:
        self.tool("xcrun", "echo '  status: Invalid'")
        self.refused("Apple did not accept the bundle")

    def test_a_failed_submission_names_its_own_cause(self) -> None:
        self.tool("xcrun", "echo 'No Keychain password item found' >&2; exit 69")
        self.refused("notarytool stopped with exit 69")

    def test_a_bundle_that_gatekeeper_refuses_is_not_kept(self) -> None:
        self.tool("spctl", "exit 3")
        self.refused("Gatekeeper refuses")


if __name__ == "__main__":
    unittest.main()
