# 02 — Roadmap & Priorities

Version 1.5.0 brings workspace themes, adjustable spacing, per-server logins and keyboard navigation. See the [Phase 5 verification notes](13-SECURITY-AND-STABILITY.md#phase-5--ui-and-ux) and [changelog](CHANGELOG.md).

Start with the [security and stability roadmap](13-SECURITY-AND-STABILITY.md) for current work, regression checks and remaining release gates.

Earlier stabilization work includes [Priority 1 implementation and validation](09-PRIORITY-1-STABILIZE-AND-OPTIMIZE.md#implementation-record--2026-10-25). Changes are local and unreleased; native sleep/wake and cross-platform release checks remain.

Priorities:
- **P0** — must exist for the milestone to ship.
- **P1** — strongly expected; ship in the milestone if time allows, else next.
- **P2** — nice to have.
- **P3** — later / maybe.

Each feature points to the file where it is specified: `[A]` 01-ARCHITECTURE, `[D]` 03-DESKTOP-FEATURES, `[S]` 04-DATA-SYNC-SECURITY, `[M]` 05-MOBILE-TABLET, `[U]` 06-AUTO-UPDATE, `[Q]` 07-SQL-CONNECTIONS, `[E]` 08-EDITOR. New contributors / chats: read [00-START-HERE.md](00-START-HERE.md) first.

---

## v0.1 — Foundation (lazy model + vault + terminal)

Goal: open the app, unlock with PIN, click a server, get a fast terminal in a tab. The **lazy-load / state model is built here, not later** — retrofitting it is the most expensive mistake possible.

| P | Feature | Spec |
|---|---|---|
| P0 | Tauri 2 + React project, `rookery-core` crate, typed IPC, CI build for Win/mac | [A] §3, §6 |
| P0 | SQLite storage, schema v1, migrations | [S] §1 |
| P0 | Vault: master password, XChaCha20-Poly1305, Argon2id, keychain-wrapped key | [S] §2 |
| P0 | Lock screen: 4–6 digit PIN, auto-submit, autofocus, attempt limits, auto-lock | [S] §2.3, [D] §9 |
| P0 | Hosts, groups (nested), identities — CRUD, inheritance (identity, jump host, theme, start folder) | [D] §7, [S] §1 |
| P0 | App shell: title bar, icon rail, host list (collapsible), tab bar (server + page tabs) | [D] §1 |
| P0 | ConnectionManager: one session per server, leases, grace close, keep-alive, reconnect | [A] §4.1 |
| P0 | Server tab with view bar; **Terminal view** (xterm.js, multiple terminals per server, split) | [D] §2, §3 |
| P0 | Subscriptions engine (visibility → subscribe/unsubscribe), mount-and-keep policy | [A] §5 |
| P0 | Stats bar (`metrics` subscription, 3 s, active tab only) | [D] §2.2 |
| P0 | PROD/STAGING/… environment labels, red tint for PROD | [D] §1.4 |
| P1 | Quick connect bar (`user@host`) | [D] §1.2 |
| P1 | Terminal themes (import iTerm2 schemes), fonts, ligatures | [D] §3.3 |
| P1 | Known-hosts manager + fingerprint change warning | [S] §2.5 |
| P1 | Multi-line paste warning | [D] §3.4 |
| P2 | Local shell tabs (PowerShell / zsh / WSL) | [D] §3.5 |

Done when: 20 hosts in the list cause **zero** connections; opening/closing/switching tabs behaves exactly as [A] §5 describes; killing Wi-Fi and reconnecting restores the session.

---

## v0.2 — Productivity (snippets, palette, hotkeys) — **built**

| P | Feature | Spec |
|---|---|---|
| P0 | Keyboard shortcuts page (own page tab): ~50 functions, many unassigned so you pick the keys; search + filters, multiple chords, conflicts, reset; presets (Rookery, MobaXterm/PuTTY, Windows Terminal, iTerm2); custom "type this text" keys; keymap import/export | [D] §6.4 |
| P0 | Terminal copy/paste: Ctrl+Shift+C/V, Shift+Insert, Ctrl+C copies selection, Ctrl+V pastes, right-click copy/paste, copy on select (all switchable) | [D] §3.4 |
| P0 | Snippets: alias, command, variables `${var}` with defaults/ask, scope (all / tag / group / server) | [D] §6 |
| P0 | Command palette (Ctrl/⌘K): snippets, hosts, actions; Enter run / Ctrl+Enter paste | [D] §6.3 |
| P0 | Snippet bar in Terminal view, filtered by server tags | [D] §3.2 |
| P0 | Hotkeys per snippet with "Record" UI; global hotkey for palette | [D] §6.4 |
| P0 | "Ask before running on PROD" | [D] §6.5 |
| P1 | Alias expansion in terminal (`paserve` + Tab) | [D] §3.2 |
| P1 | Workflows (ordered steps, stop on failure) | [D] §6.6 |
| P1 | Session restore on app start (which tabs/views were open; reconnect lazily on tab focus) | [D] §1.5 |
| P1 | Broadcast input to several terminals | [D] §3.6 |
| P2 | Snippet packs (Laravel, Docker, Git, systemd, Nginx), import/export | [D] §6.7 |
| P2 | Command-finished desktop notification | [D] §3.7 |

---

## v0.3 — Files & Docker (the differentiators) — **built**

| P | Feature | Spec |
|---|---|---|
| P0 | Files view + Files side panel (SFTP): browse, upload/download with progress, drag-drop | [D] §4 |
| ✅ P1 | Selected-file toolbar download; ZIP / Unzip on the server (Python 3 required) | [D] §4.2 |
| ✅ P1 | Browse server folders to select and save a log file | [D] §5.7 |
| P0 | "Follow terminal" (cwd via shell integration OSC 7 / OSC 133; no polling) | [D] §4.3 |
| P0 | Edit remote file locally (CodeMirror or external editor), auto-upload on save | [D] §4.4 |
| P0 | Docker view: container list grouped by compose project, `docker events` stream, actions start/stop/restart | [D] §5 |
| P0 | Container logs panel (follow while visible, `--since` gap fill on re-show, ring buffer, level filters, search) | [D] §5.3 |
| P0 | Shell into container → new terminal inside the same server tab | [D] §5.4 |
| P1 | Live container CPU/RAM via one streaming `docker stats` | [D] §5.2 |
| P1 | Quick commands per container (snippets scoped to a container) | [D] §5.5 |
| P1 | Services view (systemd): status, start/stop/restart, journal tail | [D] §5.6 |
| P1 | Logs view (server log files: tail -f with highlight) | [D] §5.7 |
| P2 | Processes view (top-N, kill) | [D] §5.8 |
| P2 | Sudo password fill from vault when `[sudo] password:` appears | [D] §3.8 |

---

## v0.4 — Dashboard & Refresh Engine — **built**

| P | Feature | Spec |
|---|---|---|
| P0 | `server_snapshots` cache; Dashboard renders from DB only | [S] §4.5 |
| P0 | Dashboard tab: group tabs (All + groups), cards, "Synced X ago", stale fading | [D] §8 |
| P0 | Sync now — scoped to the selected tab; per-card sync | [D] §8.2 |
| P0 | Auto-sync switch scoped to tab; Mixed state on All with confirmation | [D] §8.3 |
| P0 | Refresh settings inheritance global → group → server (Inherit / Auto / Manual / Never), interval, what to collect | [S] §4 |
| P0 | RefreshEngine: concurrency, timeouts, backoff, pause conditions, Locked handling | [A] §4.4, [S] §4.4 |
| P1 | Needs-attention list from last snapshots (thresholds configurable) | [D] §8.4 |
| P1 | Overview view inside server tab (charts from live metrics history) | [D] §2.3 |
| P2 | Right-click group → sync / auto-sync / interval | [D] §8.5 |

---

## v0.5 — Backup, Sync & Imports

| P | Feature | Spec |
|---|---|---|
| ✅ P0 | Encrypted backup file `.rookerybackup` (Argon2id + XChaCha20): Save / Show in folder / Copy file, Import with Merge or Replace | [S] §5 |
| ✅ P0 | Device sync (PC ↔ laptop) through a cloud-synced folder (Google Drive / OneDrive / Dropbox): one file per device, newest wins, deletions travel, auto sync | [S] §5.3 |
| P2 | Built-in Google Drive (OAuth) — only if the sync folder is not enough | [S] §6 |
| ✅ P0 | Sync status chip in the title bar ("Synced 2 min ago", "Synced · 3 added") | [D] §1.1 |
| ✅ P1 | Import from `~/.ssh/config`, MobaXterm `.mxtsessions`, PuTTY registry (built in v0.6) | [S] §7 |
| P1 | Port-forwarding manager (Tunnels page) with on/off switches | [D] §10 |
| P1 | Jump host / bastion | [S] §1, [D] §7 |
| P1 | SSH key generator + "copy key to server" | [D] §7.4 |
| P2 | Scheduled local backups to a folder | [S] §5.5 |

---

## v0.6 — Polish & release — **built**

| P | Feature | Spec |
|---|---|---|
| ✅ P0 | Independent Windows/macOS/Ubuntu release builds with per-platform manifests and compatible legacy updates; Ubuntu x64 packaging and CI (runtime verification pending) | [U] |
| ✅ P0 | Auto-update: signed updates from GitHub Releases + `latest.json`, banner with notes, check on start (can be off), CI release workflow | [A] §2, [U] |
| P2 | Paid code signing (Windows certificate, Apple notarization) — optional, removes the first-install warning | [U] §1.1 |
| ✅ P0 | Settings page (refresh defaults, theme, fonts, shortcuts, auto-lock time, logs, triggers, hotkey, about) | [D] §11 |
| ✅ P1 | Session logging to file (all servers or per server, retention) | [D] §3.9 |
| ✅ P1 | Triggers (highlight ERROR/WARN or custom regex; optional notify) | [D] §3.10 |
| ✅ P1 | Bulk edit / move hosts; duplicate host | [D] §7.3 |
| ✅ P2 | System-wide show/hide hotkey (Quake-style). Window blur skipped: the solid Slate Blue theme would hide it | [D] §3.11 |
| ✅ P2 | Onboarding: first-run welcome (add / import / join another device) | [D] §12 |
| ✅ P1 | Importers: MobaXterm, PuTTY, `~/.ssh/config` (moved up from v0.5) | [S] §7 |

---

## v0.7 — SQL connections — **built (0.7.0, the core)**

| P | Feature | Spec |
|---|---|---|
| ✅ P0 | Engine: PostgreSQL + MySQL/MariaDB (streaming results, cancel, timeout, read-only, transactions) | [Q] §4 |
| ✅ P0 | Database view inside a server tab (through the server's SSH session, loopback forward) | [Q] §2.1, §4.1 |
| ✅ P0 | Database tabs: saved connections in the sidebar, direct / through a server / SSL, quick-connect URLs | [Q] §2, §3 |
| ✅ P0 | Schema tree, SQL editor (CodeMirror, completion), results grid, Messages, CSV | [Q] §2.2, §5 |
| ✅ P0 | PROD safety: read-only by default, Allow changes (15 min), Commit / Rollback, risky-statement confirm (typed name on PROD), row cap | [Q] §6 |
| ✅ P1 | Connections in backup & device sync (passwords encrypted) | [Q] §3.2 |

## v0.7.1 — SQL shortcuts — **built (0.7.1)**

| P | Feature | Spec |
|---|---|---|
| ✅ P1 | Docker "Open in SQL" for postgres / mysql / mariadb containers | [Q] §2.4, §10.4 |
| ✅ P1 | Import a connection from a Laravel `.env` (local file or via SFTP; the password only when ticked) | [Q] §2.4, §10.4 |
| ✅ P1 | Find databases on this PC (port probe + local Docker) | [Q] §2.4, §10.4 |
| ✅ P1 | Query history per connection (local only, last 200, clearable) and "Save as snippet" (SQL snippets) | [Q] §3.1, §10.4 |
| ✅ P0 | Tables like HeidiSQL: Structure / Data tabs, sort, filters, WHERE, columns, row detail, foreign-key jumps; SSH / SQL sidebar switch | [Q] §10.6 |
| P2 | Edit cells in the grid | [Q] §1 |

## v0.8 — Editor — **built (0.8.0)**

Git workflow (unreleased): built a lazy per-server Git view with remembered folders, cached status/diffs, staging/commits, local branches, fetch/pull/push/publish, stashes and conflict resolution through the existing editor. Rust enforces confirmation for every production mutation; no Git subscriptions or polling.

Git workspace refinement: compact repository dropdown and single changes panel, editable working-tree diff with version-aware Save / Save & stage, read-only staged diffs and bounded first-open discovery under the configured folder. Unsaved drafts share Editor buffers and survive navigation.

Visibility and operation hardening: persisted live metric intervals / Off, Overview-only automatic snapshots, backend production mutation guards, explicit external-edit uploads, bounded Docker retries and bounded Yesterday/time-range log history are implemented.

Database file operations (local, unreleased): Export / Import / Backups dialogs, native PostgreSQL/MySQL/MariaDB streaming, table selection/storage estimates, local or SSH-server paths, cancellable progress, PROD checks and checksum-tracked Rookery backups are implemented. Mock/local-fixture validation passes; actual database restores and cross-platform client availability remain unverified. No release or version bump is part of this work. See [native database file operations](07-SQL-CONNECTIONS.md#native-database-file-operations).

Git layout refinement: persistent panel/diff resizing, compact collapsible folder tree with staged/working-tree actions and a saved flat-list toggle. The existing servers sidebar can shrink to 104 px and persists its width.

| P | Feature | Spec |
|---|---|---|
| ✅ P0 | Editor view: folders, tabs, pinned files, Open path, Files → Edit in Rookery | [E] §1 |
| ✅ P0 | Safe save: SHA-256 version check, local backup first, atomic replace for own files / in place for others, read-back check, sudo save | [E] §4, §6 |
| ✅ P0 | Changed on the server: focus check, auto-reload of clean tabs, three-way merge, PROD review | [E] §5 |
| ✅ P1 | Languages, Format (Prettier, `.env`), problems while typing (JSON, YAML, `.env`), Hide values, History | [E] §3, §6 |
| ✅ P1 | Database view: Remember password (vault), saved logins per server | [Q] §2.1 |
| P2 | Docker "Edit compose file", new file, edit inside containers | [E] §9 |

---

## v1.0 — Android (then iOS)

| P | Feature | Spec |
|---|---|---|
| P0 | Android 0.1.0-beta adds an independent signed ARM64 release and GitHub updates. Physical device validation remains open. | [Three phases](05-MOBILE-TABLET.md#android-integration--three-phases) |
| P0 | Lock (PIN, fingerprint, Android Keystore) | [M] §3 |
| P0 | Dashboard home with group chips, Sync, Auto-sync, Wi-Fi-only, low-battery pause | [M] §4 |
| P0 | Server screen: health, Containers, Logs, Terminal with key bar | [M] §5 |
| P1 | Restore from Drive on first run | [M] §6 |
| P2 | Background check every 15+ min (WorkManager) + local notifications | [M] §7 |
| P3 | Home-screen widget (native Kotlin), push alerts via optional agent/integrations | [M] §7 |

---

## This computer — implemented (unreleased)

The Database view discovers running MySQL, MariaDB and PostgreSQL instances on standard loopback and published local Docker ports. Detected connections use the existing SQL vault entry when saved.

Native local workspace above the SSH host list: default-enabled Settings toggle, visible-Overview metrics, existing local terminals, bounded local Files/Editor, argv-native Git/Docker and saved loopback SQL connections with database export/import. No Services or Logs tabs and no localhost SSH requirement. Restore/disable preserve lazy collection and user work. See [desktop behavior and limits](03-DESKTOP-FEATURES.md#141-this-computer--native-local-workspace). macOS core/shell checks and fixture/UI tests pass; live system/Docker/database checks and Windows execution are not verified here.

## Explicitly out of scope (v1)

X11 server, RDP, VNC, Telnet/serial, Mosh, team sharing, AI assistant, plugins/macros.

---

## Order of implementation inside v0.1 (first 3–4 weeks)

1. `rookery-core`: db + vault + model types → tests.
2. `rookery-core`: ssh ConnectionManager + PTY channel + metrics collector → integration test against a Docker sshd.
3. `rookery-tauri`: commands/events for the above; `ts-rs` export.
4. Frontend shell: lock → hosts list → tab bar → server tab → Terminal view.
5. Subscriptions engine + stats bar. Verify every rule in [A] §5 by hand and with tests **before** adding any other view.
