"""Cargo test runner for isolated Linux keychain and last-window tests."""

import errno
import os
import shutil
import subprocess
import sys
import tempfile
import time


def cleanup_profile(home):
    # The document portal can outlive the private session bus. Never walk
    # into its FUSE mount, even while the endpoint is disconnecting.
    doc = os.path.join(home, "doc")
    device = os.stat(home).st_dev
    deadline = time.monotonic() + 5
    while True:
        try:
            if os.stat(doc, follow_symlinks=False).st_dev == device:
                break
        except FileNotFoundError:
            break
        except OSError as error:
            if error.errno not in (errno.ENOTCONN, errno.ECONNABORTED):
                raise
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Document portal still mounted at {doc}")
        time.sleep(0.05)
    shutil.rmtree(home)


def run(home, args):
    env = {
        "PATH": os.environ["PATH"],
        "HOME": home,
        "XDG_RUNTIME_DIR": home,
        "ROOKERY_NATIVE_TEST_DIR": home,
        "ROOKERY_TEST_NATIVE_KEYCHAIN": "1",
        "GDK_BACKEND": "x11",
        "NO_AT_BRIDGE": "1",
        "GIO_USE_VFS": "local",
        "LIBGL_ALWAYS_SOFTWARE": "1",
    }
    # Start the session bus after isolating HOME so activated services are private too.
    subprocess.run(
        ["xvfb-run", "-a", "dbus-run-session", "--", "bash", "-ec", """
        printf '%s' fixture | gnome-keyring-daemon --unlock --components=secrets --control-directory="$HOME/keyring"
        exec timeout 60s "$@"
        """, "desktop-test", *args],
        env=env,
        check=True,
    )


if __name__ == "__main__":
    profile = tempfile.mkdtemp(prefix="rookery-desktop-")
    try:
        run(profile, sys.argv[1:])
    finally:
        cleanup_profile(profile)
