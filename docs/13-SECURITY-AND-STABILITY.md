# Rookery security and stability roadmap

Work starts from `5d0935c`. This plan tracks stabilization ahead of UI and feature expansion. It complements the [product roadmap](02-ROADMAP.md) and the [earlier optimization record](09-PRIORITY-1-STABILIZE-AND-OPTIMIZE.md). No version or release date is assigned.

## How to use this plan

Keep each fix with its regression and record what was actually checked. **Local** means the change has automated coverage in the working tree. **Partial** means the stated follow-up remains. **Open** means implementation or verification is still needed. Review the relevant callers, error paths and existing data before marking a task complete. A change can pass local tests while still needing platform or live-service verification.

Preserve standard SSH and tmux, existing identities and user settings. Never automatically repeat an operation when its outcome is unknown. Keep secrets in Rust. Test storage failures with isolated fixtures. Do not clear development caches, use existing databases as test fixtures or publish a release as part of this work.

## Phase 1 — Security and command targeting

| ID | Work | Acceptance check | Status |
|---|---|---|---|
| S1 | Isolate imported logins from existing credentials | Same username across different existing login types never silently picks one. Reuse within an import works. | Local |
| S2 | Hide work immediately on lock | Delay cleanup, repeat lock requests and fail a request. Hide menus and dialogs, and prevent late downloads from launching an editor even after unlocking. | Partial. Simulated wake blocks queued input even before the workspace disappears. A lock cancels pending clipboard reads, multiline paste prompts and stale shutdown reviews. Physical suspend and OS lock still need native checks. |
| S3 | Bind snippet tests to a deliberate host choice | Close the selected host before running or during a prompt. A targeted paste and the following Enter must reach only the chosen terminal, even if broadcast was enabled. | Local |
| S4 | Give dialogs priority over execution shortcuts | Modified Enter in the palette must never run the query behind it. | Local |
| S5 | Keep broadcast recipients explicit | Show Stop in local and remote tabs. Pause on channel changes. Disconnected and paused shells receive nothing. | Local |
| S6 | Keep credentials and metadata consistent | Inject vault and SQLite errors, inspect both stores after restart and test sudo secret rotation between peers. | Local. Two-profile rotation, stale writers and abrupt exits before and after the SQLite commit passed. Foreign recovery journals stop startup. |
| S7 | Patch build dependencies and review runtime dependencies | Check both lockfiles against published advisories. Exercise the locked frontend build and test the SSH client, file transfer, forwarding and host trust after a runtime upgrade. | Partial. The [GLib backport](../vendor/README.md) passed Linux CI. Both GitHub alerts are fixed. Native PIN checks passed on Linux, Windows and macOS. The encrypted-key test passed with a private Linux OpenSSH agent. Check Windows agent behavior and unavailable agents on supported desktops. |
| S8 | Verify distributions and first-install guidance | Validate installer bytes against trusted signatures, test interrupted release markers and check signed installation on supported platforms. | Partial. Verified installer signatures in fixtures. Ambiguous installer uploads block publication, and incomplete releases fall back on the website. Verify native signed installation. |

## Phase 2 — Data safety and recovery

| ID | Work | Acceptance check | Status |
|---|---|---|---|
| D1 | Recognize unfiltered outer SQL writes | Cover common table expressions, subqueries, quoted text and a filtered control in both dialects. | Local |
| D2 | Preserve MySQL transactions around temporary tables | Confirm pending row edits survive temporary table creation and deletion until rollback. Check deadlocks, other implicit commits and connection loss. | Local. Live MySQL and MariaDB passed temporary DDL, failed implicit commits, deadlocks and connection loss. PostgreSQL controls passed. |
| D3 | Share work checks across close and update | Cover drafts, transactions, database jobs, local shells, uploads, cancellation and new work during download. | Partial. A real Tauri last-window close on a private Linux display cancelled a queued folder upload and deferred exit until cleanup. Check signed installer handoff and native closure during publication on each OS. |
| D4 | Isolate local working copies | Distinct sessions use exclusive paths. Reopen a pending draft without a download and preserve conflict state. | Local. Restart and real SFTP tests recovered a pending copy and conflict. Multiple drafts and changed server identities require manual review. |
| D5 | Preserve editor changes across asynchronous reads and saves | Type while reload or save-and-close waits. New text must remain dirty, open and recoverable. | Local |
| D6 | Keep a readable backup before each edit | Check expired, missing and damaged duplicates plus retention limits. | Local |
| D7 | Reconcile remote publication | With two writers or a lost move reply, detect conflicts and never fall through to a blind overwrite. | Local. Two SSH writers and a real OpenSSH disconnect after rename passed. Loopback tests preserve a changed stage after rejection or a lost reply. External writers can still change a file between the final server check and rename. |
| D8 | Retain previous and unrecognized backup copies | Protect older files on failure, enforce the same size boundary for export and import, and test sync conflicts. | Partial. Automatic sync refuses foreign or unrecognized files found at the device path. An external writer can still replace a recognized file between the final read and rename. Independent profiles passed delayed delivery and same-size, same-timestamp replacement. Windows sharing and retry passed. Verify with two real cloud clients. |
| D9 | Recover from SQLite failures | Failed savepoint release rolls back without deadlock. Simulate interrupted legacy migration including the write-ahead log. | Partial. Abrupt subprocess exits before and after migration publication preserved legacy and committed WAL data. Physical power loss remains untested. |
| D10 | Clean up only owned temporary files | Test an unrelated sentinel, failed creation, concurrent sessions and cancellation for backup, logs and archive output. | Partial. A rejected exclusive download create reports no recovery path. Mismatched staging content and substituted files survive verification and publication failures. Check cancellation on the other native platforms. |
| D11 | Track folder uploads through shutdown | Cover cancellation during traversal, transfer and publication, including lock and exit. | Partial. Linux last-window closure drains a queued folder upload. Loopback tests cover lock and exit while waiting for a publication reply. Verify the combination during a live transfer on each desktop. |
| D12 | Protect Git stash actions from stale positions | Insert a stash after selection. Reject operations on the wrong object and refresh. | Local. Create and Apply remain available. Apply uses the selected object ID. Pop and Drop are disabled in the UI and rejected by both backends, including for older clients. |

## Phase 1 and 2 verification before Phase 3

[CI for d874d79](https://github.com/aagzamov-dev/Rookery/actions/runs/52717463225) passed on Linux, Windows and macOS, including a separate database and OpenSSH job. GitHub marked GLib alerts [#1](https://github.com/aagzamov-dev/Rookery/security/dependabot/1) and [#58](https://github.com/aagzamov-dev/Rookery/security/dependabot/58) fixed by that commit. The repository showed zero open Dependabot alerts at the check. Keep the backport while GTK requires GLib 0.18. These results predate the additional checks below.

| Remaining check | Pass condition |
|---|---|
| Physical sleep, OS lock and wake | On Linux, macOS and Windows, expire the idle deadline while suspended. The workspace stays hidden, PIN focus returns, and the first queued input cannot execute a command. |
| Native credential storage and agents | Verify encrypted-key login on each desktop with the intended key loaded, missing and removed. Check agent unavailability without changing personal keys. |
| Native shutdown and cancellation | During a real folder upload, file publication and image import, request close twice. Reject new work, respect the bounded cleanup wait, preserve unrelated files and reconcile an unknown result before retrying. Repeat during lock. |
| Sync and storage failures | With two isolated cloud clients, verify delayed and conflicting changes, preservation of foreign copies and a successful retry. Use a disposable power-loss environment to check SQLite migration before and after publication, including committed WAL data. Never interrupt a user's machine. |
| Signed install and upgrade | On disposable machines, check signatures, Gatekeeper and Windows replacement. Exercise the installer with outstanding work and verify cancellation preserves it. Keep this as a release gate. |

Keep Git stash deletion disabled. Apply by object ID remains available. No release or Phase 3 work is implied by a successful test run.

## Phase 3 — Performance and connection lifecycle

Measure a baseline on the same machine before optimizing. Record idle CPU, memory after repeated tab churn, application bytes read, event payload sizes, queue depth and first usable window time. Compare one host with several hosts and foreground with background operation.

- Reconcile closed tabs with late SSH attachments and recover missing terminal exit events without replaying input. Isolate refresh failures by subsystem.
- Reduce unchanged backup reads. Expire local Docker statistics and batch updates. Bound terminal input and search output without losing cancellation.
- Report unknown command results accurately. Revalidate local image replacements before loading. Preserve unterminated log lines and discard stale search or workspace replies.

## Phase 4 — Maintainability and delivery

- Extract focused responsibilities where fixes reveal duplicated logic. Start with work settlement, SQL transaction state and transfer publication.
- Keep generated bindings reproducible, stop tracking generated build metadata in a separate cleanup, and keep Tauri command coverage in CI.
- Review source-map distribution and dependency alerts. Verify interrupted release recovery with mocked assets before publishing.

## Phase 5 — UI and UX

Review the dashboard, terminals, file transfer, Docker, SQL, editor and settings in that order. Use existing components, keyboard behavior and visible progress feedback. Verify accessibility, layout and safe recovery on the supported desktop platforms.

## Phase 6 — Feature expansion

Reassess demand for tunnels, tmux workspaces, split panes, monitoring, automation and database tools after stabilization. Define a compatibility contract, scope and regression checks for each approved feature.

## Initial local verification

- Rust passed 438 core tests and two Tauri command tests. The run used isolated fixtures, loopback SSH and a private tmux server. Five live database and machine discovery tests were excluded.
- The desktop suite passed 362 tests across 63 files with the updated lockfile in an isolated installation. After removing an unused import and adding two positive controls, TypeScript and all 21 editor revision tests passed. The production build passed with a large bundle warning.
- All 17 release helper tests, four website download tests and two Linux archive helper tests passed. No installer was published or exercised.
- Review reproduced a targeted paste reaching other terminals, a late download launching an editor after lock and a stale conflict replacing newer text. Regression tests now cover those paths and a database menu rendered outside the locked workspace.

## Follow-up verification after `af40dfb`

- The locked desktop run passed 368 tests, TypeScript and the production build. The build still reports a large bundle. Rust passed 453 core and two Tauri tests. Five live database or discovery cases were excluded. Generated bindings matched after ignoring trailing whitespace.
- Loopback and isolated fixtures exercised unknown and changed host keys, approval, disconnect and recovery, tmux, forwarding, SFTP, two-profile credential sync and legacy database migration.
- Mock publication passed 27 tests, including interrupted markers and manifests. Two signature tests covered actual bytes and version matching. A disposable Tauri CLI signing key produced a valid test fixture. Four site tests and two archive tests also passed. No distribution was published.

### Findings from the follow-up review

The review found five cases requiring corrections. Overwrite and recreate now carry the exact destination version the user reviewed. Formatting a background document marks it dirty. Executing an unfiltered write with `EXPLAIN ANALYZE` raises a warning. Database connection secrets follow the same sync version rules as SSH identities. Publication skips incomplete fallback manifests and replaces interrupted manifest uploads.

The follow-up also upgrades bundled SQLite, the SSH client, and compatible networking and platform dependencies. A local version comparison of the two Cargo lockfiles against the [RustSec database](https://github.com/RustSec/advisory-db) still matched [GLib 0.18.5](https://rustsec.org/advisories/RUSTSEC-2024-0429.html) through Linux GTK. Investigate that dependency with the desktop framework. The comparison also reported maintenance notices for chrono, proc-macro-error, zbus_names, zvariant and zvariant_derive. This is a version comparison only. Confirm actual exposure and check the repository alert list after pushing.

## Recovery checks after `1908236`

- The original CI run caught a standalone SSH fixture that still used the previous russh API. Commit `2dd02f8` updates it. [CI for that commit](https://github.com/aagzamov-dev/Rookery/actions/runs/52709104065) passed Windows, Linux, macOS and SQL integration. The later recovery changes were checked locally. Compile all Rust test targets, including integration binaries, when changing SSH dependencies.
- The broad Linux run passed 464 core tests. Four live database and SSH tests ran separately. Machine-wide service discovery was excluded. After tightening overwrite and temporary-file handling, 77 focused tests, the standalone passwordless test and two Tauri tests passed. Generated bindings matched after ignoring trailing whitespace.
- A disposable OpenSSH server exercised PostgreSQL forwarding, cancellation, two interrupted SFTP uploads, competing saves, reopening a draft and encrypted-key authentication through a private agent. PostgreSQL 14.5, MySQL 8.0.46 and MariaDB 10.11.14 ran with isolated data in RAM. The final overwrite guard has local regression coverage.
- TypeScript, 373 desktop tests and the production build passed. Vite still warns about large chunks. Publication checks used 29 mocked cases and two signature tests. Four site tests and two archive tests passed.
- GitHub showed two moderate alerts for the same GLib advisory, [the Linux dependency](https://github.com/aagzamov-dev/Rookery/security/dependabot/58) and [the lockfile](https://github.com/aagzamov-dev/Rookery/security/dependabot/1). Rookery calls `glib::set_prgname` directly. No direct use of `VariantStrIter` was found in the application. GTK also resolves GLib 0.18.5, so changing only the direct dependency would leave that copy in place.

### Independent review corrections

A second instance could read updated connection details alongside an old in-memory password. Saved login resolution now checks the vault under the profile lock before contacting a server. Tests exercise two open profiles and check that changed SQL test settings require an explicit password. Recovery also checks a local draft against the 20 MiB limit and handles older Unix cache permissions through a directory descriptor without following links.

After these fixes, 152 focused core tests, the standalone passwordless fixture and two Tauri tests passed on Linux. These checks overlap the earlier broad run. The disposable database and OpenSSH integration tests preceded the final profile and local draft guards.

Remaining performance work includes measuring repeated scans of clean local working copies and the cost of checking the current vault during login. Preserve unsent changes when optimizing either path.

## Local verification after `cbedeb1`

- The Linux run passed 477 core tests, including tmux and loopback SSH. Six tests were filtered. The new lost-reply test ran separately on a disposable OpenSSH server. The upload reached the destination, the SSH connection closed before the exit status arrived, and the client verified the replacement through a new connection. The three database cases, combined SSH and database fixture, and machine discovery were outside this run.
- The standalone passwordless test, four Tauri tests and the GLib iterator test passed. The local GLib source matches all 121 package files apart from the two upstream changes. A version-only scanner can still report 0.18.5.
- TypeScript, 382 desktop tests and the production frontend build passed. Large bundle warnings remain. The simulated window checked idle expiry before the first input and focus restoration. This does not exercise a physical suspend.
- The independent review found that a late platform could appear on the website before its signature was verified. The regression reproduced the problem. The website now requires a matching publisher receipt and fresh release data. The test also checks a successful retry and changes to each asset ID. Thirty-one publication tests, two signature tests, five download tests and two archive tests passed without publishing a release.

## Additional verification after `d874d79`

- The combined Linux core run passed 481 tests. The loopback reconnect and private tmux lifecycle tests passed separately. A disposable OpenSSH server also passed the lost-reply test after the upload changes. The client reconciled a completed replacement over a new connection. Machine discovery and live database tests were excluded from this pass. Generated desktop bindings matched. TypeScript and all 387 desktop tests passed, including simulated wake, delayed clipboard and interrupted update review.
- A failed attempt-counter reset now leaves the vault locked. An isolated GNOME Keyring test exercised PIN rotation, reopening the vault and clearing both the current and legacy entries. A private OpenSSH agent authenticated with the intended encrypted key and correctly required credentials before it was loaded and after removal.
- Four Tauri tests passed. Using a private Xvfb display, the new native test closed the last hidden Tauri window while a real folder upload was queued. The runtime delivered a close request, waited through cancellation and then accepted the final exit. This exercises admission and shutdown before network I/O. Separate loopback tests cover waiting for an outstanding publication reply.
- Sync checks the full device ID in the existing backup header before replacing a recognized copy. Header recognition allows password rotation and does not authenticate the old payload. A read failure preserves the file and reports the cause. The Windows-only test holds a file exclusively and checks that a later retry succeeds.
- Transfer regressions cover an unrelated local download file, a changed partial upload, substitution at publication, a lost reply and a replacement archive before Docker load. When ownership is uncertain the path is reported for inspection. Remote paths can still change after a final check. The follow-up review reproduced and fixed the Docker pre-load cleanup error and misleading backup read error. Five Docker and three sync checks passed after those final changes.
- Linux CI uses `scripts/test_linux_desktop.py` as a Cargo runner with a disposable home, session bus, keyring and display. Windows and macOS use the hosted runner's native credential store with a randomly generated vault ID. The [hosted checks on fc6396f](https://github.com/aagzamov-dev/Rookery/actions/runs/52727988474) passed the native PIN tests on all three platforms and the Windows backup retry test. The Linux window test passed before a document portal mount interrupted fixture cleanup. The runner now waits for that mount to detach before removing the test profile.

## Release gate

Hold release while an unresolved issue can direct work to the wrong target, expose locked content, silently lose edits or credentials, or misreport transaction state. Verify locked builds, platform-specific behavior, backup recovery and approval of the release itself. Passing a unit test does not authorize publication.
