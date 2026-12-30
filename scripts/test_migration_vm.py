#!/usr/bin/env python3
"""Cut power to a disposable Linux guest at SQLite migration boundaries.

Pass a locally built rookery-core lib test binary and an x86-64 Linux kernel
with built-in virtio PCI, virtio block, ext4, devtmpfs, and serial console.
Requires QEMU, mkfs.ext4, cpio, gzip, and a C compiler with static libc. The VM and disk live in /tmp tmpfs.
"""

import argparse
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time

INIT = r"""
#include <stdio.h>
#include <stdlib.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void) {
    if (mount("proc", "/proc", "proc", 0, NULL) ||
        mount("devtmpfs", "/dev", "devtmpfs", 0, NULL) ||
        mount("/dev/vda", "/mnt", "ext4", 0, NULL)) {
        perror("mount migration disk");
        return 1;
    }
    setenv("HOME", "/tmp", 1);
    pid_t child = fork();
    if (child < 0) {
        perror("fork migration test");
        return 1;
    }
    if (child == 0) {
        execl("/rookery-test", "rookery-test", "--exact", "tests::legacy_db_migration_vm_fixture",
              "--ignored", "--nocapture", (char *) NULL);
        perror("exec migration test");
        _exit(1);
    }
    int status;
    if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        fputs("Migration test failed\n", stderr);
        return 1;
    }
    if (umount("/mnt")) {
        perror("unmount migration disk");
        return 1;
    }
    puts("ROOKERY_MIGRATION_GUEST_DONE");
    fflush(stdout);
    return reboot(RB_POWER_OFF) == -1;
}
"""


def build_initramfs(workspace, binary):
    root = workspace / "root"
    root.mkdir()
    for name in ("dev", "mnt", "proc", "tmp"):
        (root / name).mkdir()
    shutil.copy2(binary, root / "rookery-test")
    linked = subprocess.check_output(["ldd", binary], text=True)
    if "not found" in linked:
        raise RuntimeError(f"Missing shared library for {binary}")
    for alias, library in re.findall(r"(?:(/[^\s]+) => )?(/[^\s]+) \(0x[0-9a-f]+\)", linked):
        guest_path = root / (alias or library).lstrip("/")
        guest_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(library, guest_path)
    subprocess.run(["cc", "-static", "-Os", "-x", "c", "-", "-o", str(root / "init")],
                   input=INIT.encode(), check=True)
    paths = sorted(str(p.relative_to(root)) for p in root.rglob("*"))
    archive = workspace / "initramfs.cpio"
    with archive.open("wb") as output:
        subprocess.run(["cpio", "-o", "-H", "newc", "--quiet"], cwd=root,
                       input=("\n".join(paths) + "\n").encode(), stdout=output, check=True)
    subprocess.run(["gzip", "-1", str(archive)], check=True)
    return workspace / "initramfs.cpio.gz"


def run_guest(kernel, initramfs, disk, mode, ready, log):
    command = [
        "qemu-system-x86_64", "-accel", "tcg", "-cpu", "max", "-smp", "1", "-m", "768",
        "-nodefaults", "-display", "none", "-monitor", "none", "-nic", "none", "-no-reboot",
        "-serial", "stdio", "-kernel", str(kernel), "-initrd", str(initramfs),
        "-append", f"console=ttyS0 quiet panic=1 ROOKERY_MIGRATION_VM={mode}",
        "-drive", f"file={disk},if=virtio,format=raw,cache=none",
    ]
    with log.open("wb") as output, subprocess.Popen(command, stdin=subprocess.DEVNULL,
                                                   stdout=output, stderr=subprocess.STDOUT) as guest:
        try:
            deadline = time.monotonic() + 65
            while time.monotonic() < deadline:
                console = log.read_text(errors="replace")
                if ready in console:
                    return console
                if guest.poll() is not None or "test result: FAILED" in console:
                    break
                time.sleep(0.05)
            raise RuntimeError(f"VM did not reach {ready!r}\n{console[-4000:]}")
        finally:
            # No guest shutdown, sync or power button. Preserve the block image.
            if guest.poll() is None:
                guest.kill()
            guest.wait(timeout=10)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("test_binary", type=Path)
    parser.add_argument("kernel", type=Path)
    args = parser.parse_args()
    if subprocess.check_output(["stat", "-f", "-c", "%T", "/tmp"], text=True).strip() != "tmpfs":
        parser.error("requires /tmp backed by tmpfs")
    with tempfile.TemporaryDirectory(prefix="rookery-migration-vm-", dir="/tmp") as tmp:
        workspace = Path(tmp)
        initramfs = build_initramfs(workspace, args.test_binary.resolve(strict=True))
        for mode, expected in [("before", "false"), ("after", None), ("durable", "true")]:
            disk = workspace / f"{mode}.ext4"
            with disk.open("xb") as image:
                image.truncate(64 * 1024**2)
            subprocess.run(["mkfs.ext4", "-q", "-F", str(disk)], check=True)
            run_guest(args.kernel, initramfs, disk, mode, f"ROOKERY_MIGRATION_POWER_CUT {mode}",
                      workspace / f"{mode}-cut.log")
            console = run_guest(args.kernel, initramfs, disk, "recover", "ROOKERY_MIGRATION_GUEST_DONE",
                                workspace / f"{mode}-recover.log")
            match = re.search(r"ROOKERY_MIGRATION_RECOVERED published=(true|false)", console)
            if not match or (expected is not None and match[1] != expected):
                raise RuntimeError(f"Unexpected {mode} recovery\n{console}")
            print(f"Power cut at {mode} boundary: recovered (published copy survived: {match[1]})", flush=True)


if __name__ == "__main__":
    main()
