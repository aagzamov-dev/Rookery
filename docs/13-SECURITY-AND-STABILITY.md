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

| Check | Verified locally | Still needs a separate environment |
|---|---|---|
| Sleep and lock | Capture-phase input tests cover overdue wake, PIN focus and a backward clock correction. Either wall time or elapsed time can now trigger the lock. | Physical sleep, OS lock and wake on Linux, Windows and macOS. Check the first real queued keystroke and workspace visibility. |
| Credentials | Linux private OpenSSH agent with the intended key added and removed, missing and stale sockets, stalled discovery and signing, and passphrase recovery. | Windows OpenSSH service and macOS agent integration with disposable keys. |
| Shutdown | During real OpenSSH publication, the last Linux Tauri window closed and a second exit request arrived before cleanup finished. A separate lock waited for publication. Scripted SSH image import held cleanup across lock and two exit requests. New work stayed blocked. | Repeat with a live Docker load and native window events on each desktop. |
| Cloud conflicts | Independent rclone clients via private WebDAV preserved both numbered conflicts and a foreign destination. Sync recovered after the foreign file moved aside. | Provider-specific behavior outside the tested rclone configuration. |
| SQLite migration | A disposable QEMU guest rebooted after abrupt cuts before rename, after rename and after directory sync. All recovered committed WAL data, passed integrity checks and preserved the source DB and WAL. | Evidence covers ext4 on a RAM-backed virtual disk only. |
| Signed upgrade | No release attempted. | Before release, exercise signed installers, Gatekeeper, Windows replacement and cancellation with outstanding work on disposable machines. |

Keep Git stash deletion disabled. Apply by object ID remains available. [CI for ed2aecf](https://github.com/aagzamov-dev/Rookery/actions/runs/52750905513) passed all four jobs, including native credential tests and Linux shutdown. This run predates P1–P11.

## Phase 3 — Performance and connection lifecycle

### P1–P11 on main

[CI at 36fab03](https://github.com/aagzamov-dev/Rookery/actions/runs/52755365073) passed Linux, Windows, macOS and SQL integration. Two follow-up fixes quoted the SSH test filter in YAML and handled an aborted Linux document portal connection during bounded test cleanup.

| ID | Behavior | Verification |
|---|---|---|
| P1 | Pause relative-time labels while the window or tab is inactive or the workspace is locked. Resume immediately. | Inactive database modal clock went from 240 callbacks per minute to zero. Auto-lock still ran four times per minute. |
| P2 | Refresh Dashboard ages only when visible with time-sensitive data. Keep sync and database jobs running. | Switching tabs and returning updates the displayed age without duplicate clocks. |
| P3 | Index Docker samples by ID and reuse filtered groups across statistics updates. | Lookup uses the longest matching ID prefix. Recreating a container with the same name and a different ID no longer inherits the old sample. |
| P4 | Batch local and remote Docker statistics on two-second ticks. Expire a sample on the first tick at or after six seconds. | Tests cover partial batches, empty snapshots, inventory failures and stream retries. |
| P5 | Compare active and hidden display work. | See the simulated React comparison and the native Linux WebView measurements below. |
| P6 | Limit SSH input to 1 MiB and 128 outstanding writes in the core, including work in progress. Serialize desktop writes with a separate 1 MiB bound. | Overflow keeps the shell alive. Enter cannot submit a truncated line. Wait for the queue to drain before using Ctrl+C to resume. The remote program can interpret Ctrl+C as an interrupt. |
| P7 | Share a single 30-second grace timer per host. Recheck lease ownership with the transport locked. | Rapid releases, synchronous detach and acquisition racing with idle cleanup. |
| P8 | Cancel late tab attachments and retries. Release late leases by their own ID. | Close during connect, reopen, retry during detach and stale session snapshot tests. |
| P9 | After event loss, compare registered channels with the active SSH and local PTY IDs. Preserve the 128 most recent retryable SSH exit IDs. | Only a known transport failure is eligible for automatic recovery. Unknown and clean exits wait for explicit input. SQL failures no longer block SSH status refresh. Older snapshots cannot overwrite newer recovery requests. |
| P10 | Let close and resize progress during stalled SSH writes. | Local exit releases the lease immediately. The terminal task keeps the close request until SSH accepts it or the transport ends. Loopback tests verify server receipt while a separate tab stays connected. |
| P11 | Discard unsent desktop input on channel loss, disposal and vault lock. Never replay a command in a replacement channel. | Tests cover deferred writes, locked input, standard SSH, tmux and replacement channels. Input already accepted by the remote host cannot be withdrawn. |

### Before and after P1–P11

The comparison uses `ed2aecf` as the baseline on the same Linux machine. The figures describe specific test workloads and are not release targets.

| Workload | Before | After |
|---|---:|---:|
| Visible Dashboard, CPU time / React commits | 109.70 ms / 20 | 109.78 ms / 20 |
| Hidden Dashboard, CPU time / React commits | 108.21 ms / 20 | 0.02 ms / 0 |
| Docker statistics update and lookup, 500 rows | 3.219 ms | 0.037 ms |
| Docker statistics update and lookup, 1,000 rows | 14.494 ms | 0.077 ms |
| Tasks retained after 1,000 failed acquisitions of one host | 1,000 | 1 |
| Server receives resize during a stalled write | Timed out at 500 ms | 0.049 ms |
| Local terminal exit event during a stalled write | Timed out at 500 ms | 0.071 ms |

- Dashboard used React Profiler and Node process CPU time in happy-dom. Forty synthetic hosts and a last-sync timestamp were mounted for 20 separate simulated 30-second ticks per condition. The median covers eight alternating paired rounds after two warm-ups. The foreground difference is within run-to-run variation. These values exclude WebView rendering and OS window management.
- Docker used 12-character statistics IDs against full IDs. Each of seven alternating rounds measured 12 complete store updates and lookups with matching checksums. The median excludes IPC, painting and the Docker daemon.
- SSH timings are single observations on a private loopback server. The regression checks a 500 ms bound. A separate test holds the SSH queue full for over 250 ms and verifies that the pending close is delivered after the queue drains. Linux CI runs `cargo test --locked -p rookery-core --lib terminal::recovery:: -- --ignored --test-threads=1` for these cases.

### P12–P16 on main

[CI for f177119](https://github.com/aagzamov-dev/Rookery/actions/runs/52758380050) passed Linux, Windows, macOS and SQL integration. The first macOS job was cancelled before it ran. Retrying that job on the same commit passed, including native credential storage.

These Linux measurements compare with `36fab03` on RAM-backed fixtures. Timings describe the named operation and exclude desktop rendering.

| Workload | Before | After |
|---|---:|---:|
| P12 unchanged 64 MiB peer, extra peak RSS | 66,936 KiB | 1,616 KiB |
| P12 unchanged peer scan | 454 ms | 432 ms |
| P13 sorting 20,000 entries | 31.34 ms | 3.15 ms |
| P13 complete local listing | 63.55 ms | 29.25 ms |
| P14 operation path queries per clean status | 3 | 1 |
| P14 Git command sequence in a clean linked worktree | 6.03 ms | 4.52 ms |
| P15 parsing 5,000 names in a single 60,000-byte batch | 171.41 ms | 0.80 ms |
| P15 peak retained record buffer capacity, 2 MiB line in 8 KiB chunks | 1,049,216 B | 65,576 B |

- **P12** Three isolated debug runs per version measured median extra RSS and elapsed time with a cached sparse peer. Both read 67,108,970 bytes. Streaming the full digest detects replacements with unchanged size and timestamp. A same-size changed file needs a second pass on the same handle. Failed imports remain retryable. The disposable rclone conflict and recovery test passed.
- **P13** Twenty interleaved optimized runs used the extracted local listing code. Temporary lowercase keys reduced sort allocations from 1,206,541 to 40,001. Directory priority, stable Unicode ties and the 20,000-entry limit are preserved.
- **P14** Median of 64 interleaved command sequence measurements. Each refresh checks current merge and rebase state. If a path contains a newline, individual queries follow the combined query. The timings exclude Rust parsing and IPC.
- **P15** Nine debug samples measured the parser in isolation. It scans new input once and buffers at most 64 KiB of record data. Oversized names stop the search with a truncation flag. Long content lines keep a preview and skip the remainder. Reaching 16 MiB stops collection immediately. Local cancellation and the fallback deadline also cover waiting for process exit after stdout closes. On Unix, stopping early terminates the dedicated search process group, including quiet workers. Windows retains direct child cleanup. The follow-up below also covers cancellation during SSH setup.
- **P16** Measurement only. Freshness checks still read the vault and block stale writes and pending credential recovery. Median guard time for 10, 100 and 1,000 synthetic identities was 0.041, 0.336 and 3.704 ms respectively. The corresponding p95 was 0.044, 0.351 and 3.960 ms. Median password lookups alone took about 0.029 ms. With the guard they took 0.071, 0.366 and 3.915 ms. These debug runs used 10 warmups and 100 samples per size, excluding contention, database access, unlock, keychain and network time. There is no production vault change.

Run the ignored core tests `unchanged_peer_scan_uses_bounded_memory` (Linux), `measure_search_collector` and `benchmark_ssh_vault_freshness` separately with `--ignored --nocapture --test-threads=1`. Keep the memory sampler isolated from other tests.

### P17–P21 on main

[CI for c63e7e2](https://github.com/aagzamov-dev/Rookery/actions/runs/52762239999) passed Linux, Windows, macOS and SQL integration, including native credential storage, Linux shutdown, GLib dependency checks, SSH forwarding and staged uploads. These jobs predate the follow-up tests and search cancellation fix below.

These checks compare local changes with `f177119`. They use simulated desktop IPC, isolated subprocesses and a loopback SSH server. Counts measure requests and correctness. Only the line splitter benchmark measures elapsed time.

| Workload | Before | After |
|---|---|---|
| P17 six overlapping event gaps | Six database status reads in flight. Failure could skip other services. | One active read plus one follow-up per service in this burst. |
| P18 database progress and Git refresh races | Delayed replies overwrote progress or restored removed folders. | Newer events and replacement requests win, including canonical Git folders. |
| P19 200 batches of 16 KiB, two-byte lines | 122.28 ms | 28.31 ms |
| P19 2,000 batches of about 16 KiB, 47-byte lines | 88.07 ms | 52.17 ms |
| P19 200 unterminated 272 KiB lines in 16 KiB chunks | 195.87 ms | 83.80 ms |
| P20 successful local Docker import in the fixture | Three CLI calls during preflight and one after confirmation | Five during preflight and four after confirmation |
| P21 nine remote actions with missing exit status, including a two-image removal | Four false successes and ten requests | Zero false successes and nine requests. The second removal was skipped. |

- **P17–P18** Database jobs, active queries, SQL sessions, dashboard sync and backup status each recover independently. A failed session status read marks only unchanged connected SQL sessions lost. A terminal database snapshot takes priority over running progress. For queries, a second absence confirms completion even when queued rows arrive during both reads. The latest rows are retained. No query is replayed. Stale replies cannot undo live backup and sync updates. Regression tests use deferred replies in `events.recovery.test.ts` and `git.test.ts`.
- **P19** Linux medians of five optimized runs on extracted splitter code. The parser scans incoming chunks without draining the front of the buffer for each line. Local Docker now delivers a final line on each pipe's EOF, even if the other pipe stays open or the process fails. SSH log follow already flushes on exit and close.
- **P20** The local CLI checks daemon identity around each inventory and rejects newly conflicting tags, malformed results and changed archive bytes. The job hashes the original bytes without repeating decompression, then passes the verified file to Docker on stdin. This still reads the archive twice after confirmation, once for verification and once for loading. A path replacement cannot redirect that open file. A concurrent in-place write or daemon state change after the last check remains possible. Fake Docker tests do not measure real daemon latency.
- **P21** Restarting a container, signalling a process, installing shell integration and recursive deletion all require an exit status. File copy, archive, Git and image actions report missing confirmation even if stdout looks successful. The loopback fixture captures requests without executing them and distinguishes a refused command, a nonzero exit and a confirmed success. The desktop keeps uncertain archive cancellations visible.

The Linux verification covered 509 passing core tests across the main run and targeted reruns. Two restart fixtures could not launch their child process when a concurrent build replaced the executable. Both passed once the build finished. Nine ignored cases and seven environment-specific filters were outside that run. Four Tauri tests and 425 desktop tests passed. Review found two completion races. Both new tests failed before correction and passed afterward in a focused 27-test run. TypeScript and generated binding comparisons passed.

### Phase 3 live verification

**P1–P21 verification complete for the measured scope.** [CI on a6ac67b](https://github.com/aagzamov-dev/Rookery/actions/runs/52767061470) passed all four jobs. Each desktop platform passed 427 frontend tests. The core runs passed 510 tests on Linux, 487 on Windows and 508 on macOS. Linux also passed the five loopback recovery checks. SQL integration passed three database checks and two SSH forwarding and upload checks. The Windows and macOS probes below measure native timer behavior. Full-process CPU, memory and GPU comparisons cover Linux only.

The follow-up Linux core run passed 510 tests with 11 ignored and seven external or environment-specific cases filtered out. After review, all five loopback SSH recovery checks and the live Docker test passed separately. Another focused run passed 34 tests with one ignored. Generated IPC bindings matched the repository.

#### Native Dashboard on Linux

A debug Tauri build of `c63e7e2` loaded production Vite assets in WebKitGTK 2.54.5 under Xvfb with software rendering. The baseline used the same application with only the Dashboard component restored to its version before `61d698e`. Each launch used a private profile, 40 synthetic hosts with saved snapshots and no live SSH polling.

The probe recorded the 30-second Dashboard timer, document visibility and focus. Each window stayed visible for 38 seconds and hidden for 38 seconds after two seconds of settling per state. The harness then restored it. The first pair ran current then baseline, the second in reverse. CPU seconds include the native app and WebKit web and network processes. Peak RSS sums their once-per-second resident sizes and can count shared pages more than once.

| Window state and version | Dashboard ticks per run | CPU seconds, runs 1 and 2 | Peak summed RSS KiB, runs 1 and 2 |
|---|---:|---:|---:|
| Focused, baseline | 1 | 3.04, 2.97 | 726,192 and 719,436 |
| Focused, current | 1 | 3.04, 3.03 | 730,308 and 727,916 |
| Hidden, baseline | 1 | 0.07, 0.07 | 716,344 and 711,660 |
| Hidden, current | 0 | 0.04, 0.05 | 720,040 and 717,328 |

Both current runs cancelled the timer when hidden and scheduled exactly one new timer when restored. Hidden CPU fell by only two or three 10 ms accounting ticks. The runs establish timer behavior, with no clear improvement in foreground CPU or memory.

#### Hardware rendering on Linux

The same native binary and Dashboard variants ran in a private headless Gamescope 3.17 session with Xwayland and a Radeon RX 580 on Mesa 26.3.3. The order was current, baseline, baseline, current. Each focused and hidden sample lasted 38 seconds. Both Rookery and the WebKit web process accumulated AMD graphics engine time while focused, verified through Linux DRM client counters. The table sums their graphics time and excludes the compositor. CPU and RSS use the same process scope as the software-rendered comparison.

| Window state and version | Dashboard ticks per run | CPU seconds | Peak summed RSS KiB | Graphics engine ms |
|---|---:|---:|---:|---:|
| Focused, baseline | 1 | 0.53, 0.48 | 552,784 and 558,228 | 495.78, 473.61 |
| Focused, current | 1 | 0.50, 0.49 | 549,324 and 558,716 | 482.55, 482.92 |
| Hidden, baseline | 1 | 0.09, 0.06 | 542,336 and 546,684 | 0, 0 |
| Hidden, current | 0 | 0.06, 0.06 | 541,140 and 548,112 | 0, 0 |

Both current runs resumed exactly one timer after restore. The measurements confirm the hidden callback was removed. They show no consistent CPU, memory or graphics savings.

#### Repeatable native timer probe

The optional `[desktop-probe]` marker in a push commit message runs an extra step on Windows and macOS in the main CI workflow. It builds a separate Tauri example and Vite page with the real Dashboard, window activity tracking and 40 synthetic snapshots. No server, vault or Rookery core is started. This probe measures timer behavior only. For full application CPU and memory, use the separate Linux comparison above.

The native window stays open for 36 seconds after the Dashboard mounts, hides for 36 seconds and returns for four seconds. Read the `dashboard-result` line in the job log. Each entry gives milliseconds since navigation, event, document visibility and focus. Verify a focused tick, cancellation on hide or after the two-second blur grace period, no tick while hidden, and one live timer after restore. Job completion records a trace. Missing focus or visibility transitions make the affected interval inconclusive.

| Platform | First focused tick | Inactive behavior | Restore |
|---|---:|---|---|
| WebKitGTK on private Xvfb | 30.003 s after scheduling | Hidden state cancelled the timer in 6 ms from blur. Zero hidden ticks. | One new timer 3 ms after focus |
| [WebView2 on Windows](https://github.com/aagzamov-dev/Rookery/actions/runs/52767061470/job/163322021028) | 30.003 s after scheduling | The document reported visible after the native window hid. Blur cancelled the timer after 2.009 s. Zero hidden ticks. | One new timer 13 ms after focus |
| [WKWebView on macOS](https://github.com/aagzamov-dev/Rookery/actions/runs/52767061470/job/163322021320) | 30.010 s after scheduling | Hidden state cancelled the timer 12 ms after blur. Zero hidden ticks. | One new timer 42 ms after focus |

The initial Windows example stopped before startup with `STATUS_ENTRYPOINT_NOT_FOUND`. Tauri links the Common Controls v6 manifest into binary targets. Linking the same generated resource into MSVC examples fixed the hosted probe. The app binary's link settings are unchanged.

#### Docker imports and statistics on Linux

Two measured runs used a separate rootless Docker 29.10.1 engine with a private Unix socket, VFS storage on tmpfs and a synthetic 922,112-byte archive. No external image was pulled. Each run retained a second tag on the original layer. These are warm-layer timings, not estimates for large or uncached images.

| Operation | Run 1 | Run 2 |
|---|---:|---:|
| Inspect archive, three observations per run | 9.25–9.81 ms | 9.79–10.40 ms |
| Check destination, three observations per run | 75.39–100.92 ms | 63.62–69.32 ms |
| Load an absent tag | 52.56 ms | 52.61 ms |
| Refuse a replacement after the tag changed | 44.85 ms | 23.44 ms |
| Load the replacement after new approval | 76.95 ms | 49.43 ms |
| First statistics event | 2.001 s | 2.002 s |

The stale approval preserved the replacement image ID. Fresh approval restored the selected archive's ID. A network-disabled sleeper produced a 12-character stats ID matching the 64-character inventory ID and 380 KiB of memory usage. This exercises real Rust subscriptions. The separate desktop store tests cover matching. The fixture used a private client profile with its own Docker socket link. It does not test automatic discovery of an arbitrary rootless Docker context. These runs did not measure the pre-P20 code. A third check passed after the fixture switched to a sleeper that exits after 60 seconds even when running as PID 1.

To repeat, build the core test binary first. Use a dedicated Linux daemon in a private directory under `/tmp` with `docker.sock` and `data` directly below it. Set `ROOKERY_TEST_DOCKER_DIR` to that directory, `HOME` to its `client` subdirectory and `DOCKER_CONFIG` to `$HOME/.docker`. Link `$HOME/.docker/run/docker.sock` to the private socket. Run the binary with `--ignored --exact imageimport::tests::live::local_docker_import_and_stats --nocapture`. The test requires a static C toolchain and tar. It checks the socket and daemon data root, leaves its synthetic images in that isolated store and removes its container. Stop only the disposable daemon afterward.

#### Large Docker archive with cold and retained layers

Two independent Docker 29.10.1 rootless engines started with empty image stores on tmpfs using VFS. Each archive contained a different 128 MiB random payload and occupied 134,236,160 bytes. After loading it once, the test retained a second tag, removed only the target tag and loaded the same bytes again. The expected image ID matched after all four imports.

| Operation | Cold 1 | Warm 1 | Cold 2 | Warm 2 |
|---|---:|---:|---:|---:|
| Inspect archive (ms) | 55.68 | 47.17 | 54.03 | 47.14 |
| Check destination (ms) | 34.15 | 51.63 | 32.25 | 51.25 |
| Import (ms) | 289.60 | 142.79 | 287.33 | 162.84 |

These numbers compare layer reuse on one build. They do not measure disk performance or changes between releases. To repeat, use the private setup above with a fresh empty daemon for each pair and the test filter `--ignored --exact imageimport::tests::live::local_docker_large_cold_and_warm_import --nocapture`. The separate small fixture now explicitly marks its sleeper executable and passed under umask `077`.

#### Search cancellation

A loopback server accepted TCP and withheld the SSH greeting. Before the fix, cancellation exceeded the 500 ms test limit. Afterward it returned in 0.042 ms in one run. Cancelling a waiting search leaves the first lease connecting. Cancelling the last one returns the host to idle. A separate connected tab remained usable. The Linux loopback filter includes both new search regressions alongside three terminal recovery cases.

On a shared connection, a delayed channel confirmation previously left a channel open beyond the two-second test limit. The client now keeps an owner for the pending request. If confirmation arrives after cancellation, the owner closes the channel without sending the command. The test then completes another search on the same connection. Only one search can open a channel at a time per host. A server that never replies can delay later searches until the transport closes. Already running searches can continue streaming.

A portable test holds a child process's input open and checks for output EOF on cancellation. [Windows CI on 48ea896](https://github.com/aagzamov-dev/Rookery/actions/runs/52764806754/job/163314406887) passed the direct-child regression. [Linux CI](https://github.com/aagzamov-dev/Rookery/actions/runs/52764806754/job/163314406754) passed that test, the Unix descendant test and all five SSH recovery cases. Windows coverage only establishes direct child cleanup.

### First Linux baseline

The local debug build used four Tokio workers, one loopback OpenSSH server and one or four independent SSH profiles. Each profile held one terminal. Each sample ran for five seconds after one second of settling. Polling requested one metrics sample per second per profile. These runs measure the Rust test process separately from WebView rendering.

| Profiles | Polling | CPU, one core | RSS KiB | Events | JSON bytes | Largest queue sample |
|---:|:---|---:|---:|---:|---:|---:|
| 1 | Off | 0.0% | 55,648 | 0 | 0 | 0 |
| 1 | On | 0.2% | 56,644 | 5 | 1,595 | 1 |
| 4 | Off | 0.4% | 57,152 | 0 | 0 | 0 |
| 4 | On | 0.4% | 57,376 | 20 | 6,424 | 3 |

- CPU resolution was about 0.2 percentage points. Queue samples include the event being consumed. No receiver lag occurred. JSON totals exclude Tauri framing. Linux `rchar` increased by 104 bytes per interval, consistent with reading the measurement counters themselves. Measure backup file reads separately. This counter cannot establish network traffic.
- With four sessions retained and polling stopped, 30 extra terminal opens and closes took RSS from 57,380 to 57,492 KiB after a one-second settling period. Repeat longer runs before drawing conclusions about memory growth.
- Three empty-profile launches took 590.3, 441.5 and 412.4 ms from process start to a visible, enabled and focused master-password field plus two animation frames. The debug Tauri binary ran in private Xvfb with software rendering and Vite production assets served on loopback. A temporary page probe signalled the local server at that point. This excludes vault unlock and workspace restore.
- The follow-up measurements above cover unchanged backup reads, memory and actual window visibility.

For the core benchmark, build the Linux test binary with `cargo test --locked -p rookery-tauri --lib --no-run`. Use an isolated loopback OpenSSH server with a disposable password account named `fixture`. Put the port, password and pinned Ed25519 SHA256 fingerprint on separate lines in a private mode-0600 file. Run each check in a fresh profile.

```sh
python3 scripts/test_linux_desktop.py /usr/bin/env ROOKERY_LOOPBACK="$config" \
  "$test_binary" --ignored --exact desktop_checks::performance::baseline --nocapture
```

For `desktop_checks::close_while_publishing`, use the same command with that test name. On the disposable server only, wrap `ln` so it runs the real command and delays its successful reply by three seconds for paths containing `rookery-close-`. Discard the fixture after the test.

## Phase 4 — Maintainability and delivery

### M1–M3 local checks, 31 December 2026

- **M1** Git ignores only the desktop TypeScript build metadata under `apps/desktop/tsconfig.tsbuildinfo`. The local cache survived and `npm run typecheck` left Git status unchanged. Both lockfiles and the IPC bindings remain tracked.
- **M2** Run `node .github/scripts/check-bindings.cjs` from the root. It runs the locked core suite with a temporary ts-rs output directory. All 123 files matched after normalizing line endings and trailing spaces or tabs. The regression fixture rejects new, missing and edited files. The command test compares 166 names across the current Rust declarations, handler and TypeScript wrappers. It checks names only. Extend the module lists if commands move to new files.
- **M3** An older macOS app contained 31 JavaScript map filenames. The normal Vite build now omits maps and CI checks the directory Tauri embeds. A local macOS debug app packaged all 33 production assets with no JavaScript map filenames. For private diagnostics run `npm --workspace apps/desktop run build -- --sourcemap --outDir <absolute-directory-outside-dist>` with a separate output path. This produced 32 maps. Signed release artifacts and other platforms remain unverified locally.

GitHub reported no open Dependabot alerts on main. Both full and production-only npm audits returned zero vulnerabilities. OSV reported four maintenance notices across 734 registry entries in the merged Cargo lockfile. [chrono](https://osv.dev/vulnerability/RUSTSEC-2026-0543) comes through russh-sftp. Linux notification and opener dependencies use [zbus_names](https://osv.dev/vulnerability/RUSTSEC-2026-0371) and [zvariant](https://osv.dev/vulnerability/RUSTSEC-2026-0370) at runtime. [zvariant_derive](https://osv.dev/vulnerability/RUSTSEC-2026-0372) is a build-time macro. Track upstream migrations separately.

The Tauri 2.13 upgrade resolves GTK 0.19 and GLib 0.22.11 on Linux. The 0.18 patch is no longer active. CI checks the shared upstream version, the original vendored backport checksum and mixed-direction iteration. [CI on 6370767](https://github.com/aagzamov-dev/Rookery/actions/runs/52924977533) passed all four jobs, including Linux GLib verification, before M4.

### M4 — Lock and exit during transfers

Vault lock and native exit share a 30-second cleanup window for Docker imports and SFTP uploads. Both stop new work before requesting cancellation. Lock clears secrets immediately and keeps SSH available during cleanup. Once exit begins, a concurrent lock or unlock cannot reopen either queue. A timeout ends the wait and leaves the worker responsible for its own cleanup.

The last worker now wakes all waiters after cleanup. Both services use the same admission rules and subscribe before checking for active work. They keep their own cancellation flags, status events and remote file handling. Native exit still preserves the original exit code and the updater restart exception.

**Local checks on macOS.** Before the change, both regression tests found pending waiters after the final cleanup. After the change, four checks passed ten consecutive runs covering concurrent waiters, completion during registration, late completion after a timeout and a delayed publication reply. The loopback Docker import test also exercises repeated exit during vault lock. These checks establish wakeup behavior, not an end-to-end speedup.

The locked suite passed 520 core tests, the passwordless integration test, five additional SSH recovery checks and four Tauri tests. All 427 frontend tests, typechecking, command coverage, isolated binding generation, the production frontend build, source-map checks and the native debug build passed. The 34 focused tests were rerun after strengthening the SQL lock test.

**SQL backup audit.** M4 identified a race where late cancellation could label a completed database file job cancelled. M6 addresses it separately from transfer shutdown.

### M5 — SQL transaction state

The SQL editor, transaction buttons and cell edits share the session’s pending row count. Rolling back to a named savepoint restores its count. A chained commit or rollback starts a fresh count and clears the previous transaction from the review. PostgreSQL keeps pending changes across a repeated `BEGIN`. A rejected PostgreSQL commit clears stale pending state and asks the user to verify the outcome.

MySQL and MariaDB report whether the transaction is still open after each statement. Rookery uses that status for implicit commits and temporary tables. The toolbar explicitly ends the transaction even when the server defaults to automatic chaining. A lost connection clears pending state and warns the user before retrying. Rookery does not replay the write.

When editing ends during a writable transaction, finish it with a plain commit or rollback. Rookery blocks explicit chaining while server protection is pending and closes an empty automatic successor before restoring read-only mode. The review includes the first MySQL write when autocommit is off. A drop in pending rows invalidates cached table data, including when a rollback leaves the transaction open.

**Live verification on macOS.** Nine database tests passed using disposable PostgreSQL 16.16, MySQL 8.0.46 and MariaDB 11.4.14 servers. They covered temporary tables, savepoints, failed commits, cell edits, read-only restoration, cancellation and connection loss. With autocommit disabled, MySQL left a transaction open after a duplicate key error on the first insert. Rookery now checks server status after a nonfatal error even if the session previously showed no open transaction. Both OpenSSH integration tests passed, including query cancellation through a PostgreSQL tunnel.

The local checks passed 523 core tests, passwordless integration, five SSH recovery checks, four Tauri tests and 434 frontend tests. Typechecking, command coverage, binding comparison, source-map checks and the frontend production and native debug builds passed. Vite still reports large chunks. Table refresh was checked through the cache invalidation tests and source inspection. A manual desktop walkthrough remains unverified.

### M6 — Safe transfers and database backups

**SFTP.** A live folder upload previously reported success after another writer replaced its staging file. The same test now rejects the upload, preserves the replacement and leaves the original destination intact. Uploads check the staged content and file identity before publication. Downloads check the source length and modification time, verify the local copy and refuse a changed destination. Once a local rename starts, cancellation waits for its result.

Independent review found that a replacement with the same owner and matching contents could receive resumed writes. The OpenSSH regression reproduced this after 8 MiB by replacing the partial file with a copy that retained its permissions and timestamps. Files now checks the original device and inode before resuming writes and publishing. The replacement stayed untouched, and a normal upload resumed after two interruptions. If the server loses the reply to exclusive creation and ownership cannot be established, Files leaves the path for inspection.

**Database files.** A late cancellation no longer changes a completed job to cancelled. Server exports finish the dump and checksum before sending a separate command to create the destination. Once publication or deletion is dispatched, Rookery waits for the result. A lost reply prompts verification before retrying. Deletion checks the recorded checksum and rechecks the file identity. A cancelled import may have committed some statements.

**Live verification on macOS.** Both OpenSSH integration tests passed, covering a lost reply, interrupted and resumed SFTP uploads, a substituted folder stage, download cancellation, a competing local writer and SQL forwarding. Nine direct SQL tests passed. Native backup tests exported, refused a duplicate destination, downloaded, restored, checked the restored rows and deleted the backup on PostgreSQL 16.16, MySQL 8.0.46 and MariaDB 11.4.14. They also covered compressed SQL on both MySQL-family servers and a PostgreSQL server backup through SSH. A separate PostgreSQL cancellation test confirmed that the first insert survived and the second did not run.

To repeat the backup checks, use an empty disposable `rookery_backup_test` database and set `ROOKERY_TEST_BACKUP_URL` for one engine at a time. Run the ignored `native_backup_round_trip` test with compatible native clients. PostgreSQL also supports `postgres_partial_import_cancellation` and, with `ROOKERY_TEST_SSH` and server-side `pg_dump`, `server_backup_round_trip`. Run them serially. The local PostgreSQL 18 restore client failed against PostgreSQL 16, and the installed MySQL client lacked MariaDB’s authentication plugin. The reruns used PostgreSQL 16 and MariaDB 11.4 tools respectively.

**Local checks on macOS.** The locked run passed 534 core tests, passwordless integration, five additional SSH recovery tests and four Tauri tests. All 434 frontend tests passed, along with typechecking, command coverage, isolated binding comparison, the production frontend build, source-map checks and the native debug build. Two shell fixtures for backup cancellation and gzip timed out during an intermediate run. Both passed three consecutive isolated runs and the full rerun without changing their timeouts.

**Limits.** Verifying staged files adds reads and remote commands. The tested SSH host provides GNU coreutils, including `stat -c`, `ln -T` and `mv -T`. A final identity check and a rename or unlink are separate filesystem operations, so a competing writer can still race that interval. A change that preserves source size and modification time may escape download detection.

**Windows file identity.** The first M6 CI run showed that a replacement could share the original file’s timestamps and be removed during backup cleanup or deletion. Windows now compares the volume serial number and file index from open handles for backups and SFTP downloads. The download regression also checks a replacement containing identical bytes.

### M7 — Shared file checks and SQL safeguards

**Local files.** SFTP downloads and SQL backups now use the same local file version in `computer.rs`. The version records size, modification and creation times, and the platform file ID. Backup cleanup checks ownership even after writing changes the file size. Downloads still check the destination’s full version before publishing. Remote upload checks and cancellation remain separate because the server can complete a request after the client loses its reply.

**SQL.** The connection now selects the rollback statement for toolbar actions, failed edits and read-only recovery. MySQL and MariaDB still suppress transaction chaining and connection release. Queries and cell edits share the client timeout, which expires two seconds after the configured server timeout. The desktop store clears rows, columns and notices from both overflow events before reporting the error and finishing the run. The regression test checks that late chunks cannot repopulate it.

**Scope.** The Tauri commands already delegate to core and share password resolution. Session revisions and job snapshots have different ordering rules. These paths, the public commands and the stored data format are unchanged.

**Verification on macOS.** All 534 core tests selected by the locked run passed. Passwordless SSH, five SSH recovery checks, four Tauri tests and 434 desktop tests also passed. Typechecking, command coverage, generated binding comparison, source-map checks and both the production frontend and native debug builds passed. Vite still warns about large chunks.

Both live OpenSSH tests passed, including interrupted SFTP transfers, staging-file replacement and lost publication replies. Nine direct SQL tests passed. Native backup and restore verified the restored rows on PostgreSQL 16.16, MySQL 8.0.46 and MariaDB 11.4.14. PostgreSQL backup and restore through SSH and cancellation during a partial import also passed. Independent review identified an unnecessary Windows metadata lookup during backup deletion. The final code reuses the open handle. Native Windows and Linux runs remain outstanding.

**Follow-up CI.** [M7 on main](https://github.com/aagzamov-dev/Rookery/actions/runs/52942135736) passed on Windows, Ubuntu and macOS, including the file replacement tests. The Ubuntu job exercised last-window shutdown on an isolated desktop. The SQL integration job also passed.

### M8 — Release recovery with mocked assets

**Uploads.** Builders reuse matching files after lost responses. They check reported sizes and SHA-256 digests when available and confirm that the uploaded file IDs still match before marking a platform ready. Combining duplicate drafts uses the same ID check.

**Publication.** A missing platform marker could allow an empty draft to go public. A replaced installer could also leave a receipt pointing to the old file. The publisher now requires each completed platform on the canonical release, reads back the update manifests and checks file IDs before writing receipts and again before making the release public. If a public manifest replacement fails, it tries to restore the previous version without overwriting a completed replacement. See [recovery steps and offline tests](06-AUTO-UPDATE.md#recovering-an-interrupted-release).

**Local verification.** All 60 tests passed on macOS. The 49 mock release tests cover partial uploads, lost replies, invalid metadata, competing writes, platform fallbacks and recovery. Four tests exercised the locked Rust verifier with disposable signing keys. Seven tests covered website downloads and the download page. No GitHub release, production signing key or real installer was used.

### Phase 4 verification follow-up

**Assessment.** M1–M8 are implemented. [CI on 372566a](https://github.com/aagzamov-dev/Rookery/actions/runs/52944150478) passed on Windows, macOS and Ubuntu, plus SQL integration. That run predates the two CI changes below. The strongest evidence comes from the tests that interrupt real transfers, restore database rows and reject inconsistent release assets. Release approval still depends on the [pre-release checklist](06-AUTO-UPDATE.md#pre-release-checklist).

**Disposable SQL and SSH checks.** The SQL job now runs the existing database and SSH tests with PostgreSQL 16, MySQL 8.0, MariaDB 11.4 and OpenSSH. It also runs native backup and restore, including plain and gzip SQL, PostgreSQL archives, a PostgreSQL server backup over SSH and partial import cancellation. Each round trip refuses a duplicate export, downloads the backup, drops the generated table, restores the data, checks a text value and a NULL, and deletes the backup. This exercises synthetic data only.

Run `bash scripts/test-sql-integration.sh --disposable` from the repository root with a local Docker engine, Cargo, OpenSSL, `psql`, and PostgreSQL 16 `pg_dump` and `pg_restore` on PATH. The script creates its own credentials, databases and loopback ports. It requires cgroup v2 with swap disabled for PostgreSQL and a private 512 MiB RAM filesystem covering the data, WAL and temporary tablespace. The MySQL and MariaDB clients run in containers matching the server versions. The script removes its containers on exit.

**Windows shutdown.** A Windows CI step runs the same last-window test as Linux with a separate temporary profile and WebView2 directory. It closes a hidden Tauri window with a pending folder upload, checks cancellation, and expects one deferred exit followed by a successful exit. A skipped test or a five-minute timeout fails the Windows step.

**Local evidence on macOS.** Two disposable runs each passed nine direct SQL tests, four backup and restore runs, partial import cancellation and both SSH/SFTP tests. After independent review, the script clears inherited `ROOKERY_TEST_*` settings. The second run passed with invalid settings for a Docker archive, SSH restart, agent key and backup URL. Simulated results with eight direct tests, zero backup tests or a missing named test failed as expected.

The locked suite passed 534 core tests, passwordless integration, five SSH recovery checks and four Tauri tests. All 434 desktop tests, five Linux fixture cleanup tests and 60 offline release and download checks passed. Typechecking, command and binding checks, source-map checks, actionlint, ShellCheck and both builds passed. Vite still reports large chunks.

### Remaining verification

- [M8 hosted CI](https://github.com/aagzamov-dev/Rookery/actions/runs/53181507632) passed the Windows shutdown and Ubuntu SQL checks. Repeat them on release changes.
- Verify signed installation, update cancellation, pending vault writes and profile recovery on disposable machines before release. A cancelled import can leave committed statements. Check the destination before retrying.
- GitHub release operations are separate requests. An outage or terminated runner can still require a retry. The mock tests cannot confirm live service timing or installation on each target system.

## Phase 5 — UI and UX

Keep the existing commands, session state, shortcuts and safety checks as each screen adopts the prototype. Verify the real desktop workflows before marking a milestone complete.

### M1 and M2 — Complete locally

- **M1 · Audit and prototype.** Captured the existing workflows and built the interactive HTML reference. Archived the editable source and generated HTML in `Rookery-M1-source.tar.gz` before M2. The archive is kept outside the repository.
- **M2 · Shared workspace and dashboard.** Added labelled navigation, icon hints, eight workspace themes including Rookery Classic, custom color preview and JSON import/export. Rookery Default and Compact are the defaults. Standard and Spacious adjust controls and row heights. Previous Comfortable settings map to Spacious. Server terminal overrides retain priority. The dashboard supports list and grid views, search, attention details, sync and direct workspace actions.

All 467 desktop tests, TypeScript checks and the desktop production build passed. Vite still warns about large chunks. Native macOS checks used seven sample records and stored metrics in an isolated profile. Screenshots cover the default list, Classic settings, Light grid and a custom preview. Verified all three spacing modes, preference reload, preview cancellation and accessible rail labels. Independent review identified Light theme contrast and accessible name issues. Both were corrected and rechecked.

### M3 — Terminal and tmux complete locally

The compact toolbar keeps shell tabs, tmux sessions, snippets, output copying, broadcast and the file panel together. A local tab label survives session restore independently of the server's tmux name. Detach leaves the session running. Terminate requires confirmation. The broadcast menu distinguishes one server from all terminals, including local shells. The banner lists eligible recipients and lets the user stop broadcasting.

Copy output uses the current xterm buffer on demand. A selection copies directly. Otherwise users can preview command blocks, choose commands or output, and copy or save checked parts as Markdown. Command grouping relies on recognizable printed prompts. For other shells, use visible output, recent lines or retained scrollback and split by lines or characters. Only existing bracketed log times can be removed. Review visible secrets before exporting. The native text writer limits exports to 5 MiB.

Native macOS verification used an isolated profile and a loopback OpenSSH container with tmux 3.8b. Attached, detached and reattached a persistent session. Verified three selected commands in the clipboard and saved Markdown with two unchecked commands excluded. Captured the terminal, session manager and copy preview. All 11 terminal and tmux checks passed using the existing core test binary, including five SSH recovery tests and a private tmux lifecycle. No Rust sources changed.

The native snippet preview left a single-line command at the prompt without executing it. Verified the broadcast recipient and Stop action without broadcasting input. After independent review, Type only and alias expansion reject multiline and control input before dispatch. Use explicit Run for reviewed multiline commands. Splitting output again clears the selection, and invalid sizes block copying and export. Direct copy scans only selected rows and blocks concealed cells.

The second review corrected broadcast recovery after input overflow and command detection above a tmux status bar. Replaying two real SSH streams through xterm confirmed that command-based Markdown omits both single-line and wrapped drafts. Raw output still includes text visible at the prompt. Event tests cover native copy while locked, before unlock status loads and with concealed text. All 512 desktop tests, 11 terminal and tmux checks, typecheck, production build and whitespace checks passed. Vite still reports large chunks. Windows and Linux desktop checks remain in M9.

### M4 — Files and transfers complete locally

The Files toolbar separates folder navigation from New and Upload. The bordered selection controls stay below the list so the second click of a double-click lands on the same row, including in the terminal panel. The full view supports keyboard navigation, multiple selection and resizable, sortable columns. Folders remain first. Sort and widths reset on remount.

Transfers show the local and server paths when available, progress, rate, estimated time and session history. Retrying a file upload asks the user to select the original file again. Downloads ask for a new destination. A failed folder upload requires manual review because some files may already have arrived. Pending external edits and conflicts remain visible after errors. Dismissing a notice keeps its local path for the next save.

After independent review, folder changes close stale menus and file operations validate the SSH connection against the saved address, port, login, host key and route. This includes recursive deletion and installing shell integration for Follow terminal. A live regression reproduced wrong-target deletion on a reused connection before the fix. The corrected version rejected the stale connection and an unsupported inherited jump host. Deletion preserves trailing spaces in filenames.

Native macOS screenshots cover the Files view, transfer history and compact terminal panel using the development frontend in an isolated Tauri profile. Verified a native upload and download byte for byte and double-clicked into a nested folder in the panel. Separate OpenSSH checks round-tripped a 32 MiB file and nested paths. The rebuilt core passed three live checks covering connection reuse, interrupted uploads, external drafts, conflicts and lost publication replies. The earlier desktop executable was used for screenshots. Windows and Linux UI checks remain in M9.

All 539 desktop, 534 default core and four Tauri tests passed. Of 27 opt-in core checks, the three live file tests above and five terminal recovery tests ran separately and passed. The passwordless SSH integration test, two archive tests, IPC binding comparison, typecheck, production frontend build and whitespace checks passed. Vite still warns about large chunks.

### M5 — Git and Docker complete locally

Git groups repository, branch, upstream counts and remote actions in a compact toolbar. Changes and Stashes share the sidebar and keep the current diff open. File history, blame, editing, staging, draft protection and confirmations remain available.

Docker adds status filters, collapsible Compose groups, sortable and resizable columns, visible exit codes and labeled actions. Logs open on the right with Expand, Restore, Close and Escape. The default widths fit Memory beside the log panel at 1440 px. Image selection and transfer controls adapt to available space. Explicit log severity takes precedence over message wording.

Optional PIN setup is offered when creating a vault. Previously the decision to skip setup lasted only for the session. Existing master-only vaults now open after authentication without another setup prompt. Settings → Security still offers Set PIN. A real lock requires authentication and disabled PIN recovery remains available.

Native macOS checks used an isolated Tauri development profile. Master-only setup, lock, unlock and application restart passed. For live screenshots a temporary Vite fixture simulated foreground focus because automation put the window in the background. Git ran over loopback SSH against a disposable repository with staged and unstaged edits, a stash and a bare remote. Fetch, diff, history, blame and stash navigation passed. Local Docker checks covered real container stats, filtering, a failed exit, log pause and resume, severity filters, expand and restore, Escape, Close and image selection.

Independent review caught file-tail replay on resume and missing exit codes. Both fixes passed re-review. Pausing a file now freezes the displayed snapshot while the bounded buffer continues collecting. Over SSH, three lines stayed at three after resume, then one append during pause appeared exactly once.

All 561 desktop tests, typecheck, production frontend build and whitespace checks passed. The existing native test binary passed 184 focused core tests and five SSH recovery tests. The timing benchmark and disposable native keychain test were skipped. No personal keychain was tested. Vite still warns about large chunks. Cross-platform UI verification remains in M9.

### M6 — SQL tables, filters and error recovery complete locally

The schema tree supports searching by schema, table, qualified name and column. Preview tabs can be pinned with a button. Changing databases clears the previous table views and their filters while keeping the query editor. The grid distinguishes NULL, empty strings and JSON, aligns numbers and supports keyboard sorting and column resizing. Saved layouts, advanced WHERE conditions, CSV export, transaction review and editing safeguards remain available.

Failed reads no longer display an empty table. Retrying a failed page keeps earlier rows. Refresh columns checks current metadata and updates the sidebar. Removing invalid filters or sort keys requires an explicit action and preserves the typed WHERE condition. Connection failures on passwordless direct URLs offer password entry without saving a credential. Restored tabs avoid duplicate manual connection attempts.

Independent Astra review found missing metadata recovery, keyboard scrolling behind the header and missing JSON indicators when PostgreSQL omits result types. The fixes include a separate Retry details action, header-aware scrolling and a fallback to table metadata. Regression tests cover all three.

The isolated macOS Tauri build used the development frontend with simulated foreground focus. Native PostgreSQL screenshots cover table rows, filters, structure and recovery. Checks included password retry, 200 of 247 rows, search and visual filters, a missing ChatId condition, a live column rename, stale sort removal, pinned filters and distinct empty and no-match states. Cross-platform desktop verification remains in M9.

A second independent Astra review found that a table read could reconnect automatically and hide a transaction warning. Lost sessions now wait for explicit reconnect, invalidate stale edits and retain the warning until acknowledged. In the native app, terminating a PostgreSQL session during an uncommitted update left no replacement session until reconnect. The original quantity returned after reconnect and the warning remained visible. A 17 MiB test row now shows the 16 MiB display limit. Regression tests cover missing result batches, including when the final batch still arrives.

All 604 desktop tests, TypeScript, the production frontend build and whitespace checks passed. The existing core binary passed 79 SQL and internal SQLite tests. Sixteen additional integration checks covered PostgreSQL 16, MySQL 8, MariaDB 11.4, SSH forwarding, transactions, edits, cancellation and backup/restore. Two more SSH/SFTP checks passed. The local PostgreSQL 18 client failed restoring into PostgreSQL 16. The successful run used matching container clients with a temporary test harness. The repository integration script was unchanged. Vite still warns about large chunks.

### M7 — Editor, search, services, processes and logs complete locally

Search separates file names from contents and groups matches by file. Selecting a match opens its line in Editor. The editor shows the remote path and save state, with keyboard controls for tabs and comparisons. History, conflict handling, production review and sudo editing remain available.

Services and Processes have sortable tables, filters and labeled actions. Service journals use the existing SSH subscription lifecycle and support live and historical reads without sudo. Follow in terminal remains available. Docker, service and file logs share filters and copy or download all matching retained lines, including rows outside the viewport. The existing 5 MB text export limit applies.

Independent Astra review identified a double service suffix that could select the wrong unit, a late process refresh after Pause, delayed file opens after leaving Search and missing accessibility state on View options. Each has a regression test. Process actions recheck PID, owner, name and estimated start time after confirmation. A PID can still be reused between that check and signal delivery, particularly during a sudo prompt.

The rebuilt macOS Tauri app used an isolated profile and a development frontend with simulated foreground focus. A disposable Ubuntu 24.04 VM supplied real SSH, SFTP and systemd. Checks included opening line 3 from Search, verifying a remote save, pausing and resuming the journal, restarting the test worker and stopping a separate test process. A burst of 6,203 file log lines retained 5,000 and reported 1,203 trimmed. A native download contained exactly the one filtered error.

At 960×600 the initial split left no room for journal rows. The corrected layout gives the journal the full workspace when both dimensions are constrained. Closing it restored the filter and keyboard focus in the native test. Wider windows keep the resizable right panel.

Verification passed 632 desktop tests, the Cargo workspace suite (536 core unit tests, passwordless integration and four Tauri tests), 60 script and archive checks, six additional SSH recovery and search tests, and 18 disposable database, SSH and SFTP checks. TypeScript, IPC binding comparison, native and frontend builds, source map and whitespace checks passed. The default core run marked 27 tests ignored. The targeted runs above cover applicable integration cases. No personal keychain, tmux lifecycle, rclone or local database discovery test was run. Vite still warns about large chunks. Windows and Linux desktop checks remain in M9.

### M8 — Server login, saved identities and key selection

The login source and both copy actions share one row at the reference width. Compact uses 25 px tabs. New servers default to **This server** and Password. Check **Save as a reusable identity** to make a login available elsewhere. Existing reusable identities remain available. Duplicating a server copies its private login independently. Detached private credentials remain encrypted under **Unused server logins** until explicitly removed.

**Saved identity** supports search and names other affected servers, including inherited users. **From group** displays the inherited login. The key picker lists local SSH keys and opens a custom path field on request. Native Browse, vault keys, passwordless setup and protected clipboard actions remain available.

Rookery can copy a login inside the vault without returning its secrets to the form. Editing shared credentials requires confirmation. The server and login save together using the existing vault format. Independent Astra review led to checks for stale and deleted records, explicit passphrase removal when switching keys and preservation of pending credential edits when making a separate copy. If another instance leaves the list stale after a conflict, restart Rookery before retrying.

The macOS Tauri test used an isolated profile with simulated foreground focus. M7 saved a passphrase-protected SSH key login. M8 opened that vault and listed the same remote file over SFTP without asking again for the passphrase. After making a separate copy, choosing another local key and removing the copied passphrase, a fresh launch connected successfully. Both identities remained available. No personal vault or keychain was used. The native file chooser was mocked in component tests.

The follow-up macOS test connected with a custom encrypted key, verified that a private login stayed out of the saved list after restart, opted into reuse and reconnected after another restart. Astra identified three additional save cases. Unchecking a saved sudo password now clears it, unfinished key paths block saving and copying, and switching to a group without a login is rejected. All three have regression tests.

Verification passed 671 desktop tests, 547 core tests, passwordless SSH integration, four Tauri tests, 60 script and archive checks, six SSH recovery and search checks and 18 disposable database, SSH and SFTP checks. The default core run skipped 27 optional tests. TypeScript, IPC bindings, native and frontend builds, source map and whitespace checks passed. Vite still warns about large chunks.

The layout follow-up keeps the current Dashboard, Git and Docker designs. Terminal controls share the server tab row. Files reserves a bordered selection area next to folder actions so the list stays still during double-clicks. Database filters and structure sections use less space. Editor, Search, Services and file logs use compact tools, and Processes starts with PID. The log panels retain a labeled Close button. Browser comparisons use desktop demo data at 1024 and 1440 pixels.

The final M8 review added checks for changes made in another window. Auto sudo now asks before saving a password to a shared login, verifies the intended login at save time and refreshes the login list afterward. Bulk edits check the selection before saving. The database rechecks the group login for each affected server, including new servers using **From group**.

The final local run passed 684 desktop tests, 549 core tests, four Tauri tests, passwordless SSH integration and three live SSH/SFTP checks. An isolated M7 vault retained its original credentials after upgrading, copying a login and restarting. The macOS app reconnected with a saved encrypted key without repeating PIN setup.

### M9 — Workspace accessibility and release checks

Keyboard users can reach server groups, local shells, session menus and file actions. In Files, Shift+F10 opens the active row’s menu. Escape returns to the opener. Narrow layouts retain the selected file and its actions. Logs, Services and the editor tree expose clearer labels and focus states.

The macOS desktop build opened an isolated vault created with M7, connected to a disposable SSH server with an inherited login, attached to tmux and displayed a real Git diff. The [Git screenshot](screenshots/git.png) shows this fixture. The other public screenshots use the desktop demo with sample data.

- Chrome checked 21 views at 1024 pixels across eight themes and three spacing settings for overflow and missing button names. The website was checked from 320 to 1440 pixels.
- Local checks passed 696 desktop tests, 549 core tests, four Tauri tests, passwordless SSH and six recovery and search checks. The disposable integration run passed 18 checks covering PostgreSQL, MySQL, MariaDB, backup and restore, cancellation, SSH and SFTP.
- Type checking, production builds, binding and source map checks, 58 release and website checks, four updater checks and two archive tests passed. Vite still warns about large bundles.

Native Windows and Ubuntu visual checks and installation of the final published packages remain separate from local acceptance. CI and release workflows report platform results independently.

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

See P14 and P16 above for the follow-up measurements of clean worktrees and vault freshness during login.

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
