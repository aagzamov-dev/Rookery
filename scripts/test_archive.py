"""Local tests for the archive helper that ships with the SSH client."""
import pathlib
import subprocess
import sys
import tempfile
import unittest
import zipfile


HELPER = pathlib.Path(__file__).resolve().parents[1] / "crates/rookery-core/src/archive.py"


@unittest.skipIf(sys.platform == "win32", "The remote helper uses POSIX signals")
class ArchiveTests(unittest.TestCase):
    def run_helper(self, source, name, mode):
        # Make a previous job's PID predictable without modifying system processes.
        program = "import os\nos.getpid = lambda: 4242\n" + HELPER.read_text(encoding="utf-8")
        return subprocess.run([sys.executable, "-c", program, str(source), name, mode],
                              capture_output=True, text=True, timeout=10)

    def test_preserves_an_existing_staging_file_and_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            source = root / "notes.txt"
            source.write_bytes(b"original")
            old_file = root / ".notes.zip.4242.rookery-part"
            old_file.write_bytes(b"keep")
            old_dir = root / ".output.4242.rookery-part"
            old_dir.mkdir()
            (old_dir / "old").write_bytes(b"keep too")
            create = self.run_helper(source, "notes.zip", "zip")
            self.assertEqual(old_file.read_bytes(), b"keep")
            self.assertEqual(create.returncode, 0, create.stderr)
            extract = self.run_helper(root / "notes.zip", "output", "unzip")
            self.assertEqual((old_dir / "old").read_bytes(), b"keep too")
            self.assertEqual(extract.returncode, 0, extract.stderr)
            self.assertEqual((root / "output/notes.txt").read_bytes(), b"original")

    def test_failed_extraction_removes_only_its_partial_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            archive = root / "input.zip"
            with zipfile.ZipFile(archive, "w") as output:
                output.writestr("duplicate", "a")
                output.writestr("./duplicate", "b")
            result = self.run_helper(archive, "out", "unzip")
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(list(root.iterdir()), [archive])


if __name__ == "__main__":
    unittest.main()
