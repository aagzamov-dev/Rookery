"""Cargo test runner for isolated Linux keychain and last-window tests."""

import os
import subprocess
import sys
import tempfile

with tempfile.TemporaryDirectory(prefix="rookery-desktop-") as home:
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
        """, "desktop-test", *sys.argv[1:]],
        env=env,
        check=True,
    )
