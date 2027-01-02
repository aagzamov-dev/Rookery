# 03 — Desktop Features (Windows, macOS & Ubuntu)

Android uses a separate [mobile frontend](05-MOBILE-TABLET.md). The phone uses remote SSH shells and shares the clipboard plugin. Local shells stay on desktop. Android supports confirmed Docker start, stop and restart, system journal and container logs.

Every section says **when it loads**, **what it keeps**, and **what it costs the server**. If a section does not say "loads on open", it loads only when the user opens it.

Implemented stabilization: SQL Reconnect interrupts stalled work without replaying it; file/log lists are virtualized, SQL sidebars are resizable, Settings offers control density and reviewed diagnostics, and uploads use private staged files. See [validation, budgets, and platform limits](09-PRIORITY-1-STABILIZE-AND-OPTIMIZE.md#implementation-record--2026-10-25).

---

## 1. App shell

### 1.1 Title bar
- Logo + name, quick-connect/search field (center), sync status chip ("Synced 2 min ago" / "Syncing…" / "Synced · 3 added" / "Sync problem" / "Local only · not backed up"), native window controls.
- Chip click → Backup & sync page tab.

### 1.2 Quick connect / search (Ctrl+K also opens the palette)
- `user@host[:port]` + Enter → creates a temporary host (not saved unless the user clicks "Save") and opens a server tab.
- Plain text → searches hosts, snippets, open tabs.

### 1.3 Icon rail (always visible)
Hosts · Dashboard · Snippets · Tunnels · Hosts & identities · Keyboard shortcuts · Backup & sync · (spacer) · Lock · Settings.
- Hosts toggles the host list panel. Others open/focus their **page tab**.

### 1.4 Host list panel (collapsible, remembers width)

Drag the sidebar edge or focus it and use Left/Right to resize. Width is saved on this device; the minimum is 104 px (default 252 px). Narrow sidebars wrap their toolbar and truncate labels while retaining host tooltips and a production marker.
- Groups (nested, collapsible) with color square and count; hosts with status dot.
- Status dot = **last known** state from the DB (`server_snapshots`) or live session state if a tab is open. **No pinging** in the list.
- Click host → open/focus its server tab. Double-click → same but forces Terminal view.
- Right-click host: Open, Open in new terminal, Sync now, Edit, Duplicate, Move to…, Refresh setting (Inherit/Auto/Manual/Never), Delete.
- Right-click group: Sync group, Auto-sync on/off, Interval, Edit, Add host, Collapse all.
- Drag & drop to reorder / move between groups.
- Filter box filters by name, address, tag.
- Labels: PROD = red tag + red tab top border; STAGING amber; others by group color.

### 1.4.1 This computer — native local workspace

- **This computer** sits above SSH groups and is enabled by default. Settings → This computer hides the entry and pauses its workspace requests. An already open workspace, editor drafts, SQL sessions and running terminals/jobs remain until explicitly closed. Closing asks about dirty editor files and SQL transactions through the same guards as server tabs.
- Opens one cohesive tab with **Overview, Terminal, Files, Editor, Git, Docker, Database**. There are no Services, Processes, Logs or server Settings views. Docker container logs remain inside Docker. No SSH connection, localhost host entry or SSH installation is needed.
- **Overview:** native CPU, RAM, disk space for the home volume, network rates and uptime on macOS and Windows. CPU/network rates need a second sample; load averages are omitted on Windows. Collects only while Overview and the unlocked window are visible, using Settings’ live metrics interval/Off. It never scans processes or starts Docker/database discovery. Returning resumes with a fresh baseline.
- **Terminal:** discovers installed shells only when opening Terminal or the + menu. Select zsh/login shell, PowerShell or another installed shell and Start terminal. Folder actions launch with native cwd; container shells use native Docker argv. Existing standalone local terminal tabs remain available.
- **Files / Editor:** native local directory browsing, new folders, exclusive rename and confirmed delete; drive and UNC paths are supported. Text reads are bounded to 20 MiB, editable content to 5 MiB; nonregular/binary/non-UTF-8 files are refused. Saves preserve UTF-8 BOM/EOL, compare the opened hash, back up the previous bytes and prepare a sibling replacement before checking again. Conflicts retain the draft. Local elevated saves, SSH transfers and archive actions are unavailable; Open with default app opens the actual local file.
- **Git:** add/browse an explicit repository, then reuse the existing Git status/diff/stage/commit/branch/remote/stash/conflict UI and editor drafts. Commands use native argv on both platforms, with bounded output/timeouts and interactive credential prompts disabled. Destructive actions require confirmation. Local repository folders/editor pins/tree roots stay on this device.
- **Docker:** uses the installed CLI with local-only endpoints: Windows `npipe:////./pipe/docker_engine`; macOS `~/.docker/run/docker.sock` when present, otherwise `/var/run/docker.sock`. Ambient Docker host/context/TLS overrides are removed for reads, actions, logs and container shells. Remote and alternate contexts such as Colima are intentionally not used. Missing CLI/stopped daemon shows a status and **Reload Docker**, with no retry loop. List/events/stats/container logs run only in visible Docker; background streams are killed on unsubscribe. Container quick-command snippets remain a remote-server feature.
- **Database:** opening the view scans standard IPv4 loopback ports and ports published by local Docker for MySQL, MariaDB and PostgreSQL. Scan again refreshes the list. Select a result to set up the login with the existing connection dialog, which saves the password in the vault. Saved direct localhost/127.0.0.1/::1 connections open in the embedded SQL workspace, including Export, Import and Backups. Manual connections cover other addresses and ports.
- Restored This computer tabs always reopen at a paused Overview, including when automatic remote reconnection is enabled. Hidden views keep their UI state; passive collectors stop. Commands, terminals, SQL sessions and jobs already explicitly started retain their normal lifecycle.

### 1.5 Tab bar
- Mixed **server tabs** (dot + name + env tag) and **page tabs** (icon + name). Close ×, middle-click close, drag to reorder, Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+W.
- One tab per server. Opening an already-open server focuses its tab.
- **Session restore**: on start, tabs and their active view are restored **without connecting**. A server tab shows "Disconnected · click to connect" until focused (or until "auto-connect restored tabs" is enabled in Settings).
- Closing a server tab: drops all leases → session closes after 30 s grace; all view state freed.

---

## 2. Server tab

### 2.1 View bar
`Overview · Terminal (n) · Files · Editor · Git · Docker (•) · Database · Services · Processes · Logs · Settings` + right side: terminal switcher (shell 1 / shop-app-1 / +), Split, Files panel toggle.
- Views are **lazy-mounted on first click and kept mounted hidden** afterwards.
- Start view per server/group setting (default Terminal).
- Docker dot: amber/red if last known state had problems (from snapshot or live events).

### 2.2 Stats bar (bottom, server tabs only)
- CPU % + sparkline, RAM used/total, Disk % (root), Net ↓↑, uptime, SSH latency, tunnel summary.
- Source: `metrics` subscription every 3 s **only while this tab is active and the window is visible**. Switching tab pauses it; the last values stay displayed (greyed after 30 s without updates).
- Click → Overview view.

### 2.3 Overview view
- Larger cards + uPlot charts for CPU/RAM/Disk/Net/Load from the **in-memory history** (15 min) collected by the same `metrics` subscription. No extra server cost.
- Quick facts (OS, kernel, Docker version, IPs) collected **once** on first open (`uname -a; cat /etc/os-release; docker --version; hostname -I`) and cached for the tab lifetime.

---

## 3. Terminal view

### 3.1 Core
- xterm.js + WebGL renderer, unicode11, search (Ctrl+F), web-links, image addon (Sixel/iTerm).
- Multiple terminals per server (switcher in the view bar); split horizontally/vertically with react-resizable-panels; each split is its own PTY channel on the same SSH session.
- Scrollback 10 000 lines (configurable). Output flow control to keep the UI responsive under `cat bigfile`.
- Terminal instances are created once and kept alive while the tab exists; on view/tab re-show `fit()` + resize is sent to the PTY.

### SSH recovery and persistent terminals

- Choose **New terminals** in the host editor. Existing hosts keep standard SSH. New hosts use Automatic, which prefers tmux and falls back to standard SSH when tmux is unavailable. Persistent requires tmux. Install tmux with the remote server’s package manager if needed. Rookery never installs it. Local and Docker shells keep their existing paths.
- **+** uses the host preference. The arrow next to it opens a standard or persistent terminal explicitly. **tmux** lists the remote account’s default tmux server, including sessions started outside Rookery. Open or attach, rename, detach this tab, or confirm termination of a whole session. Other clients may be connected to that same session.
- Closing a tmux tab detaches the client. Commands and shells keep using server resources until they exit or the session ends. Rookery hides the tmux status line only for sessions it creates. A reboot, server cleanup or a stopped tmux server can end them.
- With **Auto-reconnect** on, an unexpected disconnect reopens the selected remote terminal when SSH is available. Hidden terminals wait until selected. A standard SSH terminal gets a new shell and cannot establish whether the old command finished. Check the outcome before running it again. Persistent terminals reattach by identity. A missing session is reported without creating a replacement. Intentional exits stay closed.
- **Restore terminals with server tabs** saves the selected terminal and session references locally with normal tab restore. With automatic startup connections off, select the restored server or Terminal to connect. A detached session can always be found through **tmux** while it is still running.

### 3.2 Snippet bar + alias expansion
- Bar above the terminal shows snippets whose scope matches this server (all / tag / group / server), grouped by pack. Click → run (or paste only, per snippet setting). Hover shows the full command.
- Alias expansion: typing an alias followed by **Tab** (configurable: Tab or `;` prefix) replaces it with the command locally **before** sending to the server. Implementation: a local input buffer mirrors the current line (from keystrokes since last Enter); on Tab, if the buffer equals an alias, send backspaces + command. Never intercept anything else.

### 3.3 Appearance
- Theme per server/group/global; iTerm2 color scheme importer (`.itermcolors` → xterm theme). Font family/size, ligatures, cursor style, padding, optional background transparency/vibrancy.
- PROD tint: subtle red top border + red tab marker (never changes terminal colors so logs stay readable).

### 3.4 Copy, paste and safety
- Copy: Ctrl+Shift+C / Ctrl+Insert (⌘C on macOS). Paste: Ctrl+Shift+V / Shift+Insert (⌘V). All rebindable.
- Windows/Linux options (Settings › Terminal): Ctrl+C copies when text is selected (otherwise it still interrupts), Ctrl+V pastes, right-click copies the selection or pastes, copy on select.
- Every paste path (keys, right-click, OS menu) uses the system clipboard plugin and the multi-line warning: "Paste N lines into prod-api-01?" with a preview; PROD servers get a red warning. Bracketed paste is used when the shell supports it.
- "Ask before running on PROD" for snippets (on by default).

### 3.5 Local shell
- Local tab kind: PowerShell / cmd / WSL / zsh via portable-pty. Appears in tab bar with a terminal icon, no stats bar.

### 3.6 Broadcast
- Cycle between the current tab, all tabs and off. Local and remote terminals show the recipient count and a **Stop** control. Paused local workspaces and disconnected shells do not receive input. Opening, closing or reconnecting a shell in scope stops broadcast so a new shell cannot join without a new decision. Pasting a snippet into one terminal stops broadcast in that scope so the paste and the next Enter stay in the selected pane.

### 3.7 Command finished notification
- With shell integration (OSC 133), a command that ran > N s (default 20) and finishes while the app/tab is not focused sends a desktop notification with exit status.

### 3.8 Sudo helper
- When the terminal offers **Fill sudo password from vault**, use the button or press **Ctrl+Shift+Y** on Windows/Linux or **⌘+Shift+Y** on macOS. Existing shortcuts and snippets take priority over this default. Set a different shortcut in **Shortcuts → Terminal**.
- Enable automatic sudo for a server from **Docker** or **Images**. Both views use the available login credential. A new password saves to the vault by default. Clear the checkbox to keep it for the current unlocked session only. With automatic sudo enabled, the editor also retries permission-denied file opens using the available credential.

### 3.9 Session logging — built (v0.6)
- Settings › Session logs ("all SSH sessions") or the server editor's "Log sessions".
- Each session is saved to `%APPDATA%\Rookery\logs\<server>\<YYYY-MM-DD_HH-MM-SS>[_container].log`: plain text, escape codes removed, redrawn lines (progress bars) collapsed, `[HH:MM:SS]` per line. Only output is saved, never input.
- "Keep logs for" 7 / 14 / 30 / 90 / 365 days or forever; cleaned on start. "Open logs folder" button.

### 3.10 Triggers — built (v0.6)
- Settings › Terminal triggers: list of regex patterns with a colour (red / yellow / green / blue / purple), match case, notify, on/off. Defaults: ERROR | FATAL | CRITICAL | PANIC | Exception | Traceback | failed (red), WARN | WARNING | DEPRECATED (yellow).
- A match gets a faint band behind the line (xterm decoration, tinted toward the theme background) and a mark in the scrollbar. The output stream is never rewritten.
- Only completed lines of the normal screen are scanned, so vim / htop are untouched. A scrollback marker keeps the position when old lines are trimmed.
- Notify: a desktop notification when you're in another tab or app, at most once per 30 s per trigger.

### 3.11 Extras
- Built: a system-wide hotkey (Settings › System-wide hotkey). Pressed in any app, it brings Rookery to the front and focuses the terminal, or opens a local shell if nothing is open. Pressed again, it minimises Rookery.
- Skipped: window vibrancy (it doesn't show through the solid Slate Blue theme).

---

## 4. Files view & Files panel (SFTP)

### 4.1 Loads on open
- First open of Files view or Files panel opens **one SFTP channel** on the existing session. Lists the start folder (server setting) or the terminal cwd if "Follow terminal" is on.
- Directory listings cached per path for the tab lifetime; re-show within 60 s does not re-list; manual refresh button; auto-refresh after own uploads/deletes.

### 4.2 UI
- Panel (right of terminal, resizable) and full view share one component. Columns: name, size, modified, perms (view only). Virtualised. Breadcrumb path, hidden files toggle, sort.
- Actions: upload (drag-drop, picker), download, new folder, rename, delete (confirm), chmod, copy path, open in terminal (cd), edit.
- Selecting a regular file shows Download in the toolbar. Selecting a file or folder shows ZIP; a selected `.zip` shows Unzip instead. Name the new sibling archive or extraction folder; existing destinations are refused. These operations run over SSH with Python 3 on the server. Symbolic links, special files, and unsafe extraction paths are refused; failures can leave partial output for inspection.
- Up to four file transfers can run at once. Regular file uploads verify the remote partial file before resuming after an SSH disconnect. Recursive folder uploads appear during scanning and count toward the same limit. Cancel, lock and quit stop further work. A file already being published may finish. Folder uploads do not resume. If only part of a batch starts, the accepted transfers remain visible.

### 4.3 Follow terminal
- Uses OSC 7 (cwd) reported by the prompt. The Files panel offers "Turn on", which (after showing the exact lines) appends a marked block to `~/.bashrc` / `~/.zshrc` once; it takes effect in new terminals. **Never** runs `pwd` or polls. Following only moves a browser that is already open — it never opens SFTP by itself.

### 4.5 Implementation notes (v0.3)
- One SFTP channel per server via `russh-sftp`, opened on first use, closed when the tab closes. Listings cached 60 s.
- Uploads: toolbar button (file picker) or drag files from the OS onto the browser. Folders are skipped for now.
- Downloads: save dialog, written to `<name>.rookerypart` and renamed when complete.
- **Edit locally** opens a private working copy for files up to 20 MiB. Reopening the same host and remote path while the editing session is active preserves pending changes. If there is a conflict, **Open local copy** keeps the draft. Use **Download** to compare a separate server copy before deciding whether to overwrite. After restart, **Edit locally** can reopen one matching pending draft or conflict. The path, server address, port, login and host key must match. Multiple candidates stay on disk for manual review. Older copies without recovery metadata stay untouched.
- Delete asks first; folders are deleted with `rm -rf` on the server after a red confirmation.

### 4.4 Edit locally
- The built-in way is now the **Editor** view (double-click a file in Files): see [08-EDITOR.md](08-EDITOR.md). Edit locally stays for big files and your own programs.
- Double-click text file → download to a temp dir → open in built-in CodeMirror tab or external editor (setting). A local watcher reports pending saves without contacting the server. Review upload sends changes explicitly; production requires confirmation and conflict checks compare both file contents and modification time. If the destination changes again after a conflict, review it again before overwriting. Locking preserves local drafts and prevents uploading. If a download finishes after lock, reopen the file explicitly after unlocking.

---

## 5. Docker, Services, Logs, Processes (all inside the server tab)

Current limits: Docker startup/relist failures pause until explicit Reload Docker; event/stats streams have at most three attempts. Stats start only after a successful list. Shared one-shot SSH commands reject combined output over 8 MiB and close their channels on errors, timeout and cancellation.

Logs offer Latest/live, Yesterday and a custom local time range. History reads occur only on explicit selection/Load while visible and stay separate from live resume cursors. Docker uses native since/until plus tail 2,000. File history reads only the last 2 MiB (up to 20,000 lines), recognizes ISO and YYYY-MM-DD HH:mm:ss timestamps, then keeps the newest 2,000 matching lines; unzoned timestamps use the computer’s time zone. Continuations inherit the preceding recognized date. History is always labeled partial; rotated files are not scanned. Live starts/resumes with up to 500 Docker lines or 200 file lines, retaining at most 5,000 lines / 4 MiB per stream. Follow bottom can be paused and resumed; trimmed history is indicated.

Settings → Live server metrics persists Off or a 3/5/10/30/60-second interval. Collectors require the active connected tab, focused visible window and unlocked vault. Opt-in automatic snapshots additionally require the Overview view and metrics on. Other hosts refresh only through explicit Sync now.


### Git view (unreleased)

- Opens only when selected. A repository dropdown replaces the folder sidebar; **+** opens a dialog for a manual server path, remote folder browsing or removal of the current saved entry. Saved folders remain separate per server and canonical repository roots are deduplicated.
- On the first Git open per server, check the configured start folder. If it is not a working tree, inspect only its child/grandchild directories, skipping symlinks and dependency/build/cache folders. Discovery stops after 120 directory probes, 24 repositories or 15 seconds; it does not descend into repositories. A persisted marker prevents repeating discovery on later opens/reloads, including empty or failed attempts. Existing saved folders are preserved.
- Status and diffs stay cached until Reload or a Git mutation; there are no Git timers, subscriptions or automatic fetches. Hidden views do not start requests. Normal reads have a 30-second timeout and 4 MB output cap.
- One changes panel has a compact commit message at the top (grows from one to three lines) and a collapsed stashes section pinned at the bottom. Larger plus/minus buttons stage/unstage individual files; the wide diff remains the main work area.
- The changes panel and the divider between diff panes can be dragged or adjusted with the keyboard; widths/ratio survive app restarts. Resizing updates the existing CodeMirror panes, preserving editor state. The panel leaves room for the diff even with a wide servers sidebar.
- Changes default to a compact folder tree with collapsible **Staged**, **Conflicts** (when present) and **Changes** sections. Folder rows expand/collapse, file rows show basenames and full-path tooltips. The tree/list toggle beside Commit restores the previous flat-path view and remembers the choice. Actions remain scoped to their staged/working-tree section, including files present in both.
- The green working-tree side is editable before staging. **Save** writes through the existing version-aware editor backend; **Save & stage** saves successfully before staging. BOM and line-ending metadata are preserved. Staged diffs are strictly read-only. Drafts share the existing Editor buffers and survive file/repository/view switches; dirty drafts block reload and mutations that could use or replace their content. A stale-version save writes nothing and retains the draft for resolution in Editor. Every production save and staging action requires its own confirmation.
- Switch local branches, create a branch from HEAD, fetch, pull with fast-forward only, push, or publish a new branch to a configured remote. Uses the server's configured Git authentication; interactive credential prompts are disabled. Git 2.23+ is required for switch/restore.
- Create stashes including untracked files, list them and use **Apply** to restore changes while keeping the stash. If another Git client changes the selected position, refresh and select the stash again. Apply uses the selected object ID. Manage deletion directly in Git. Rookery disables Pop and Drop because another writer can move a stash between checking its position and deleting it. Conflicts show ours/theirs; open in the existing editor, save, return and Reload, then Resolve to stage the file. Existing unsaved editor buffers are preserved and must be saved or closed before mutations that use/change repository files. Finish a merge by committing; continue or abort a rebase, or abort a merge.
- Every production Git mutation, including stage, fetch and stash actions, asks for confirmation and Rust validates the saved host environment before execution. Production editor saves enforce the existing review server-side. No force push, hard reset or implicit conflict overwrite.

### 5.1 Docker view — loads on first open
- First open: `docker ps -a --format json` + compose grouping (`com.docker.compose.project` label; `docker inspect` batch once, cached).
- Then: subscribe to `docker.events` (push; keeps list state correct at zero polling cost) — stays on while the server tab exists.
- Table grouped by compose project: status dot + name + state text, image, CPU, Memory, ports, actions (Logs, Shell, Restart, Stop/Start, …more: remove, inspect, copy id).
- Filter box, "Problems" filter (restarting, exited non-zero, unhealthy).
- Actions ask for confirmation on PROD (type container name for Remove).
- If `docker` is missing or permission denied → friendly empty state with the exact fix (`usermod -aG docker <user>`).

### 5.2 Live CPU/RAM per container
- Subscribe to **one** streaming `docker stats --format json` only while the Docker view is visible. Hidden → process killed; last values stay.

### 5.3 Logs panel (right of the container table)
- Opens for the selected container. Starts `docker logs --tail 200 -f` **only while visible**. On hide: stop follow, keep ring buffer (5 000 lines), remember last timestamp. On re-show: `--since <last_ts>` to fill the gap, then `-f` again.
- Level detection (ERROR/WARN/INFO via regex, configurable), filter chips, search, pause, download to file, wrap toggle.

### 5.4 Shell into container
- Creates a new terminal **inside the same server tab** named after the container: `docker exec -it <id> sh -c 'command -v bash >/dev/null && exec bash || exec sh'`.

### 5.5 Quick commands per container
- Snippets with scope "container" (match by name pattern or compose service). Run via `docker exec` in a new terminal or inline (output shown in a drawer).

### 5.6 Services view — loads on open
- `systemctl list-units --type=service` once (cached 30 s); manual refresh; no polling. Filters: All / Running / Failed.
- Start / stop / restart open a new terminal in the server tab running `sudo systemctl …` so the user types the sudo password there (never stored or sent in the background); PROD asks first. "Journal" opens `journalctl -u <svc> -f` in a new terminal.

### 5.7 Logs view (server log files)
- Browse files opens an SFTP folder picker. Open folders or enter an absolute folder path, then click a regular file to save its path and start following it. The picker starts beside the current log, in the server's start folder, or in `/var/log`.
- Favorites per server (e.g. `storage/logs/laravel.log`, `/var/log/nginx/error.log`) + browse via SFTP. `tail -n 200 -f` only while visible, same gap-fill logic as 5.3 (by byte offset). Same highlighting/search UI.

### 5.8 Processes view — loads on open
- `ps` top-40 by CPU; optional 5 s refresh while visible; kill with confirmation.

---

## 6. Snippets page tab & command palette

### 6.1 Library
- Left: list grouped by pack/tag with search; right: editor. Import/Export packs (JSON).

### 6.2 Snippet fields
- Name, alias (unique), command (multi-line ok), variables auto-detected `${name}` with default + "ask each run", scope (All / Tag / Group / Server / Container), run mode (Run / Paste only / New terminal), hotkey, "Ask before PROD", "Dangerous" flag, pack.

### 6.3 Command palette (Ctrl/⌘K, works on every tab)
- Sections: Snippets (scoped to the current server first), Workflows, Hosts (open tab), Actions (sync group, lock, new terminal, split, toggle files panel…), Open tabs.
- Enter = run/open; Ctrl+Enter = paste only; Tab = edit variables inline; ↑↓ navigate. cmdk-based.

### 6.4 Hotkeys
- **Keyboard shortcuts page** (icon rail › keyboard, or Settings › Keyboard shortcuts) lists every function, MobaXterm style, grouped: App, Tabs, Server views, Terminal, Copy & paste, Scroll & find, Font size, Files. Many have no default — pick a function and give it keys.
- Search by name or key; filters All / Has a shortcut / No shortcut yet / Changed by me. Click "+ Assign" / "+ Add", press the keys (Esc cancels, Backspace clears); several shortcuts per function; conflicts with other functions, custom keys or snippets are shown; reset per function or all.
- Presets: Rookery default, MobaXterm/PuTTY-like (select copies, right-click / Shift+Insert pastes, Ctrl+C/V go to the shell), Windows Terminal-like (Windows), iTerm2-like (macOS).
- Custom keys: a chord that types text into the active terminal (`\n` Enter, `\t` Tab, `\e` Esc, `\xNN` any byte) — e.g. `sudo !!\n`.
- Import / export the keymap as `rookery-keymap` JSON (overrides, custom keys, copy/paste options). Snippet hotkeys are listed on the page and edited in Snippets.
- Chords use physical keys (`KeyboardEvent.code`), so they work on any keyboard layout. Defaults use Ctrl on Windows/Linux and ⌘ on macOS. Stored in the local DB (`ui.keybindings`).
- One capture-phase dispatcher handles everything. Inside a terminal on Windows/Linux, plain Ctrl+letter goes to the shell (Ctrl+L, Ctrl+R, Ctrl+K…); app actions also have Ctrl+Shift versions that work there.
- Later (P2): optional system-wide shortcuts via tauri-plugin-global-shortcut (quake window).

### 6.5 PROD guard
- Snippets with "Ask before PROD" show a confirm dialog with the final command and the server name.

### 6.6 Workflows
- Ordered steps (snippets or raw commands), per step: continue/stop on non-zero exit (needs shell integration to read exit codes; otherwise "fire and forget" mode). Run in a new terminal with a step header line. Variables asked once.

### 6.7 Packs
- Built-in: Laravel, Docker, Git, systemd, Nginx. Users can export a pack and share the JSON.

---

## 7. Hosts & identities page tab

### 7.1 Tree (left)
- Groups and hosts with checkboxes for bulk actions; each row shows its effective refresh setting (`↻ 1m`, `Manual`, `Never`).

### 7.2 Host editor (center)
- General: name, address, port, group, tags, environment label.
- Login: identity (inherit from group or override), sudo password (vault), jump host.
- **Background refresh**: inheritance trail (Global → Group → Server), mode, interval, what to collect, desktop/mobile, Wi-Fi only. See 04 §4.
- When the tab opens: start view, start folder, terminal theme, auto-reconnect, keep-alive, log to file.
- Buttons: Test connection (opens and closes a session; shows latency, fingerprint, auth method), Open tab, Duplicate, Delete.

### 7.3 Bulk edit / move — built (v0.6)
- The Hosts table has checkboxes, select-all and a filter.
- With servers selected: Move to group, Set login, Environment, Add tag, Delete (confirm).
- Duplicate: a table row button, or right-click a server in the host list (Open / Open terminal / Edit / Duplicate). The copy opens in the editor.
- Import… (MobaXterm / PuTTY / ~/.ssh/config) opens a preview with checkboxes; servers already added are unticked. Folders become groups. Logins are shared per user + key file. Passwords are never imported.

### 7.4 Identities (right)
- Name, auth (password / key file / key stored in vault / agent), passphrase, sudo password, "used by N servers". Generate ed25519 key + "Copy public key to server" (runs `ssh-copy-id` equivalent over the existing session).

---

## 8. Dashboard page tab

### 8.1 Rendering
- Always from `server_snapshots` in SQLite. Opening the tab costs **zero network**. Cards: name, env tag, address/OS, CPU/RAM/Disk bars, containers running / restarting / unhealthy, failed services, "Synced X ago" (fades after 15 min, greyed after 2 h), mode pill (Auto 5m / Own 30s / On demand / Manual / Never), per-card ↻. Click opens the server tab; right-click: Open, Sync now, Open Docker, Edit server.
- A failed sync keeps the last good numbers on the card and shows the reason ("offline", "Needs password — add it to the identity", "Host key not confirmed yet").

### 8.2 Group tabs + Sync
- Tabs: All · each group (shows `↻` + interval when auto-sync is on). Selected tab = **scope**.
- "Sync now" syncs the scope (skips Never, marks Locked, never prompts). Button label reflects scope ("Sync Home lab"). Progress per card: queued → syncing → ok/failed/locked.
- Per-card ↻ syncs one server even if it is Never (explicit user action).

### 8.3 Auto-sync switch
- Reflects the scope: On/Off for a group; on All: On / Off / **Mixed (n of m)**. Changing on All asks for confirmation and applies to every group, keeping per-group intervals and per-server overrides.
- Interval selector appears for a group scope (30 s / 1 / 5 / 15 min). Global master pause lives in Settings and in the tray menu.

### 8.4 Needs attention
- Derived from the latest snapshots with thresholds (CPU > 85 % for 2 snapshots, Disk > 80 %, container restarting/unhealthy, offline > 1 h). Clicking opens the server tab on the right view.

### 8.5 Context menus
- Right-click group tab: Sync, Auto-sync on/off, Interval, Edit group. Remembered last selected tab.

### 8.6 Settings
- Host and group editors: "Dashboard sync" — Mode (Inherit / Auto / Manual / Never), Interval, Collect (basic / + Docker / + failed services); Inherit shows what it resolves to.
- Settings › Dashboard sync: master pause, keep syncing while minimised, default mode / interval / collect, servers at the same time (1–6), needs-attention thresholds.
- Keyboard: "Dashboard: sync the selected group" (no default; assign it on the Shortcuts page).

---

## 9. Lock screen

**Forgot PIN?** resets the device PIN with the master password and unlocks only after successful replacement. Disabled PINs require master recovery. New PINs use 4–6 digits and must be repeated; saved logins and the master password are unchanged.
- One PIN field, autofocus on show, numeric only, unlocks on the last digit, no Enter. Wrong → shake, clear, refocus, "n tries left". 5 wrong → 30 s wait; 10 → PIN disabled, master password required.
- Buttons: Windows Hello / Touch ID; "Use master password".
- Triggers: manual (Ctrl+L / rail), idle timeout, OS lock/sleep, app start. While locked all subscriptions are stopped and sessions stay open (configurable: close sessions on lock).

---

## 10. Tunnels page tab (v0.5)
- List of local/remote/dynamic forwards per server with on/off switch, status, bytes. A tunnel takes a lease on its server session. "Open in browser" for local HTTP forwards. Tunnel summary also in the stats bar.

---

## 11. Settings page tab

**Security → Change PIN** verifies with the current PIN or master password before replacing the PIN. Current-PIN verification shares the existing attempt limits and cooldown. The legacy setup command cannot replace an existing PIN.
- General: theme, fonts, start page, restore tabs, auto-connect restored tabs.
- Security: PIN length, biometrics, auto-lock idle, lock on sleep, close sessions on lock, clipboard clear.
- Refresh (global defaults): mode, interval, what to collect, concurrency, timeout, master pause.
- Terminal: scrollback, paste warning, shell integration install, triggers.
- Backup: export/import, Google Drive connect/backup/restore, scheduled local backup.
- Shortcuts: all app hotkeys editable.

## 12. Onboarding — built (v0.6)
- After the vault and PIN are set up, with no servers yet, a welcome dialog offers:
  - Add a server
  - Import my servers (MobaXterm / PuTTY / ~/.ssh/config)
  - I use Rookery on another computer (opens Backup & sync)
- It is shown once (`ui.onboarded`).

---

## 13. Databases — built (v0.7, shortcuts and history v0.7.1)
Look at a database and fix a problem quickly, on production too. Spec: [07-SQL-CONNECTIONS.md](07-SQL-CONNECTIONS.md).

### 13.1 Where
- **Server tab → Database** (Ctrl+8): a database on, or reachable from, that server, through its SSH session (loopback forward, nothing opened on the network). Fill engine, address as seen from the server (default 127.0.0.1), port, user, password → Connect. The password stays in memory; **Save** turns it into a saved connection.
- **Sidebar → Databases**: saved connections (🐘 PostgreSQL / 🐬 MySQL, MariaDB), env tag, 🔒 when it opens read-only. Click opens its tab (or switches to it), double-click / "Open in new tab" opens a second one. Right-click: Edit, Duplicate, Delete.
- **Quick connect**: the title-bar field takes `postgres://user@host:5432/db`, `mysql://root@localhost/shop`, `mariadb://…`, `ssh+mysql://<saved server>/db`. It opens an unsaved tab with **Save**. A password in the URL is kept in memory only.
- **Restore**: database tabs come back disconnected and connect on click. No password is ever written to the saved session.
- **Shortcuts in** (v0.7.1), see §13.5: Docker → **Open in SQL**, **Import from a Laravel .env** in the connection dialog, and **Find databases on this PC** (sidebar → Databases → 🔍).

### 13.2 Connection dialog
- Name, engine, environment, group; connect **direct** or **through a server**; host, port, user, password ("Saved. Type to change" / Forget), database.
- SSL: disable / prefer / require / verify-full (+ CA file). Default: off for this PC and through a server, prefer for other hosts. Direct + no SSL to another machine shows a warning.
- Safety: Open read-only (always on for PROD), row limit (500), timeout (30 s).
- **Test connection**: "Connected · PostgreSQL 16.2 · 38 ms".

### 13.3 The SQL tab
- **Toolbar**: Run (Ctrl+Enter: statement at cursor or the selection), Run all (Ctrl+Shift+Enter), Cancel (Ctrl+.), database switcher, 🔒 state, transaction state, time.
- **Schema tree** (260 px, filter, ↻, "Show system schemas"): tables / views with row estimates → columns (type, key, nullable, default) and indexes. Double-click a table adds `SELECT * … LIMIT 100` at the end of the editor and runs it. Right-click: Select top 100, Count rows, Insert column list, Show CREATE, Copy name.
- **Editor**: CodeMirror 6, Postgres / MySQL highlighting, completion from the schema, terminal font. The text is kept per tab on this device (`ui.sql.drafts`, not synced).
- **Results**: one tab per result set + Messages (rows affected, notices, errors). Virtual grid: numbers right-aligned, NULL greyed, long text cut with "…". Right-click: copy value / row / column / all as CSV or TSV. "500 rows (limit) · Load 500 more", CSV export. Postgres errors underline the position in the editor.

### 13.4 Safety
- PROD (or "Open read-only") connections are read-only **on the server**; switching it off in SQL is refused.
- 🔒 → **Allow changes for 15 minutes** (asks, names the connection) → countdown in the toolbar, then read-only again by itself.
- While changes are allowed, the first change opens a transaction: banner "Uncommitted changes · N rows" with Commit / Rollback. Closing the tab, locking (button / Ctrl+L) or switching database asks Commit / Roll back / Cancel. MySQL DDL warns that it commits at once.
- Risky statements (UPDATE / DELETE without WHERE, DROP, TRUNCATE, ALTER, GRANT / REVOKE, several statements with a change) ask first; on PROD you type the database name.
- Row cap, statement timeout and Cancel all act on the server. Idle sessions drop their connection after 10 minutes (never with a transaction open) and reconnect on the next run.

### 13.5 Shortcuts, history and SQL snippets (v0.7.1)
- **Docker → Open in SQL**: a 🛢 button on running `postgres` / `mysql` / `mariadb` (also `postgis`, `timescale`, `percona`) containers. One `docker inspect` fills the server's Database view: engine, user and database from the container's settings, address = `127.0.0.1:<published port>`, else the container IP. The password is **never** read from the container: the form names the variable that holds it (`POSTGRES_PASSWORD`…) and waits for you to type it. **Save** after connecting keeps it as a connection.
- **Import from a Laravel .env** (new connection dialog): **File on this PC…** or **On a server…** (server + path, read through SFTP; the connection is then "through that server"). Reads `DB_CONNECTION`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` (or `DB_URL`). `DB_PASSWORD` stays in Rust and is used only if you tick **Use the password from .env**; it is forgotten after 15 minutes or on lock. `DB_HOST=mysql` (Sail / compose service name) gets a hint to use 127.0.0.1 and the published port.
- **Find databases on this PC**: tries 127.0.0.1 on 3306, 3307, 5432, 5433 (300 ms each, in parallel) and the ports local Docker containers publish (`docker ps`). It reads the server's greeting, so it says "MariaDB 10.4.32" or "MySQL 8.4", and only lists ports that answer like a database. Each row: **Add MySQL on localhost:3306?** (XAMPP / Laragon: root without a password; Postgres: `postgres`; Docker: user / database from the container) or **Open** when it is already saved.
- **History** (toolbar → History): every run of this connection, newest first, with ✓ / ✗, rows and time. Click puts it into the editor, ▶ runs it, 🔖 saves it as a snippet. Local only (never synced or backed up), the last 200 per connection, **Clear** per connection; deleting a saved connection deletes its history. Scripts that mention a password (`PASSWORD`, `IDENTIFIED BY`) are not kept.
- **SQL snippets**: **Save as snippet** (toolbar; the selection or the whole editor) and the panel's **Snippets** tab (click = into the editor, ▶ = run). They are a separate kind on the Snippets page ("SQL query"): no alias, hotkey or scope, and terminals, the palette and container quick commands never run them.

Ubuntu 22.04+ x64 packages are built as `.deb` and AppImage. Local rename uses an atomic no-replace operation. Backup file clipboard copying is unavailable on Linux; use **Show in folder**. Device PIN uses the desktop Secret Service keyring. Ubuntu desktop runtime checks remain pending; see [release scope and verification](06-AUTO-UPDATE.md#ubuntu-scope-and-verification).
