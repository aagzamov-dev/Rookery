# 06 — Auto-update and platform releases

Status: **built in v0.6.0**. Only a pushed tag `vX.Y.Z` releases; pushes to `main` never do.
- App side: `tauri-plugin-updater` (signed), the banner, and Settings › About.
- CI: independent `release-windows.yml`, `release-macos.yml`, and `release-ubuntu.yml` build the same version tag through `release-platform.yml`. `release.yml` serializes publication as each platform finishes. `ci.yml` checks Windows, macOS and Ubuntu.

Until a release exists, updates are manual: run the newer `Rookery_x.y.z_x64-setup.exe` over the old one. Data in `%APPDATA%\Rookery` is kept.

Goal: one click, "Update 0.2.0 available → Update → restart". The update is verified with our signature, user data is untouched, and nothing personal is sent.

---

## 1. How it works

```
Developer                     Host (GitHub Releases)              User's Rookery
─────────                     ──────────────────────             ──────────────
bump version, tag  ──CI──▶    setup.exe + setup.exe.sig  ◀──(3)── download installer
build + sign                  latest.json               ◀──(1)── check: read latest.json
                                                                  (2) newer? show notes
                                                                  (4) verify signature (public key in app)
                                                                  (5) install quietly, restart
                                                                  (6) DB migrates, data kept
```

### 1.1 Keys (two different things)
| | Update signing key | OS code-signing certificate |
|---|---|---|
| Purpose | The app trusts that the update is from us | Windows / macOS trusts the publisher (no "Windows protected your PC") |
| Cost | Free (`tauri signer generate`) | Paid (Windows cert; Apple Developer $99/yr) |
| Needed for auto-update | **Yes** | No (but recommended) |
| Where | Private key + password: password manager + GitHub secret. Public key: in `tauri.conf.json` | Cert in CI secrets |

### 1.2 Platform manifests and existing clients

New builds check `https://github.com/aagzamov-dev/Rookery/releases/latest/download/latest-{{target}}-{{arch}}.json`. Tauri substitutes `windows`, `darwin` or `linux` and the machine architecture. Each file has its own real `version`, `notes`, `pub_date`, and `platforms` map. Windows uses the signed NSIS installer, macOS uses the signed universal `.app.tar.gz`, and Linux uses bundle-specific `linux-x86_64-appimage` / `linux-x86_64-deb` entries. The `.deb` is signed explicitly with the same key and its app version.

The first ready platform makes the shared GitHub release public. Before publication, the publisher copies previous platform manifests into that release for platforms still building. Their version and binary remain paired correctly; an old binary is never announced as a newer version. The website also offers each platform's newest completed installer and shows when the latest build is still pending.

Already-installed apps use the original `latest.json` endpoint. This endpoint retains the previous coherent manifest until **both Windows and macOS** finish. Those clients therefore keep their existing update behavior for the transition release; after upgrading, their next update is independent. Downloads are independent immediately. Linux does not delay the legacy manifest. The existing signing key and public key remain unchanged.

Builds upload installers and signatures first and a `ready-<platform>.json` completion marker last. A single publisher reconciles all ready releases, so concurrent builders and coalesced workflow events cannot overwrite another platform's updater entries. Replays skip unchanged manifests, and finishing an older tag never makes it the latest release. A late older-platform build refreshes fallback manifests on newer releases too.

The `workflow_run` publisher executes code from the default branch; merge these workflow/helper changes there **before** creating the next version tag. Marker data is parsed and checked, never executed.

### 1.3 In the app
1. **Check.** On start (once a day max), or when the user clicks Settings › About › "Check for updates". This downloads only the platform manifest (legacy clients download `latest.json`). The request carries no servers, vault data, IDs or telemetry. If offline, it fails silently.
2. **Compare.** If the semver is greater than the current version, show a banner: "Update 0.2.0 available · What's new · Update · Later · Skip this version".
3. **Download.** Show progress in the banner, then download into a temp folder.
4. **Verify.** Check the signature against the public key compiled into the app. On a mismatch, refuse and show "Update could not be verified". Never install unverified files.
5. **Install.**
   - Windows: close the app, run the NSIS installer in passive mode (progress bar only), relaunch.
   - macOS: replace the `.app` in place and restart.
   - Ubuntu: replace the AppImage and restart, or install the signed `.deb` through the system package installer (an administrator prompt may appear).
6. **After restart.** Run DB migrations (already automatic) and show a toast: "Updated to 0.2.0 — what's new".

### 1.4 Before installing
- Download first. Before installing, check again for active uploads, database jobs and queries. Show the open terminal and transfer count, including This computer, and settle drafts and transactions. Canceling keeps the downloaded update available for retry. The update never installs automatically on quit.
- Still required before release: coordinate native installation with outstanding vault writes and block new work during final shutdown.

---

## 2. TODO

### Setup (one time)
- [ ] Put the project in git + a GitHub repo (private is fine; Releases work on private repos for the owner, or use a separate public "releases" repo).
- [ ] Generate the update key pair (`tauri signer generate`). Store the private key + password in a password manager **and** as GitHub secrets (`TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).
- [ ] Add `tauri-plugin-updater` + `tauri-plugin-process` (relaunch), capability permissions, `plugins.updater.pubkey` and `endpoints` in `tauri.conf.json`, and `bundle.createUpdaterArtifacts: true`.

### CI release pipeline
- [x] Independent platform workflows: Windows NSIS, macOS universal, Ubuntu 22.04 x64 `.deb` + AppImage; signed artifacts, retryable completion markers and serialized per-platform manifests with a compatible legacy `latest.json`.
- [x] Release notes from docs/CHANGELOG.md through .github/release-notes.md.
- [ ] Optional: Windows code-signing cert + Apple notarization secrets (removes OS warnings).

### App UI
- [ ] Settings › About: current version, "Check for updates", toggle "Check automatically on start" (default **on**, can be off — local-first).
- [ ] Update banner (notes, Update / Later / Skip this version), download progress, verify error state.
- [ ] Open-work warning (terminals / transfers) before install; "install on quit" option.
- [ ] "Updated to x.y.z" toast with notes after restart.
- [ ] Store `ui.update.skipped` / `ui.update.lastCheck` in settings (no secrets).

### Channels (P2)
- [ ] `beta.json` endpoint; Settings toggle "Get beta versions".

### Pre-release checklist

Record the candidate commit, source and target versions, OS and architecture, installer format, test result and evidence for each item. Mark an unavailable check as pending. Use disposable machines, synthetic data and an isolated update source. Run the checks before creating a public tag. A tag starts the release workflows.

**Build and recovery**

- [ ] Confirm the version and changelog agree, and that CI passed on the candidate commit. Confirm the Windows and Linux last-window tests and the database backup tests actually ran.
- [ ] Run the [offline release checks](#offline-release-checks). Verify that interrupted uploads can be retried, only verified installers receive download links, and a pending platform keeps its previous version and matching binary.
- [ ] Prepare a disposable profile with a vault, PIN, saved connections, settings, editor drafts and snapshots. Record expected values without recording secrets. Save a private copy and prove it restores in a separate test profile before upgrading.

**Install and upgrade**

- [ ] Test clean installation and upgrade from the previous supported version on Windows (per-user NSIS), macOS (universal DMG and updater archive on both architectures) and Ubuntu (AppImage and Debian package). Record OS trust prompts, permissions, relaunch behavior and the reported version.
- [ ] Check update detection, release notes, Later, Skip and offline startup. Verify that an altered package or mismatched signature is rejected and the installed version still opens.
- [ ] Cancel installation with a pending transfer, active query and unsaved work. Verify the work survives and quitting does not install the update. Before approving installation, verify that pending vault writes finish and new work cannot enter during final shutdown. Keep release approval pending if these guarantees are missing.
- [ ] After restart, unlock with the master password and PIN. Compare the saved profile with the recorded values. Open a snapshot, reconnect to a disposable server and verify a restored database row and a NULL value.
- [ ] Rehearse recovery from a failed upgrade on a disposable machine. Reinstall the known-good build and restore its matching pre-upgrade profile copy. Preserve the failed profile for diagnosis. Never open a migrated profile with an older build unless compatibility is confirmed.

Review failures and pending items before any release decision. The [publication recovery procedure](#recovering-an-interrupted-release) covers interrupted GitHub writes separately.

---

## 4. How to release (after the one-time setup)

One-time setup:
1. GitHub → repo **Settings › Secrets and variables › Actions › New repository secret**:
   - `TAURI_SIGNING_PRIVATE_KEY` = the contents of `%USERPROFILE%\.tauri\rookery-updater.key`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` = the contents of `%USERPROFILE%\.tauri\rookery-updater.key.password`
2. Keep both files in your password manager too. Without them, installed apps can't be updated.

Each release:
1. Bump the version in `Cargo.toml` (workspace), `crates/rookery-tauri/tauri.conf.json`, `package.json` and `apps/desktop/package.json`.
2. Add a `## x.y.z` section to `docs/CHANGELOG.md`; it becomes the release notes and the app's "What's new" (together with any versions since the last published release, so a skipped one is not lost).
3. Commit, then tag and push the tag:
   ```
   git commit -am "Release x.y.z" && git tag vx.y.z && git push && git push --tags
   ```
   Only the tag starts a release; pushing `main` alone runs CI only. The tag must match the version in `tauri.conf.json`. Each platform uploads independently to the same release. Completed platforms are skipped on retries; do not move a published tag or delete its release.
4. As each platform finishes, the serialized publisher adds its manifests and makes its downloads available. Other platforms continue building. Existing `latest.json` clients wait for Windows + macOS only; upgraded clients use their platform manifest.

- Download Rookery from the [official releases](https://github.com/aagzamov-dev/Rookery/releases). Check the platform, version and filename. Compare the SHA-256 digest with the release asset digest when available.
- **Windows** uses a per-user installer. If SmartScreen warns you, pause installation until you can verify the unsigned file.
- **macOS** uses a disk image. Drag Rookery to Applications. If macOS reports damage, stop and review [Apple’s guidance](https://support.apple.com/en-us/102445). Keep system protections enabled and report persistent warnings to the maintainers.
- Rookery offers updates in the app. You choose when to install them.

## 3. Rules

- **Never lose the private key.** Without it, installed apps can't be updated; users must reinstall manually.
- **Never leak it.** Key + control of the download URL = ability to push fake updates.
- **Forward only.** To fix a bad release, ship a higher version. Downgrades are not offered; an older build may not open a newer DB.
- **Data stays.** Updates replace program files only. `%APPDATA%\Rookery` (DB, vault, cache) is never touched by the installer.
- **Privacy.** The update check is the only request the app makes on its own. Document it in Settings and allow turning it off.

### Retry a failed platform

Use **Actions → Release Windows / Release macOS / Release Ubuntu → Re-run failed jobs**, or **Run workflow** and select the original `vX.Y.Z` tag. Do not move/force-push a published tag and do not delete the shared release. Completed platforms are preserved; pending platforms can finish even after the release is public. For publication recovery, run **Actions → Publish release → Run workflow** on the default branch. This loads the latest reviewed publisher without rebuilding platforms or moving the version tag. A failed publisher can also be rerun, but its workflow definition comes from the original run. The same signing secrets are used on all platforms; no new secrets are required.

### Ubuntu scope and verification

Ubuntu 22.04 is the build baseline, x86-64 only. Install `.deb` with `sudo apt install ./<downloaded-file>.deb`; use an executable AppImage for portable installs. AppImage execution may require `libfuse2` (22.04) or `libfuse2t64` (24.04+). A graphical session and a Secret Service keyring (normally GNOME Keyring) are needed for desktop/PIN behavior. Master-password vault access does not depend on PIN setup. Ubuntu local renames use atomic `RENAME_NOREPLACE`; backup file clipboard copying is unavailable, with **Show in folder** retained.

To show the portable AppImage in the application menu, integrate it with your desktop's AppImage tool. If a pinned launcher still shows the old icon after updating, re-integrate the AppImage and pin the new menu entry.

PR CI adds Ubuntu core tests and desktop compilation; release builds also run typecheck, frontend tests and core tests before signing. Local mocked GitHub tests cover independent readiness, coherent legacy manifests, retries, first publication, delayed older tags and late fallback updates. Actual Ubuntu packages, keyring, Wayland/X11, notification/hotkey behavior, administrator-assisted `.deb` updates and GitHub publishing still need validation on their target systems.

Parallel platform preparation can create duplicate draft releases for the same tag. The publisher validates their commit IDs, chooses the already-public release (otherwise the earliest draft), and copies completed signed platforms into it with the readiness marker last. Identical partial copies are reused; conflicting payloads or commits stop publication. Duplicate drafts are retained while active jobs may still upload to them. Only the canonical release becomes public, and old tags never replace newer releases as latest.

## Publisher verification

The trusted publisher builds the locked helper in `.github/verify-update`. It checks signed updater packages against the public key from the default branch before updating manifests. It reads the actual release bytes and checks the version in the signed comment. For compatibility, signatures without a version are accepted only through 1.4.1. After 1.4.1 the builder also signs the universal first-install DMG. The publisher checks its detached signature and version separately from the macOS updater archive. The Tauri signature does not establish Apple notarization or confirm that Gatekeeper accepts the app.

A GitHub asset in the `starter` state is incomplete. Builders can retry incomplete markers. Invalid completed markers and mismatched signatures stop publication. A publisher run reads each distinct signed updater asset it reconciles, which increases download time for older releases.

When GitHub supplies a size or SHA-256 digest, the release scripts compare it with the bytes sent on upload and the binary or signature bytes read back. Older assets can lack digests. The publisher still verifies signed packages. Builders reuse matching uploads and check the asset IDs again before marking a platform ready. The publisher applies the same identity check when combining drafts.

For versions after 1.4.1 the publisher rejects multiple uploaded installer choices for a ready target, including files outside the build marker. The builder writes a ready marker when uploads finish. After verifying the canonical copies, the publisher writes a separate receipt whose name includes the version, installer filename and GitHub IDs of the installer and its signature. A late platform can join a public release only after this verification step enables its website link.

On page load, history restoration and every ordinary download or retry click, the download page checks fresh release metadata for an uploaded platform marker, a single installer per format, an uploaded signature and a matching receipt. If these are missing or ambiguous, it tries the previous stable build. If fetching metadata fails or takes longer than ten seconds, downloads fall back to GitHub Releases. Opening a link in another tab or copying its address also uses GitHub Releases. The publisher verifies the bytes. The receipt records workflow completion and relies on trusted release write access. It does not independently authenticate a manual download or prevent someone with release write access from replacing files.

### Recovering an interrupted release

1. If a platform upload stopped before its ready marker, retry that platform on the original tag. A retry can replace an incomplete build. Leave other platforms and the shared release in place.
2. If the platform is ready but publication stopped, rerun **Publish release** on the default branch. The publisher checks that the expected update manifests are visible and match their intended contents before writing installer receipts or making the draft public. A lost response may mean the write already succeeded. The next run reuses matching assets.
3. If the bytes, signature, version or commit conflict, stop and investigate the original build and release assets. Retrying cannot make inconsistent files trustworthy. Keep the tag fixed and preserve completed builds.

GitHub manifest replacement uses a delete followed by an upload. If replacement fails on a public release and the name is free, the publisher tries to restore the previous manifest and still reports the failure. An outage, a leftover starter asset or a terminated runner can leave the endpoint unavailable until a successful retry. Check the affected platform manifest and the legacy `latest.json` after recovery.

### Offline release checks

With the Node dependencies installed and the locked Cargo dependencies cached, run these commands from the repository root. The tests use a mock GitHub API, temporary files and disposable signing keys.

```sh
cargo build --offline --locked --release --manifest-path .github/verify-update/Cargo.toml
node --test .github/scripts/release.test.cjs .github/scripts/verify.test.cjs site/downloads.test.cjs .github/scripts/download-page.test.mjs
```

## Android beta releases

Android uses its own tags, APK signing certificate and release notes. The desktop workflows only accept `v*`. Keep Android prereleases out of the desktop latest feed.

1. Update the Android version in `crates/rookery-tauri/tauri.android.conf.json` and `apps/mobile/package.json`, refresh the lockfile and increment the Android version code. Use `X.Y.Z-beta`. Write `docs/android/X.Y.Z-beta.md`.
2. Follow the [Android setup](05-MOBILE-TABLET.md#building-the-phone-app) and install Android build tools 36.0.0. Use the original private signing files in `~/.android/rookery-release/` with alias `rookery`. Keep a separate secure backup of these files. Never commit them or sign releases with a debug key.
3. Run `npm run mobile:test`, `npm run android:release` and `npm run android:publish -- --check`. Test the signed APK on Android before publishing.
4. Tag the tested source commit as `android-vX.Y.Z-beta`, push only that tag and run `npm run android:publish` from the same checkout. This independent local command checks the APK metadata, signing certificate and checksum, then uploads the APK and checksum to a GitHub prerelease. The private key stays on the signing machine.
5. Check the new release from the previous signed app and confirm that desktop Latest is unchanged.
