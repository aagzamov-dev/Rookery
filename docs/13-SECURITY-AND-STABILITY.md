# Rookery security and stability roadmap

Work starts from `5d0935c`. This plan tracks stabilization ahead of UI and feature expansion. It complements the [product roadmap](02-ROADMAP.md) and the [earlier optimization record](09-PRIORITY-1-STABILIZE-AND-OPTIMIZE.md). No version or release date is assigned.

## How to use this plan

Keep each fix with its regression and record what was actually checked. **Local** means the change has automated coverage in the working tree. **Partial** means the stated follow-up remains. **Open** means implementation or verification is still needed. Review the relevant callers, error paths and existing data before marking a task complete. A change can pass local tests while still needing platform or live-service verification.

Preserve standard SSH and tmux, existing identities and user settings. Never automatically repeat an operation when its outcome is unknown. Keep secrets in Rust. Test storage failures with isolated fixtures. Do not clear development caches, use existing databases as test fixtures or publish a release as part of this work.

## Phase 1 — Security and command targeting

| ID | Work | Acceptance check | Status |
|---|---|---|---|
| S1 | Isolate imported logins from existing credentials | Same username across different existing login types never silently picks one. Reuse within an import works. | Local |
| S2 | Hide work immediately on lock | Delay cleanup, repeat lock requests and fail a request. Hide menus and dialogs, and prevent late downloads from launching an editor even after unlocking. | Partial. Verify real OS lock, sleep, PIN and focus on each platform. |
| S3 | Bind snippet tests to a deliberate host choice | Close the selected host before running or during a prompt. A targeted paste and the following Enter must reach only the chosen terminal, even if broadcast was enabled. | Local |
| S4 | Give dialogs priority over execution shortcuts | Modified Enter in the palette must never run the query behind it. | Local |
| S5 | Keep broadcast recipients explicit | Show Stop in local and remote tabs. Pause on channel changes. Disconnected and paused shells receive nothing. | Local |
| S6 | Keep credentials and metadata consistent | Inject vault and SQLite errors, inspect both stores after restart and test sudo secret rotation between peers. | Partial. Sudo and database password rotation, clearing and deletion passed two-profile tests with different clocks. Crash recovery across both stores remains. |
| S7 | Patch build dependencies and review runtime dependencies | Check both lockfiles against published advisories. Exercise the locked frontend build and test the SSH client, file transfer, forwarding and host trust after a runtime upgrade. | Partial. russh 0.67.1 passed local fixtures. Verify installed agent authentication and supported platforms, then reconcile live alerts. |
| S8 | Verify distributions and first-install guidance | Validate installer bytes against trusted signatures, test interrupted release markers and check signed installation on supported platforms. | Partial. Updater bytes, signed versions and interrupted markers have local coverage. Verify platform installations and separate first-install downloads. |

## Phase 2 — Data safety and recovery

| ID | Work | Acceptance check | Status |
|---|---|---|---|
| D1 | Recognize unfiltered outer SQL writes | Cover common table expressions, subqueries, quoted text and a filtered control in both dialects. | Local |
| D2 | Preserve MySQL transactions around temporary tables | Confirm pending row edits survive temporary table creation and deletion until rollback. Check deadlocks, other implicit commits and connection loss. | Partial. Failed queries and transaction commands now check same-session status. Verify live MySQL, MariaDB and implicit commits. |
| D3 | Share work checks across close and update | Cover drafts, transactions, database jobs, local shells, uploads, cancellation and new work during download. | Partial. Block new work during final shutdown and validate native close and installation. |
| D4 | Isolate local working copies | Distinct sessions use exclusive paths. Reopen a pending draft without a download and preserve conflict state. | Partial. Active copies are protected. Existing files stay intact, with no automatic recovery of earlier drafts after restart. |
| D5 | Preserve editor changes across asynchronous reads and saves | Type while reload or save-and-close waits. New text must remain dirty, open and recoverable. | Local |
| D6 | Keep a readable backup before each edit | Check expired, missing and damaged duplicates plus retention limits. | Local |
| D7 | Reconcile remote publication | With two writers or a lost move reply, detect conflicts and never fall through to a blind overwrite. | Partial. Local fixtures passed. External writers can still race a final check. |
| D8 | Retain previous and unrecognized backup copies | Protect older files on failure, enforce the same size boundary for export and import, and test sync conflicts. | Partial. Verify cloud clients and Windows publication. |
| D9 | Recover from SQLite failures | Failed savepoint release rolls back without deadlock. Simulate interrupted legacy migration including the write-ahead log. | Partial. Migration retains originals and snapshots committed WAL data. Verify power loss and platform filesystem behavior. |
| D10 | Clean up only owned temporary files | Test an unrelated sentinel, failed creation, concurrent sessions and cancellation for backup, logs and archive output. | Partial. Local regression tests cover existing files, collisions and failed cleanup. Live cancellation remains. |
| D11 | Track folder uploads through shutdown | Cover cancellation during traversal, transfer and publication, including lock and exit. | Partial. Local tests cover admission, cancellation and in-flight publication. Verify real native exit during SFTP. |
| D12 | Protect Git stash actions from stale positions | Insert a stash after selection. Reject operations on the wrong object and refresh. | Partial. Stale selections are rejected. Git still requires a position for drop, leaving a race with an external process. |

## Next implementation order

1. Verify SSH agent, server and OS compatibility on supported desktops. Reconcile current dependency alerts. Exercise sleep, lock and PIN focus with a pending dialog.
2. Test process interruption between metadata and vault writes and during migration. Verify sync using two independent cloud clients and exercise a missed publication reply on a real SFTP server.
3. Prevent new work during native installation and reconcile pending external drafts on restart. Verify folder upload cancellation and remote editor conflicts with independent writers.
4. Test live database errors, implicit commits and connection loss. Verify signed updates on each supported OS before authorizing release.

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

## Release gate

Hold release while an unresolved issue can direct work to the wrong target, expose locked content, silently lose edits or credentials, or misreport transaction state. Verify locked builds, platform-specific behavior, backup recovery and approval of the release itself. Passing a unit test does not authorize publication.
