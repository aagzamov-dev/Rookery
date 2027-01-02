<p align="center"><img src="app-icon.svg" width="72" alt="" /></p>
<h1 align="center">Rookery</h1>
<p align="center">Manage Linux servers from Windows, macOS or Ubuntu.<br>
Each server gets a tab with its terminal, files, Git, Docker and databases.</p>

<p align="center">
  <a href="https://aagzamov-dev.github.io/Rookery/#install"><b>Download Rookery</b></a> ·
  <a href="https://aagzamov-dev.github.io/Rookery/">Take the tour</a> ·
  <a href="docs/CHANGELOG.md">What’s new</a> ·
  <a href="LICENSE">MIT license</a>
</p>

![Rookery dashboard showing server health, disk use and shortcuts to each server’s tools](docs/screenshots/dashboard.png)

## Start with one server

1. [Install Rookery](https://aagzamov-dev.github.io/Rookery/#install) and create a local vault with a master password. A device PIN is optional.
2. Choose **New host**. Enter the SSH address and username, then choose a password or key. You can also import server addresses from PuTTY, MobaXterm or SSH config.
3. Choose **Save & open**. Check the host fingerprint with your server administrator before trusting it.

Use **This server** for a private login. Choose **Saved identity** to reuse one or **From group** to share a group default. [See the login options](docs/screenshots/server-login.png).

## Work in the same tab

| I want to… | Open |
| --- | --- |
| Pick up a shell session or save selected output as Markdown | [Terminal and tmux](docs/screenshots/terminal.png) |
| Move files over SFTP or follow the terminal folder | [Files](docs/screenshots/files.png) |
| Find a setting, edit it and resolve a conflicting change | [Editor](docs/screenshots/editor.png) · [Merge](docs/screenshots/editor-merge.png) |
| Review a change before staging it | [Git](docs/screenshots/git.png) |
| Check a deployment or inspect a failing container | [Docker](docs/screenshots/docker.png) · Services · Processes · Logs |
| Run a query, filter rows or inspect indexes | [SQL](docs/screenshots/sql.png) · [Tables](docs/screenshots/sql-table.png) · [Structure](docs/screenshots/sql-structure.png) |
| Reuse commands or change key bindings | [Snippets](docs/screenshots/snippets.png) · [Shortcuts](docs/screenshots/shortcuts.png) |

![Docker containers with live resource usage and logs open on the right](docs/screenshots/docker.png)

Connect to PostgreSQL, MySQL and MariaDB directly or through SSH. Production database connections open read-only by default. [Database guide](docs/07-SQL-CONNECTIONS.md)

Choose from eight themes, customize colors and switch between Compact, Standard and Spacious in **Settings**. Screenshots show the desktop interface with sample data.

## Your data

Rookery needs no account. It stores saved credentials in an encrypted vault on your computer. Connection metadata and optional session logs are outside that vault. You can [back up your profile](docs/screenshots/backup.png) or sync through a folder you control. [Storage and security](docs/04-DATA-SYNC-SECURITY.md)

## Install

| Platform | Download |
| --- | --- |
| Windows 10 or 11, x64 | Per-user `.exe` installer |
| macOS, Apple Silicon or Intel | Universal `.dmg` |
| Ubuntu 22.04 or newer, x64 | `.deb` or portable `.AppImage` |

[Find your download](https://aagzamov-dev.github.io/Rookery/#install) · [GitHub releases](https://github.com/aagzamov-dev/Rookery/releases)

Each platform ships separately. Windows may show SmartScreen and macOS may show a Gatekeeper warning because the installers lack Windows code signing and Apple notarization. In-app updates use separate signature checks. On Ubuntu, device PINs require an unlocked Secret Service keyring.

## Android

[Download Rookery 0.1.0-beta for Android](https://github.com/aagzamov-dev/Rookery/releases/tag/android-v0.1.0-beta) · ARM64, Android 7+. This signed beta has its own update channel. Use Settings → App updates to check manually.

The [Android build guide](docs/05-MOBILE-TABLET.md) covers the experimental ARM64 debug app and its three development phases. It includes SSH terminals, live metrics, snippets, battery controls, Docker, logs, device unlock and encrypted local backups. The [phone prototype](docs/android/index.html) also shows planned features using sample data.

## Run from source

Install Git, Node.js 20+, Rust 1.94+ and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
git clone https://github.com/aagzamov-dev/Rookery.git
cd Rookery
npm ci
npm run dev
```

To explore without connecting to a server, run `npm --workspace apps/desktop run dev` instead of the last command and open the [local demo](http://localhost:1420/demo.html?scene=dashboard).

<details>
<summary>Ubuntu build dependencies</summary>

```sh
sudo apt update
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev
```

AppImage packaging also needs `patchelf` and `libfuse2` on Ubuntu 22.04 or `libfuse2t64` on Ubuntu 24.04 and later.

</details>

[Developer guide](docs/00-START-HERE.md) · [Roadmap](docs/13-SECURITY-AND-STABILITY.md) · [Report an issue](https://github.com/aagzamov-dev/Rookery/issues)
