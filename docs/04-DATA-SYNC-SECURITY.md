# 04 — Data, Refresh Engine, Backup & Security

---

## 1. Local storage

### 1.1 App data folder (one folder = full backup)
```
%APPDATA%/Rookery/  (Win)   ~/Library/Application Support/Rookery/ (mac)
├─ rookery.db            # SQLite: hosts, groups, identities(meta), snippets, snapshots, settings
├─ vault.bin          # encrypted secrets blob (passwords, keys, passphrases, tokens)
├─ keys/              # private keys stored by reference (optional, may also live in vault)
├─ logs/              # session logs (optional)
├─ cache/             # temp downloads for "edit locally" (cleared on start)
└─ editor-backups/    # the server's version before each Editor save (last 20 per file, 30 days; never synced or in backups)
```
Secrets are **never** in `rookery.db`; it holds only references (`secret_id`).

### 1.2 SQLite schema v1 (essential tables)
```sql
groups(id, parent_id, name, color, sort, identity_id, jump_host_id, theme, start_folder,
       refresh_mode, refresh_interval_s, refresh_collect, refresh_desktop, refresh_mobile, refresh_wifi_only,
       auto_sync_enabled)            -- group-level switch used by the Dashboard
hosts(id, group_id, name, address, port, env_label, tags_json, identity_id, jump_host_id, theme,
      start_view, start_folder, sudo_secret_id, auto_reconnect, keepalive_s, log_session,
      refresh_mode, refresh_interval_s, refresh_collect, refresh_desktop, refresh_mobile, refresh_wifi_only,
      sort, created_at, updated_at)
identities(id, name, username, auth_kind, key_path, secret_id_password, secret_id_key, secret_id_passphrase, secret_id_sudo)
known_hosts(host_id, key_type, fingerprint, first_seen, last_seen)
snippets(id, name, alias, command, vars_json, scope_kind, scope_value, run_mode, hotkey, ask_prod, dangerous, pack)
workflows(id, name, steps_json)
server_snapshots(host_id PRIMARY KEY, taken_at, ok, error, cpu, ram_used, ram_total, disk_pct, load1, uptime_s,
                 net_rx_bps, net_tx_bps, docker_json, services_json)   -- Dashboard reads ONLY this
snapshot_history(host_id, taken_at, cpu, ram_pct, disk_pct)              -- optional, 7 days, for small charts
settings(key, value_json)
tabs_state(json)                                                         -- session restore
```
Migrations with `rusqlite_migration`; schema version stored in `settings`.

---

## 2. Vault, PIN, keychain

### 2.1 Keys
- **Master password** (set once, strong) → `KEK = argon2id(master, salt, m=64MB, t=3, p=1)`.
- **Vault key** `VK` = random 32 bytes. Stored as `wrap(KEK, VK)` in `vault.bin` header.
- Secrets: `XChaCha20-Poly1305(VK, nonce, plaintext, aad=secret_id)`. Each secret has its own nonce.
- The same `VK` and format are used by **export files and mobile**, so one vault moves everywhere.

### 2.2 Fast unlock (PIN / biometrics)
- The PIN never encrypts the vault. On PIN setup: `PK = argon2id(pin, salt2)`; store `wrap(PK, VK)` **in the OS keychain** (Windows Credential Manager / macOS Keychain / Ubuntu Secret Service keyring / Android Keystore), never on disk.
- Unlock with PIN: read keychain entry → unwrap `VK`. A copied `vault.bin` + `rookery.db` is useless without the master password because the PIN-wrapped key only exists in the keychain of that machine/user.
- Biometrics: keychain item protected by Windows Hello / Touch ID; unlock = OS prompt → `VK`.
- `VK` lives only in memory, zeroized on lock.

### 2.3 PIN rules

- Settings → Security → Change PIN requires the current PIN or master password. Forgot PIN on the lock screen resets it with the master password in one verified operation. Existing PINs cannot be replaced through the first-run setup command. Failed verification or keychain writes preserve the previous lock state and PIN; current-PIN attempts use the same cooldown/disable policy as unlocking.
- 4–6 digits (user choice). Auto-submit on last digit; no Enter; autofocus on show.
- Attempts: 5 wrong → 30 s cooldown; 10 wrong → PIN entry disabled, master password required and PIN must be set again. Counter stored in keychain item metadata (not editable by deleting a file).
- The idle timer defaults to 10 minutes. The workspace and its modal dialogs hide immediately when locking starts. The user can retry a failed lock while the workspace stays covered. Unlock becomes available after cleanup. When a suspended window resumes, focus, page visibility and input events check the idle deadline before accepting activity. The first input after expiry is blocked. A successful unlock starts a fresh interval. OS screen locking is separate from this timer.

### 2.4 Threat notes
- Memory: secrets wrapped in `zeroize`/`secrecy` types; terminal buffers are not secret.
- Clipboard: optional auto-clear 30 s after copying a secret.
- Logs never contain secrets; session logging warns that passwords typed echo-off are not logged but commands are.

### 2.5 Known hosts
- First connect: show fingerprint (SHA256), ask to trust. A changed fingerprint blocks the connection. Verify it independently before choosing **Trust verified new key**. The approval must match the observed fingerprint, saved destination and previous pin.
- Passwordless setup requires an already trusted host. It verifies key login on a fresh connection before switching the host to the new identity. The original password identity remains available. Generated keys and installed public keys remain available if verification fails.

---

## 3. Connection reuse & lease rules (summary of 01 §4.1)
- One SSH session per host; channels multiplex terminals, SFTP, exec. Leases from: terminal, files view/panel, metrics subscription, docker streams, tunnels, sync job. Last lease → 30 s grace → close.
- Jump host sessions are shared and leased by the sessions that go through them.

---

## 4. Refresh Engine (Dashboard / mobile background data)

### 4.1 Setting shape (same at global, group, host)
```
mode:      inherit | auto | manual | never      (global has no 'inherit')
interval:  30s | 1m | 5m | 15m                  (used when mode = auto)
collect:   basic | basic_docker | everything     (basic = metrics; +docker = docker ps + stats --no-stream; everything = + services)
desktop:   bool    mobile: bool    wifi_only: bool (mobile)
```
Effective = first non-inherit walking host → group (→ parent groups) → global.
Global defaults: mode `auto`, 5 min, basic + docker. `auto` only means "follow the group's Auto-sync switch", and every switch starts **off**, so nothing syncs on its own until the user turns a group on. Hosts without a group have their own switch ("Ungrouped" tab).

### 4.2 Dashboard switches vs settings
- Group tab **Auto-sync switch** = `groups.auto_sync_enabled` (a master switch for that group). When ON, hosts whose effective mode is `auto` are scheduled; `manual` hosts are not; `never` hosts are never touched. When OFF, nothing in the group is scheduled.
- "All" switch: ON = set every group ON; OFF = every group OFF; shows **Mixed** otherwise. Confirmation required because it touches every group.
- Global master pause (Settings/tray) overrides everything without changing stored values.

### 4.3 Sync now
- Scope = selected tab. Collect each host in scope except `never` (skipped and counted) and hosts requiring an interactive secret (marked **Locked**). Per-card ↻ = explicit one-host sync, allowed even for `never`.

### 4.4 Scheduler
- A single tokio task owns a priority queue keyed by `next_due(host)`. Concurrency semaphore (default 3, max 6). Timeout 10 s per host (connect + collect). Reuses an open session if the host tab is open (adds a lease), otherwise opens a temporary session and closes it right after.
- Backoff: 3 consecutive failures → interval ×2 (cap 30 min) → reset on success. Offline hosts are probed with a 3 s TCP connect first to fail fast.
- Desktop automatic sync additionally requires the active connected server’s Overview, a focused visible window, an unlocked vault and live metrics enabled. It never opens unrelated hosts; explicit Sync now remains available. Master pause and per-group/server opt-in still apply. Mobile policy remains screen off / not Wi-Fi (if set) / battery < 15 %.
- A collect never prompts: missing passphrase/password → `locked`.

### 4.5 Snapshots
- Result → upsert `server_snapshots`; emit `sync:progress`. Dashboard store mirrors the table and renders instantly on tab open. "Synced X ago" from `taken_at`; fade at > 15 min, grey at > 2 h.
- Needs-attention derived from snapshots only.

### 4.6 Collect script (basic)
Two `metrics` samples 1 s apart in **one** exec (CPU delta needs two reads):
```sh
S(){ head -1 /proc/stat; cat /proc/net/dev; }; S; echo ---; sleep 1; S; echo ---; head -3 /proc/meminfo; cat /proc/loadavg /proc/uptime; df -P / | tail -1
```
`basic_docker` appends: `echo ---; docker ps -a --format '{{json .}}' 2>&1; echo ---; docker stats --no-stream --format '{{json .}}' 2>&1`.

---

## 5. Backup & device sync — **built (v0.5)**

One encrypted file format serves both a **backup file** (save it, send it by Telegram / mail / USB, import elsewhere) and **device sync** (PC ↔ laptop through a cloud-synced folder). Code: `rookery-core/src/backup.rs`. UI: page tab **Backup & sync** (icon rail; also the title-bar chip).

### 5.1 File `.rookerybackup`
```
"RKRYBK1\n" | header JSON | "\n" | XChaCha20-Poly1305 ciphertext
header    = { v:1, kdf:{m_kib:65536,t:3,p:1}, salt, nonce, device_id, device_name, created_at }   (readable, authenticated as AAD)
plaintext = { format:"rookery-data", version:1, groups, hosts, identities (+ their secrets), snippets,
              host_key_references, settings, tombstones, server_versions, item_versions, db_connections (+ their passwords, v0.7) }
```
- Key = Argon2id(**sync password**, salt). The derived key is cached in memory per salt (cleared on lock), so only the first sync after unlocking pays the ~0.3 s key derivation; later syncs are milliseconds. Crypto crates are built at `opt-level=3` in every profile.
- **Sync password:** separate from the master password and the same on every device. Saved in each device's vault (`backup:password`) and never sent back to the webview. PCs can keep different master passwords and PINs.
- Included: groups, hosts, identities with passwords / keys / passphrases / sudo, snippets, SSH fingerprint references, settings (shortcuts, themes, terminal prefs, dashboard defaults), SQL connections with their passwords (`dbconn:<id>:password`).
- Not included: dashboard snapshots, SQL query history (`sql_history`, v0.7.1), cache, and per-device settings (`ui.session`, `ui.dashboard.tab`, `sync.settings`, `ui.sql.drafts`, `backup.*`). Each group's Dashboard Auto-sync switch also stays per device.
- SQL connections to localhost sync too and mean "this computer's database" on each device. A connection through a server whose server is not on the other device arrives without a server (the sync summary says so). Older files without connections, and older apps reading newer files, both work (the field is optional).
- Tamper / wrong password → refused ("uses a different sync password"). Files over 64 MB are refused.

### 5.2 Merge and local recovery
- Every synced record has a version time: `updated_at` (groups, hosts, identities, snippets, settings, SQL connections); `first_seen` for trusted keys.
- Deleting leaves a **tombstone** `(kind, id, deleted_at)`, so the deletion reaches the other device and an old file cannot bring the item back.
- Servers, logins, groups, snippets and SQL connections use per-record and per-field version vectors in the encrypted payload. The address, port, group, login reference and jump host are one unit. Two devices can independently rename a server and change its port. Overlapping edits or concurrent deletion and editing require a choice in Backup. Both versions remain available locally until resolved. The choice applies to the entire item and travels on the next sync.
- SSH trust belongs to each device. Folder sync, Merge, Replace and local recovery never install incoming keys or apply incoming key removals. Replace keeps the local pin only for the same server ID, address, port and jump host. Changing the destination clears the local pin. The connection must verify the live key again. Older `known_hosts` entries are read as references only. New files use `host_key_references` so older clients cannot silently install them.
- Older files may lack history for some record types. Distinct versions of the same ID require review when ancestry is unknown. Upgrade all devices for conflict protection. Older clients ignore the extra field and can still overwrite data using timestamps.
- Login credentials move together with the username, authentication method and key path. SQL passwords move with their destination, routing, TLS and access settings. Snippet execution settings move with the command, variables and steps. Group inheritance changes move together. A rename can merge with a credential change. Two different credentials for the same login need review.
- The vault stores field fingerprints and pending alternatives. The conflict screen hides credential values and snippet bodies. If one device sends several edits while a choice is pending, newer revisions appear first and earlier versions remain selectable. Normal exports include the active versions. Resolve conflicts before moving devices. Shared settings use version vectors per key. Terminal, app, editor and dashboard attention preferences also track each top-level field, including resets. Nested values, shortcut collections, arrays and unknown settings are compared as a unit. Per-device settings never participate in conflicts.
- Before committing a merge that changes data, a conflict resolution or a Replace import, Rookery writes an encrypted copy of the previous state under `merge-recovery` in the profile. Write failure rolls the transaction back. Open **Backup → Local recovery** in the same unlocked profile, inspect a copy and choose Merge or Replace. Only Replace restores the saved pending conflicts. These copies require the original vault and stay on disk until manually removed. They do not replace portable backups.
- Groups are written parents first. A missing parent or group becomes ungrouped. When a group or server deletion conflicts with an edit, automatic removal of its child links waits for the decision. Keeping the parent preserves unchanged child links. Independently edited children can require separate review.
- A new snippet with a duplicate alias is saved without the alias and the original is kept for review. Free the alias before selecting the incoming version. A group move that would form a cycle also waits for review.
- An identity's secrets travel with it: the winning version replaces that identity's vault secrets.
- Import modes: **Merge into this device** (default) or **Replace everything** (wipe synced data first; asks to confirm).

### 5.3 Sync folder
- The user picks a folder that Google Drive for desktop / OneDrive / Dropbox syncs: the same folder on each computer.
- Each device writes its own `rookery-<device-name>-<id8>.rookerybackup`. A new file is written to an exclusively created sibling and renamed after a successful write. Backup publication and reading share a 64 MiB limit.
- Sync scans candidate files, checks their headers and merges changed peer backups. The device publishes when its revision changes or its own file is missing. Login and database connection edits advance the individual record version even if it came from a peer with a faster clock. The sync revision includes IDs and versions for profile records, shared settings, SSH fingerprint references and deletions. A newer unrelated record cannot hide password changes.
- **Auto sync** checks every 10 seconds when enabled and configured. It compares a digest of the peer file bytes it already reads. This detects a replacement even if its size and timestamp stay the same, at the cost of hashing each candidate. The cloud app handles network transport.
- Renaming a device leaves its old file intact. Sync ignores other copies bearing its own device ID and preserves manual archives and cloud conflict copies.
- After a merge the UI reloads hosts, snippets, shortcuts and dashboard settings. The title bar briefly shows "Synced · 3 added".

### 5.4 Backup file
- **Save backup…** (default name `Rookery backup <device> <date>.rookerybackup`), then **Show in folder** or **Copy file**. Copy file puts the file itself on the clipboard (`Set-Clipboard -LiteralPath` on Windows, `osascript` on macOS) to paste into Telegram. On Linux, file clipboard copying is unavailable; use **Show in folder** to attach the saved backup.
- **Import backup…** shows device, date and counts first. It tries the saved sync password, and asks for the password if the file was made with another one.

### 5.5 Later
- P2: scheduled local backups to a folder, keep last N.

---

## 6. Built-in Google Drive

### Desktop setup

1. In the [Google Cloud console](https://console.cloud.google.com/), enable the Drive API, configure the consent screen and create a **Desktop app** OAuth client. Add the accounts you use for testing if the app is in testing mode. Use the same project on all computers.
2. Set `ROOKERY_GOOGLE_CLIENT_ID` and the desktop client’s `ROOKERY_GOOGLE_CLIENT_SECRET` if supplied, in the environment of the Rust build or the running app. Runtime values take precedence. Do not commit the downloaded JSON. Desktop client credentials are distributed with the program and cannot be treated as confidential. Never embed a web application secret or user tokens.
3. In **Backup & sync**, save the same sync password on each device. Select **Connect Google Drive** and choose the same Google account in the browser. This step does not upload a backup.
4. Choose **Sync now** on the first device, then on the other. Review conflicts in Backup & sync. Optional automatic sync checks every five minutes while the app is open and unlocked. It starts off on each new connection and is independent of folder sync. If both are enabled, changes merged through one can be published to the other.
5. **Disconnect** removes this installation’s saved token and disables automatic Drive sync. It preserves local records, folder sync and all Drive files. To revoke the app’s grant in Google, use [Google Account connections](https://myaccount.google.com/connections). Other devices may then need to reconnect.

### Storage and recovery

Rookery uses [desktop OAuth with PKCE](https://developers.google.com/identity/protocols/oauth2/native-app), a random state and a short-lived listener on IPv4 loopback. Only the [Drive app data scope](https://developers.google.com/workspace/drive/api/guides/appdata) is requested. The refresh token stays in the local encrypted vault. Access tokens stay in memory. Neither is included in exports or sent to the desktop UI.

Each installation publishes `rookery-<device UUID>.rookerybackup` in the hidden app data folder. The same Argon2id and XChaCha20-Poly1305 format protects records, secrets and merge history as in section 5. The device name is inside the encrypted payload for Drive. The UUID, size, timestamp and encryption parameters remain visible. Keep a separate encrypted file backup and save the password in a password manager. Google sign-in cannot recover it.

Sync lists all pages, checks changed downloads against Drive’s SHA-256 checksum, authenticates and decrypts locally and runs the same **Merge** path as folder sync. It never uses Replace or imports SSH trust. A failure stops publication. Earlier successful peer merges remain in the profile with their local recovery copies. Correct the password or connection and retry. Use the same password across all devices. Coordinated cloud password rotation is not provided. If you change it, restore the original password to read existing Drive copies and resume sync.

Rookery can update only a file created by the running process and still matching its confirmed file ID, device filename and checksum. After a restart, the first changed sync creates a new copy. This protects installations cloned from the same profile. Older copies consume Drive space and are checked on the next launch. Unexpected copies are treated as incoming data. An interrupted upload may leave another encrypted copy. Rookery does not delete duplicate files. Each upload must return the expected checksum before the app records it as successful.

---

## 7. Importers (P1, v0.5)

A username and key path may share a fresh login within one import. Imports never match existing credentials by username. Choose an existing login explicitly afterward. Entries without a username still respect configured group defaults.

- `~/.ssh/config`: Host, HostName, User, Port, IdentityFile, ProxyJump → hosts + identities (key by path).
- MobaXterm `.mxtsessions` (INI): sessions/folders → hosts/groups; passwords are not importable (MobaXterm encrypts them) → mark "needs password".
- PuTTY: registry `HKCU\Software\SimonTatham\PuTTY\Sessions` → hosts.
- Termius: no official export; skip.

---

## 7.1 Native local workspace

Database discovery probes IPv4 loopback and the published ports reported by Rookery's local Docker endpoint. Saving a detected connection uses the existing encrypted SQL credential storage. Scanning itself uses no database login.

This computer is not saved/synced as an SSH host. `ui.computer.enabled`, `ui.computer.editor` and `ui.git.folders.__computer__` stay on this device alongside the existing local session/draft keys. Local file contents remain only in editor memory and existing private editor backups. Local saves are bounded and version checked; destructive file/Git/Docker actions require review. SQL retains the current environment/read-only/restore guards. Docker’s native adapter pins local endpoints instead of inheriting a remote Docker context. Disabling hides the sidebar entry and stops passive workspace requests; it does not discard drafts or terminate user-started work.

## 8. Privacy / telemetry
- No telemetry. No network except SSH to the user's servers, Google Drive during sign-in, manual sync or explicitly enabled automatic sync, and the updater check (opt-out).

## Legacy database recovery

Rookery copies a legacy `rook.db` through SQLite’s backup API so committed write-ahead log records are included. It publishes the staged database only if `rookery.db` is absent and retains the legacy files for recovery. After migration, `.rook.db-migrated` prevents an older copy from silently replacing a missing current database. If startup reports missing database files or orphan logs, keep the database and its matching logs together and restore a known current backup.

## Credential recovery after interruption

Credential changes that span SQLite and the encrypted vault take a per-profile write lock. Rookery saves the previous encrypted vault and a digest of the proposed vault in `vault.bin.credentials`, replaces the vault, then commits a matching identifier in SQLite. On restart, the identifier and vault contents determine whether to restore the previous file or retain the committed update.

If recovery reports a mismatch, keep the database, its logs, the vault and the recovery file together. Reopen a stale instance before making another change. The lock file can remain after a successful exit. Its presence alone does not mean another instance is writing.

Saved SSH, SQL and sudo credentials are checked against the current vault when resolving a login. A stale instance must reopen the profile. When testing an edited SQL endpoint, route, user or TLS configuration, supply the password again. The test connection does not automatically reuse a saved password for changed settings.
