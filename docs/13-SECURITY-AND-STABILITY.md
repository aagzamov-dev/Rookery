# Rookery security and stability roadmap

Work starts from `5d0935c`. This plan tracks stabilization ahead of UI and feature expansion. It complements the [product roadmap](02-ROADMAP.md) and the [earlier optimization record](09-PRIORITY-1-STABILIZE-AND-OPTIMIZE.md). No version or release date is assigned.

## How to use this plan

Keep each fix with its regression and record what was actually checked. **Local** means the change has automated coverage in the working tree. **Partial** means the stated follow-up remains. **Open** means implementation or verification is still needed. Review the relevant callers, error paths and existing data before marking a task complete. A change can pass local tests while still needing platform or live-service verification.

Preserve standard SSH and tmux, existing identities and user settings. Never automatically repeat an operation when its outcome is unknown. Keep secrets in Rust. Test storage failures with isolated fixtures. Do not clear development caches, use existing databases as test fixtures or publish a release as part of this work.

## Phase 1 — Security and command targeting

| ID | Work | Acceptance check | Status |
|---|---|---|---|
| S1 | Isolate imported logins from existing credentials | Same username across different existing login types never silently picks one. Reuse within an import works. | Local |
| S2 | Hide work immediately on lock | Delay cleanup, repeat lock requests and fail a request. Hide menus and dialogs, and prevent late downloads from launching an editor even after unlocking. | Partial. Lock cancels shortcut recording. PIN focus and refocus pass in the UI harness. Verify OS lock, sleep and focus on each desktop. |
| S3 | Bind snippet tests to a deliberate host choice | Close the selected host before running or during a prompt. A targeted paste and the following Enter must reach only the chosen terminal, even if broadcast was enabled. | Local |
| S4 | Give dialogs priority over execution shortcuts | Modified Enter in the palette must never run the query behind it. | Local |
| S5 | Keep broadcast recipients explicit | Show Stop in local and remote tabs. Pause on channel changes. Disconnected and paused shells receive nothing. | Local |
| S6 | Keep credentials and metadata consistent | Inject vault and SQLite errors, inspect both stores after restart and test sudo secret rotation between peers. | Local. Two-profile rotation, stale writers and abrupt exits before and after the SQLite commit passed. Foreign recovery journals stop startup. |
| S7 | Patch build dependencies and review runtime dependencies | Check both lockfiles against published advisories. Exercise the locked frontend build and test the SSH client, file transfer, forwarding and host trust after a runtime upgrade. | Partial. OpenSSH agent, server, forwarding and SFTP passed on Linux. Both remaining GitHub alerts concern GLib. Verify the other platforms. |
| S8 | Verify distributions and first-install guidance | Validate installer bytes against trusted signatures, test interrupted release markers and check signed installation on supported platforms. | Partial. Future macOS disk images require a verified signature alongside the updater archive. Platform installation remains unverified. |

## Phase 2 — Data safety and recovery

| ID | Work | Acceptance check | Status |
|---|---|---|---|
| D1 | Recognize unfiltered outer SQL writes | Cover common table expressions, subqueries, quoted text and a filtered control in both dialects. | Local |
| D2 | Preserve MySQL transactions around temporary tables | Confirm pending row edits survive temporary table creation and deletion until rollback. Check deadlocks, other implicit commits and connection loss. | Local. Live MySQL and MariaDB passed temporary DDL, failed implicit commits, deadlocks and connection loss. PostgreSQL controls passed. |
| D3 | Share work checks across close and update | Cover drafts, transactions, database jobs, local shells, uploads, cancellation and new work during download. | Partial. The desktop blocks new work during the final handoff and rechecks native activity. Verify actual native close and installation. |
| D4 | Isolate local working copies | Distinct sessions use exclusive paths. Reopen a pending draft without a download and preserve conflict state. | Local. Restart and real SFTP tests recovered a pending copy and conflict. Multiple drafts and changed server identities require manual review. |
| D5 | Preserve editor changes across asynchronous reads and saves | Type while reload or save-and-close waits. New text must remain dirty, open and recoverable. | Local |
| D6 | Keep a readable backup before each edit | Check expired, missing and damaged duplicates plus retention limits. | Local |
| D7 | Reconcile remote publication | With two writers or a lost move reply, detect conflicts and never fall through to a blind overwrite. | Partial. Two independent SSH connections reproduced competing saves. A changed overwrite target requires fresh review. Lost replies passed in a fixture. External writers can still race the last server check. |
| D8 | Retain previous and unrecognized backup copies | Protect older files on failure, enforce the same size boundary for export and import, and test sync conflicts. | Partial. Verify cloud clients and Windows publication. |
| D9 | Recover from SQLite failures | Failed savepoint release rolls back without deadlock. Simulate interrupted legacy migration including the write-ahead log. | Partial. Migration retains originals and snapshots committed WAL data. Verify power loss and platform filesystem behavior. |
| D10 | Clean up only owned temporary files | Test an unrelated sentinel, failed creation, concurrent sessions and cancellation for backup, logs and archive output. | Partial. Real SFTP folder cancellation kept the existing file. Local tests cover collisions, sentinels and failed cleanup. Verify native cancellations on other platforms. |
| D11 | Track folder uploads through shutdown | Cover cancellation during traversal, transfer and publication, including lock and exit. | Partial. Real OpenSSH folder upload and cancellation passed. Verify a native exit during publication. |
| D12 | Protect Git stash actions from stale positions | Insert a stash after selection. Reject operations on the wrong object and refresh. | Partial. Stale selections are rejected. Git still requires a position for drop, leaving a race with an external process. |

## Remaining checks before release

1. Resolve the GLib advisory with a compatible Linux desktop stack. Test OS lock, sleep, keychain and agent behavior on supported desktops.
2. Exercise native close with an active transfer, signed installation, macOS Gatekeeper and Windows file replacement on disposable systems.
3. Verify cloud conflicts with two independent clients, interrupted migrations during power loss and lost publication replies on a real server.
4. Address the last Git position race with external stash writers. Keep the current stale-selection checks in place.

## Phase 3 — Performance and connection lifecycle

Measure a baseline on the same machine before optimizing. Record idle CPU, memory after repeated tab churn, application bytes read, event payload sizes, queue depth and first usable window time. Compare one host with several hosts and foreground with background operation.

- Reconcile closed tabs with late SSH attachments and recover missing terminal exit events without replaying input. Isolate refresh failures by subsystem.
- Reduce unchanged backup reads. Expire local Docker statistics and batch updates. Bound terminal input and search output without losing cancellation.
- Report unknown command results accurately. Revalidate local image replacements before loading. Preserve unterminated log lines and discard stale search or workspace replies.

## Phase 4 — Maintainability and delivery

- Extract focused responsibilities where fixes reveal duplicated logic. Start with work settlement, SQL transaction state and transfer publication.
- Keep generated bindings reproducible, stop tracking generated build metadata in a separate cleanup, and run Tauri command tests in CI.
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

## Release gate

Hold release while an unresolved issue can direct work to the wrong target, expose locked content, silently lose edits or credentials, or misreport transaction state. Verify locked builds, platform-specific behavior, backup recovery and approval of the release itself. Passing a unit test does not authorize publication.
