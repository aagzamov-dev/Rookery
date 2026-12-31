# Rookery development handoff

**31 December 2026 · main · version 1.4.1 in the checkout · no release requested**

[Repository](https://github.com/aagzamov-dev/Rookery) · [CI history](https://github.com/aagzamov-dev/Rookery/actions/workflows/ci.yml) · [Stabilization roadmap](docs/13-SECURITY-AND-STABILITY.md)

**Resume at Phase 4, M1–M3.** Phases 1–3 have completed their planned implementation and the verification described below. Some checks need specific hardware or a signed installer. Phase 4 is proposed work. Phase 5 and Phase 6 have not started in this stabilization plan.

The last project changes before this file are in [0f88306](https://github.com/aagzamov-dev/Rookery/commit/0f8830665a5b1ad2eb791828d71a4451ea0f3b1d). The handoff itself is a later commit. Pull the latest main and check its CI before editing. Do not reset to these historical revisions.

## 1. Start on another PC

You need Git, Node.js 20 or newer with npm, stable Rust via rustup, and the [Tauri 2 prerequisites for your OS](https://v2.tauri.app/start/prerequisites/). See [README](README.md#run-from-source) for Ubuntu packages and [the working guide](docs/00-START-HERE.md) for project conventions. Use your own GitHub authentication on this PC.

For a **fresh checkout** in an empty location, run the following.

```sh
git clone --branch main https://github.com/aagzamov-dev/Rookery.git
cd Rookery
git status -sb
git log -4 --oneline
node --version
npm --version
rustc --version
cargo --version
npm ci
```

If the PC **already has a checkout**, inspect it first. Preserve local work. When clean, switch to main and fast-forward only. If branches diverge, inspect the differences before merging. Do not force a reset or automatically stash changes.

```sh
git status -sb
git remote -v
git fetch origin
git switch main
git pull --ff-only origin main
git status -sb
git log -4 --oneline
```

Reuse compatible dependencies and incremental build outputs. `npm ci` replaces an existing node_modules tree, so reserve the command above for a fresh installation. Run commands from the repository root. Use `npm run dev` to open the native application when wanted. The frontend alone cannot verify SSH, the OS keychain or native window behavior.

**Git transfers source and documentation.** It does not migrate your application vault, saved hosts, private keys, passwords, local database, remote sessions, signing credentials or development caches. Use [Rookery's data and sync guide](docs/04-DATA-SYNC-SECURITY.md) if you need application data on the new PC. Never put those secrets into this repository or a chat. Previous benchmark profiles and logs in temporary directories are not required to continue.

## 2. What has been done

### SSH reconnect and tmux

[5d0935c](https://github.com/aagzamov-dev/Rookery/commit/5d0935c) introduced automatic SSH recovery and persistent terminal sessions.

- Standard SSH remains supported. A recognized network loss can reconnect without pressing Enter. A new shell cannot guarantee that an old command survived.
- For long jobs, open the server terminal's **tmux** menu. Create or attach to a session on the remote host. Detach to leave work running. On the other PC, connect to the same server and account and select the same session. The remote tmux server and session must still exist. A reboot can end them.
- Never resend buffered input, passwords or commands on a replacement channel. A lost reply does not prove that the command failed. Verify remote state before retrying.
- Entry points include [terminal UI](apps/desktop/src/features/server-tab/terminal), [SSH](crates/rookery-core/src/ssh.rs), [terminal](crates/rookery-core/src/terminal.rs) and [tmux](crates/rookery-core/src/tmux.rs).

### Phase 1 — Security and command targeting

- Hardened identity imports, credential consistency and recovery, vault lock behavior, snippet targets, keyboard shortcuts and broadcast recipients.
- Updated dependencies and installer verification. GitHub marked GLib alerts #1 and #58 fixed at [d874d79](https://github.com/aagzamov-dev/Rookery/commit/d874d79). This is historical evidence. Recheck the current alerts in M3. Keep the GLib backport while the GTK dependency requires it.
- Keep secrets in Rust. Preserve the existing vault, SSH host verification, authentication prompts and lock boundaries.

### Phase 2 — Data protection and recovery

- Improved SQL write detection and transaction handling, application shutdown checks, editor drafts, file conflicts, backup retention, SQLite migration, SFTP publication and temporary file ownership.
- Recovery tests covered interrupted credential writes, lost remote replies, independent sync profiles and interrupted SQLite migration in a disposable VM.
- **User decision on Git stash** — Keep Create and Apply. Apply by immutable object ID. Keep Pop and Drop disabled in the UI and rejected by both backends. Another Git client can change stash positions between selection and deletion.
- [ed2aecf](https://github.com/aagzamov-dev/Rookery/commit/ed2aecf) added bounded SSH agent waits, idle deadline handling and numbered sync conflict recovery. See the S1–S8 and D1–D12 rows in the stabilization roadmap for exact checks and exceptions.

### Phase 3 — Performance and connection lifecycle

| Work | Outcome |
|---|---|
| P1–P5 | Pause inactive clocks, avoid duplicate Dashboard refreshes, index Docker samples by ID and batch statistics. Keep auto-lock and background jobs running. |
| P6–P11 | Bound SSH input, preserve interrupt recovery, share host grace timers, handle late attach and event loss, allow close and resize during stalled writes, discard unsent input on loss. |
| P12–P16 | Stream unchanged backup comparisons, speed up local directory listings and Git status, bound search parsing and measure vault freshness. P16 retained all credential freshness checks. |
| P17–P21 | Coalesce recovery reads, prevent stale responses from overwriting newer state, improve log splitting, verify Docker imports and require confirmation of remote outcomes. |
| Follow-up | Cancel searches during SSH setup and close late channels without starting cancelled commands. Added Docker and native desktop probes. Fixed Windows probe startup by linking the existing Common Controls manifest into MSVC examples. |

Milestones in order are `61d698e`, `36fab03`, `f177119`, `c63e7e2`, `48ea896`, `3b3744f` and `a6ac67b`. Use `git show --stat <commit>` to locate the exact changes.

## 3. Verification and limitations

The last fully inspected [CI run on a6ac67b](https://github.com/aagzamov-dev/Rookery/actions/runs/52767061470) passed all four jobs. The newer handoff push has its own run. Check the exact SHA in Actions.

| Check | Result |
|---|---|
| Frontend | 427 passed on each desktop platform |
| Rust core | Linux 510, Windows 487, macOS 508 passed in the regular runs |
| Additional coverage | Five Linux SSH recovery checks, native credentials, Linux shutdown, GLib checks, three SQL checks and two SSH forwarding and upload checks passed |
| Native Dashboard | Linux software and Radeon RX 580, Windows WebView2 and macOS WKWebView each stopped hidden refreshes and restored exactly one timer |
| Large Docker import | Two independent 128 MiB layers took 287–290 ms cold and 143–163 ms with the same layer retained on rootless Docker VFS using tmpfs |
| Selected earlier benchmarks | A 64 MiB peer scan dropped from 66,936 to 1,616 KiB extra peak RSS. Listing 20,000 entries dropped from 63.55 to 29.25 ms. A 5,000-name parser batch dropped from 171.41 to 0.80 ms. |

The Windows probe stopped after the two-second blur grace period even though WebView2 still reported the hidden document as visible. macOS cancelled 12 ms after blur. Linux showed no consistent overall CPU, GPU or RAM savings beyond eliminating the hidden callback. Windows and macOS measured timer behavior only. Docker results compare cache conditions on one build. No production disk speedup was established.

**Last workstation changes at 0f88306** include the final benchmark notes, tracked TypeScript build metadata and an existing Linux AppImage startup change. With APPIMAGE and a nonempty DISPLAY, it prefers X11 with Wayland fallback unless GDK_BACKEND is already set. The incremental Linux desktop build passed. The packaged AppImage was not tested under live cursor-theme changes. A pre-existing unreachable-code warning appeared in `crates/rookery-tauri/src/commands.rs` near line 787.

### Follow-ups that still need specific environments

- Check physical suspend, lock and wake, Windows OpenSSH service and macOS agent behavior, and closing or locking during live transfers on each OS.
- Test actual cloud provider conflict behavior with two independent clients. Keep the documented external-writer race in mind. VM interruption tests do not establish physical power-loss safety.
- Test the AppImage under XWayland and a Wayland-only environment, explicit backend settings and cursor theme reloads. Windows local search cancellation verifies the direct child only. A server that never confirms an SSH channel can delay later searches for that host until the transport closes.
- Before a separately authorized release, validate signed upgrades, Gatekeeper, Windows replacement and cancellation with work in flight on disposable machines. Do not publish anything as part of this handoff.

## 4. Next work — Phase 4

These M numbers are the proposed breakdown of the broader [Phase 4 plan](docs/13-SECURITY-AND-STABILITY.md#phase-4--maintainability-and-delivery). Start with M1–M3. Keep high-risk changes separate.

| ID | Where to start | Acceptance check |
|---|---|---|
| M1 | `.gitignore`, `apps/desktop/tsconfig.tsbuildinfo` | Stop tracking only this generated metadata file. Preserve the local copy and cache. Confirm typechecking leaves Git clean. Keep lockfiles and generated IPC bindings tracked. |
| M2 | `apps/desktop/src/ipc/bindings`, `crates/rookery-tauri/src/commands.rs`, `.github/workflows/ci.yml` | Audit existing command coverage. Regenerate bindings in isolation and detect added, removed and changed files. Demonstrate a deliberate mismatch fails before relying on CI. |
| M3 | `apps/desktop/vite.config.ts`, Cargo and npm lockfiles, `vendor/glib` | Inspect actual packaged source maps and current advisories. Separate build-only and shipped exposure. Preserve diagnostics and verified backports. |
| M4 | `crates/rookery-tauri/src/lib.rs`, core image imports, SFTP and SQL backup | Simplify repeated completion and cancellation logic where semantics match. Test lock, repeated close, timeout, late completion and active work. |
| M5 | `crates/rookery-core/src/sql/{manager,mysql,pg}.rs` | Keep transaction state correct through temporary tables, savepoints, cancellation, disconnect, commit and rollback on both engines. |
| M6 | `crates/rookery-core/src/sftp/upload.rs`, `sftp.rs`, `sql/backup.rs` | Preserve staging ownership, competing writers, lost replies and uncertain outcomes. No blind overwrite or automatic retry. |
| M7 | Modules touched by M4–M6, frontend stores and Tauri glue | Extract only demonstrated duplication. Keep public contracts stable and protect existing behavior with focused tests. |
| M8 | `.github/scripts/release.cjs`, release and verifier tests, [update guide](docs/06-AUTO-UPDATE.md) | Simulate partial uploads, wrong hashes, invalid signatures and interrupted publication using mock assets. No real publishing. |

## 5. Later phases

**Phase 5 — UI and UX.** Audit the current app first. Review Dashboard → terminals and tmux → files and transfers → Docker → SQL → editor → settings. Consider information density, tab navigation, reconnect feedback, progress, error recovery, keyboard use, contrast and scaling. Compare before and after on each supported desktop. Preserve existing components and working shortcuts. Confirm the design scope before making visual changes.

**Phase 6 — Features.** Reassess tunnels, tmux workspaces, split panes, monitoring, automation and database tools after stabilization. Agree on scope and compatibility for each feature first.

## 6. Working and testing rules

- Read the applicable AGENTS.md instructions on the new PC, [working guide](docs/00-START-HERE.md), [architecture](docs/01-ARCHITECTURE.md) and [roadmap](docs/13-SECURITY-AND-STABILITY.md). Machine-local instructions and tools may differ.
- Keep existing changes separate. No cache deletion, invalidation, clean builds, Docker pruning or destructive resets without specific permission. Reuse incremental builds and batch focused tests. Respect the user's GUI placement and SSD rules.
- For new disposable PostgreSQL tests use private size-limited RAM storage including WAL and temp tablespaces, with swap disabled and verified. Never change persistent database durability or storage. Use a separate private Docker daemon for live import tests, never a working engine.
- For each change, reproduce the failure first where applicable, make the narrow fix, run focused regressions, review the final diff and record evidence and gaps. Keep an independent review for high-risk changes. Confirm permission before pushing future work or releasing.

Common checks from the repository root, chosen according to scope, are below. The Rust core tests can regenerate tracked TypeScript bindings. Inspect the working tree before and after.

```sh
npm run typecheck
npm --workspace apps/desktop run test
cargo test --locked -p rookery-core
cargo test --locked -p rookery-tauri --lib
cargo build --locked -p rookery-tauri
git diff --check
git status --short
```

For network recovery on a machine with loopback permissions, use `cargo test --locked -p rookery-core --lib terminal::recovery:: -- --ignored --test-threads=1`. Do not run every ignored test indiscriminately. Some need isolated services. The optional `[desktop-probe]` marker in a push commit message adds Windows and macOS timing probes. Read the actual `dashboard-result` traces. The [live verification section](docs/13-SECURITY-AND-STABILITY.md#phase-3-live-verification) describes the Docker fixtures and timing method.

## 7. Copy this into the next Codex chat

> Continue Rookery from ROOKERY-HANDOFF.md and docs/13-SECURITY-AND-STABILITY.md. Check the current branch, local changes, latest main and CI first. Summarize any new failures. Start Phase 4 M1–M3 only, using agents by module and an independent review. Preserve local caches and existing work. Keep standard SSH, automatic recovery, tmux, credential safety and Git stash deletion restrictions intact. Add focused regression tests, verify generated bindings and command coverage, inspect packaged source maps and dependency alerts, and update the roadmap. Report changes, checks and remaining risks. Do not commit, push, release or start M4 until I ask.
