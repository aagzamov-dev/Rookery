# Google Drive sync follow-up

## 1. Prevent missed conflicts on cloned profiles

Copying a whole Rookery profile also copies its device ID and edit counters. If both copies edit the same setting offline, the higher counter can win silently.

- [ ] Give each independent copy a distinct merge identity while preserving shared history.
- [ ] Add a regression test. Start from identical profiles, edit and sync the same field twice on one copy and once on the other while isolated, then exchange backups. Both versions should remain available for review.

Until fixed, initialize each device separately. See [merge history](../crates/rookery-core/src/backup/history.rs).

## 2. Verify Google Drive on two real devices

Automated tests used a simulated Drive service. Successful Google sign-in and live transfers still need testing.

- [ ] Follow the [OAuth setup guide](04-DATA-SYNC-SECURITY.md#desktop-setup). Use two fresh test profiles, the same Google account and the same sync password.
- [ ] Check manual and automatic sync in both directions. Test an offline conflict, restart, reconnect and a wrong password. Verify that failed sync leaves existing backups intact and that changed SSH keys still require approval.

## 3. Manage older encrypted copies

The first changed sync after a restart creates a new file to protect other installations’ uploads. Older copies consume Drive space and add work on later syncs.

- [ ] Measure file count, storage use and sync time after repeated restarts and edits.
- [ ] Design a retention policy that preserves recovery copies and unresolved edits. Test interrupted uploads and cloned profiles before enabling deletion.

See [Drive transfer and upload handling](../crates/rookery-core/src/backup/drive.rs).
