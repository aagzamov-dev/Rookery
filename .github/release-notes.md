<p align="center">
  <img src="https://raw.githubusercontent.com/aagzamov-dev/Rookery/main/docs/screenshots/dashboard.png" alt="Rookery" width="860" />
</p>

## What's new in {{VERSION}}

{{CHANGES}}

## Download

| Platform | File |
|---|---|
| **Windows 10 / 11** (64-bit) | [Windows installer (.exe)](https://aagzamov-dev.github.io/Rookery/#install) |
| **Ubuntu 22.04+** (x64) | [Ubuntu package (.deb) or AppImage](https://aagzamov-dev.github.io/Rookery/#install) |
| **macOS** (Apple Silicon & Intel) | [Universal macOS disk image (.dmg)](https://aagzamov-dev.github.io/Rookery/#install) |

Platform downloads appear as each build finishes. If your platform is still building, use its previous download from the [download page](https://aagzamov-dev.github.io/Rookery/#install).

**Already using Rookery?** You don't need to download anything. The app offers this update when its platform is ready (older clients wait for Windows and macOS to finish), or use **Settings › About › Check for updates**. Your servers, logins and settings are kept.

## First install

- Download Rookery from the [official releases](https://github.com/aagzamov-dev/Rookery/releases). Check the platform, version and filename. Compare the SHA-256 digest with the release asset digest when available.
- **Windows** uses a per-user installer. If SmartScreen warns you, pause installation until you can verify the unsigned file.
- **macOS** uses a disk image. Drag Rookery to Applications. If macOS reports damage, stop and review [Apple’s guidance](https://support.apple.com/en-us/102445). Keep system protections enabled and report persistent warnings to the maintainers.
- **Ubuntu:** install the `.deb` with `sudo apt install ./<downloaded-file>.deb`, or mark the AppImage executable and run it. A desktop session is required; device PIN uses your desktop keyring.
- Rookery offers updates in the app. You choose when to install them.
- **Coming from MobaXterm, PuTTY or `~/.ssh/config`?** The welcome screen imports your servers.
- **Using Rookery on another computer?** Open **Backup & sync** and choose the same sync folder and password.

<sub>Update files (`.sig`, `latest.json`) are for the in-app updater: every update is verified with Rookery's signing key before it installs.</sub>
