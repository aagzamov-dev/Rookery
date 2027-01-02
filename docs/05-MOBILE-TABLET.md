# 05 — Mobile (Android first) & Tablet

The phone is for **checking and quick actions**, not long typing sessions. Same `rookery-core`, same vault, same backup file, stricter power/data rules.

---

## Android integration · three phases

1. **Vault and server health (initial debug build).** A dedicated React frontend in `apps/mobile` uses the existing Tauri shell, generated TypeScript models and Rust core. Create or unlock the local vault, save a server-specific password or pasted SSH key, list cached snapshots and manually refresh one host. Check the first SSH fingerprint with the server administrator. A changed key blocks access. The dashboard shows the last successful measurement separately from any new error. Test against a disposable server before using real credentials.
2. **Terminal and everyday server management.** Edit servers, create and rename groups, filter the list and open live health. The xterm.js terminal uses the phone keyboard with sticky Ctrl and Alt, repeating arrows and three key layouts. Swipe between shells on the same server. Use the sessions sheet to change servers or confirm closing an individual shell. Reconnect starts a fresh shell without replaying input. Create, edit and delete global single-line shell snippets. Review the target and text before inserting a snippet or pasting from the toolbar.
3. **Operations, recovery and private beta.** Start, stop or restart containers after confirmation. Search or pause up to 500 lines of journal or container output. Set a 4–6 digit PIN, enable biometric unlock or recover with the master password. Export or restore an encrypted local backup. Verify network changes, lock and resume, portrait and landscape, and CPU, memory and battery on real devices. Cloud, background alerts and iOS are separate work.

The [interactive prototype](android/index.html) uses fixtures. It includes planned controls beyond the first debug build. The detailed sections below describe the longer-term design. The three phases above set the Android v1 scope.

Android Back dismisses the keyboard or top dialog first, then returns through previously visited sessions and pages. At the root, exiting requires confirmation and closes the sessions. The keyboard resizes the WebView so the terminal toolbar and clipboard buttons remain visible. The chevron hides or restores the selected accessory layout without changing the phone keyboard. Hiding the rows clears Ctrl and Alt. The keyboard icon reopens the keyboard in one tap after Android Back.

### Terminal keyboard preview

Open the [interactive keyboard mockup](android/keyboard.html) to try the Standard and Compact layouts. The demo uses sample commands and an isolated clipboard. The Android app still uses the system keyboard and the terminal accessory bar.

For Bash startup warnings about an unavailable locale, turn on **Request UTF-8 for new shells** on the affected server and open a new session. This sends an SSH environment request for `LC_ALL=C.UTF-8` before the shell starts. The SSH server can reject it. If login scripts override the locale or the server lacks that locale, its administrator needs to correct the server settings. Rookery does not run a repair command or suppress terminal output.

### Phase 2 refresh behavior

Saved metrics refresh is off by default. When enabled, the visible server list checks one trusted server in the selected group every 5, 10 or 30 seconds, skipping hosts that disable mobile refresh or specify Never. Wi-Fi only and battery saver start enabled. Set the cutoff from 1% to 100% (default 15%). With a 35% cutoff, refresh pauses at 34% and resumes at 35%. Leaving the list stops scheduling checks. Manual refresh and the live overview are separate.

### Phone restore

Choose Restore from backup during setup or open Settings → Backup & restore. Close any shells first. Select the encrypted file in Android Files, then create or unlock the phone vault. Enter the separate backup password, review the source counts and confirm the merge. Files are limited to 64 MiB.

Restore adds new servers, groups and snippets. It preserves existing names and IDs. Each supported server receives a private copy of its original login, including inherited logins. Missing logins, key file paths, SSH agent and jump routes are skipped. Database connections, device settings, trust records and deletions are excluded. Check each new fingerprint independently. The export uses the shared encrypted desktop format and requires at least 8 characters and recommends 16 or more.

### Android releases and updates

The signed app is named Rookery. Its package is `app.rookery.mobile.release`. It installs alongside the original debug package. Export and restore an encrypted backup to move supported data. Keep the original until the restore is verified.

Rookery checks the public GitHub releases list after unlock, reusing successful results for six hours in the same process. Settings → App updates → Check for updates bypasses that cache. Only Android tags of the form `android-vX.Y.Z-beta` or `android-vX.Y.Z` qualify. An update needs a newer version, a matching APK digest, a higher Android version code, the same package and the same signing certificate. Close shells, tap Download and install, allow installs from Rookery if prompted, then confirm the Android installer.

### Building the phone app

Use the existing project prerequisites plus JDK 17, Android SDK platform 37, NDK and the Rust ARM64 Android target. Set `JAVA_HOME`, `ANDROID_HOME` and `NDK_HOME`. From the repository root run

```sh
npm ci
rustup target add aarch64-linux-android
npm run android:init
npm run mobile:test
npm run mobile:build
npm run android:debug
```

Run initialization once per checkout or after regenerating the native project. Initialization and the debug script apply the icons, disable Android backup, set the secure window flag only for non-debuggable builds and install the Android Wi-Fi and battery bridge. The generated Gradle project is ignored. Tauri prints the debug APK path. The package is `app.rookery.mobile` and targets ARM64 phones. This build has no desktop profile access or cloud sync. The web build alone cannot unlock or store credentials.

## 1. Technology
- **Tauri 2 mobile** (Android) with a dedicated React frontend, responsive layouts (phone / tablet breakpoints), `rookery-core` compiled for `aarch64-linux-android`.
- If Tauri mobile falls short (WebView performance for xterm, background limits): expose `rookery-core` through **UniFFI** and build a Kotlin (Compose) UI. The core API must stay UI-agnostic from day one (no Tauri types in `rookery-core`).
- Terminal: xterm.js in WebView is acceptable for short sessions; evaluate early (v0.1 spike) on a mid-range phone.
- iOS after Android (same path; Keychain + Face ID via `robius-authentication`).

---

## 2. Layout modes
| Width | Mode | Navigation |
|---|---|---|
| < 600 dp (phone) | Single column | Bottom nav: Servers · Terminal · Snippets · Settings; server screens stack with back |
| 600–900 dp (tablet portrait) | Single column, wider cards | Same as phone |
| ≥ 900 dp (tablet landscape) | **Split view**: server list left (330 dp), server content right with view tabs | Rail on the far left |

Tablet landscape mirrors desktop: Overview · Terminal · Docker · Files · Logs inside the selected server; split terminal + logs supported.

---

## 3. Lock
- PIN keypad (big round keys), auto-unlock on last digit, fingerprint button (Android BiometricPrompt, Keystore-backed key with user-auth requirement). The core enforces the same attempt rules as desktop. Android Keystore protects the stored PIN entry.
- Lock on background after N seconds (default 30 s), on screen off, on start.

---

## 4. Home = Dashboard (renders from local DB, zero network on open)
- Group chips (All + groups, `↻` when auto-sync on). Scope box: title, summary, **Sync** button, **Auto-sync** switch (Mixed on All with confirm).
- Pull-to-refresh = Sync the selected scope.
- Cards: name, env tag, CPU/RAM/Disk bars, "Synced X ago" (faded when old), refresh pill, per-card ↻. Tap → Server screen.
- Mobile-specific rules (from refresh settings): `mobile` flag per host, **Wi-Fi only**, pause under 15 % battery, never sync while screen is off (foreground only in v1.0).

---

## 5. Server screen (stack)
- **Health**: CPU ring + sparkline, Memory/Disk/Net/Swap tiles. Subscribes to `metrics` **only while this screen is in the foreground**; back/home → unsubscribed, values kept.
- Action tiles: Containers, Terminal, Logs, Services; "Run workflow" button.
- **Containers**: segmented filter (All / Running / Problems); problem containers expanded first with Logs / Shell / Restart / Stop; compose group list. Loads on open (`docker ps`), `docker events` while on screen, `docker stats` streaming only on this screen.
- **Logs**: live follow only while on screen; gap fill with `--since` on return; filters, search, Pause / Restart / Save.
- **Terminal**: session dots (swipe between terminals), snippet chips row, extra-keys grid (Esc, Tab, Ctrl, Alt, arrows, `| / ~ -`), Files button. Ctrl is sticky. Landscape hides the header.
- Confirmations for Stop/Restart; PROD requires typing the container name for Remove.

---

## 6. First run & data
- Create or **Restore from Google Drive** (same OAuth PKCE flow via Custom Tabs) or import a `.rookerybackup` from the file picker. Enter master password once → set PIN → enable fingerprint.
- Vault format identical to desktop; `VK` wrapped by PIN/biometric key in Android Keystore.

---

## 7. Later (post 1.0)
- **Background checks**: WorkManager every 15+ min for hosts with `mobile: true` and auto mode; local notification on threshold breach. Honest limits: not real-time.
- **Alerts**: optional integrations (Uptime Kuma, Netdata, Prometheus Alertmanager webhook → push via a tiny relay) or an opt-in agent.
- **Home-screen widget** (native Kotlin Glance) showing the last snapshots.
- **Mosh** for flaky mobile networks.

---

## 8. Mobile performance rules
- One SSH session per host, closed 10 s after leaving the server screen (shorter grace than desktop).
- Max 2 concurrent sync connections on mobile. Timeout 8 s.
- Metrics interval on mobile: 5 s (not 3 s). `docker stats` stream only on the Containers screen.
- All lists virtualised; logs ring buffer 2 000 lines on mobile.
