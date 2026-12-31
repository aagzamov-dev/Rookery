"""Regression checks for the isolated Linux desktop runner."""
import errno
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

RUNNER = Path(__file__).with_name("test_linux_desktop.py")


class DesktopCleanup(unittest.TestCase):
    def test_disconnected_portal_must_detach_before_profile_cleanup(self):
        stat = os.stat
        probes = 0
        home = None

        def launch(*args, env, **kwargs):
            nonlocal home
            home = Path(env["XDG_RUNTIME_DIR"])
            (home / "doc").mkdir()

        def portal_stat(path, *args, **kwargs):
            nonlocal probes
            if home and path == str(home / "doc"):
                probes += 1
                if probes == 1:
                    raise OSError(errno.ENOTCONN, "Transport endpoint is not connected")
            return stat(path, *args, **kwargs)

        with patch("subprocess.run", launch), patch("os.stat", portal_stat):
            runpy.run_path(str(RUNNER), run_name="__main__")
        self.assertGreaterEqual(probes, 2)
        self.assertFalse(home.exists())

    def test_aborted_portal_waits_for_detach(self):
        cleanup = runpy.run_path(str(RUNNER))["cleanup_profile"]
        home = SimpleNamespace(st_dev=1)
        probes = [home, ConnectionAbortedError(errno.ECONNABORTED, "connection aborted"), home]
        with patch("os.stat", side_effect=probes), patch("shutil.rmtree") as remove:
            cleanup("/fixture")
            remove.assert_called_once_with("/fixture")

    def test_unrelated_error_stops_cleanup(self):
        cleanup = runpy.run_path(str(RUNNER))["cleanup_profile"]
        probes = [SimpleNamespace(st_dev=1), PermissionError(errno.EACCES, "permission denied")]
        with patch("os.stat", side_effect=probes), patch("shutil.rmtree") as remove:
            with self.assertRaises(PermissionError):
                cleanup("/fixture")
            remove.assert_not_called()

    def test_persistent_mount_stops_cleanup(self):
        cleanup = runpy.run_path(str(RUNNER))["cleanup_profile"]
        with tempfile.TemporaryDirectory() as home:
            sentinel = Path(home, "keep")
            sentinel.touch()
            devices = [SimpleNamespace(st_dev=1), SimpleNamespace(st_dev=2)]
            with patch("os.stat", side_effect=devices), patch("time.monotonic", side_effect=[0, 6]):
                with self.assertRaises(TimeoutError):
                    cleanup(home)
            self.assertTrue(sentinel.exists())

    def test_test_failure_still_fails_the_runner(self):
        failure = subprocess.CalledProcessError(101, "fixture")
        with patch("subprocess.run", side_effect=failure), self.assertRaises(subprocess.CalledProcessError) as caught:
            runpy.run_path(str(RUNNER), run_name="__main__")
        self.assertEqual(caught.exception.returncode, 101)


if __name__ == "__main__":
    unittest.main()
