//! Bounded, local Git patch I/O for the offline review workflow.

use crate::{computer, new_id, Error, Result};
use serde::{Deserialize, Serialize};
use std::{io::Write, path::Path, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt};
use ts_rs::TS;

const PATCH_LIMIT: usize = computer::OUTPUT_LIMIT;
const HISTORY_LIMIT: usize = 16_000;
const BASE_TREE_HEADER: &str = "X-Rookery-Base-Tree";
const TIP_TREE_HEADER: &str = "X-Rookery-Tip-Tree";

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct PatchSource {
    pub root: String,
    pub branch: String,
    pub head: Option<super::GitHead>,
    pub branches: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct PatchBase {
    pub commit: String,
    pub tree: Option<String>,
}

#[derive(Debug, Clone, Serialize, TS, PartialEq, Eq)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct PatchRange {
    pub base: String,
    pub base_tree: String,
    pub tip: String,
    pub tip_tree: String,
    pub commit_count: u32,
    pub matched_by_tree: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PatchFormat {
    Plain,
    Series,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PatchMetadata {
    pub format: PatchFormat,
    pub base_commit: Option<String>,
    pub base_tree: Option<String>,
    pub tip_tree: Option<String>,
}

fn valid_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit())
}

fn patch_output_error() -> Error {
    Error::Other("The Git patch or comparison exceeds 4 MB. Choose a smaller commit range.".into())
}

fn unsupported_patch() -> Error {
    Error::Other("Patch review supports UTF-8 text files. Binary, symbolic link, and submodule changes are unsupported.".into())
}

async fn read_bounded(stream: impl AsyncRead + Unpin) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    stream
        .take(PATCH_LIMIT as u64 + 1)
        .read_to_end(&mut output)
        .await?;
    if output.len() > PATCH_LIMIT {
        return Err(patch_output_error());
    }
    Ok(output)
}

async fn git(folder: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let mut command = computer::command("git");
    command
        .current_dir(folder)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("LC_ALL", "C");
    #[cfg(test)]
    command.env("GIT_CONFIG_NOSYSTEM", "1").env(
        "GIT_CONFIG_GLOBAL",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
    );

    tokio::time::timeout(Duration::from_secs(45), async {
        let mut child = command
            .spawn()
            .map_err(|error| Error::Other(format!("Cannot start Git on this computer: {error}")))?;
        let stdout = child.stdout.take().expect("Git stdout is piped");
        let stderr = child.stderr.take().expect("Git stderr is piped");
        let (stdout, stderr) = tokio::try_join!(read_bounded(stdout), read_bounded(stderr))?;
        let status = child.wait().await?;
        if !status.success() {
            let message = String::from_utf8_lossy(&stderr);
            return Err(Error::Other(if message.trim().is_empty() {
                "Git couldn't prepare the patch.".into()
            } else {
                message.trim().into()
            }));
        }
        Ok(stdout)
    })
    .await
    .map_err(|_| Error::Other("The local Git comparison timed out.".into()))?
}

async fn git_text(folder: &Path, args: &[&str]) -> Result<String> {
    String::from_utf8(git(folder, args).await?)
        .map_err(|_| Error::Other("The Git comparison did not return UTF-8 text.".into()))
}

pub async fn source(folder: &str) -> Result<PatchSource> {
    let folder = computer::path(folder)?;
    let root = git_text(&folder, &["rev-parse", "--show-toplevel"]).await?;
    let root = computer::path(root.trim_end_matches(['\r', '\n']))?;
    let branch = git_text(&root, &["symbolic-ref", "--quiet", "HEAD"])
        .await
        .ok()
        .and_then(|reference| {
            reference
                .trim_end_matches(['\r', '\n'])
                .strip_prefix("refs/heads/")
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "(detached)".into());
    let branches: Vec<String> = git_text(
        &root,
        &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
    )
    .await?
    .lines()
    .map(str::to_owned)
    .collect();
    let head = if branch == "(detached)" || branches.contains(&branch) {
        let raw = git_text(
            &root,
            &[
                "show",
                "--no-patch",
                "--format=%H%x00%T%x00%ct%x00%s%x00",
                "HEAD",
                "--",
            ],
        )
        .await?;
        super::parse_status(&format!(
            "# rook.root {}\0# rook.head\0{raw}",
            computer::display(&root)
        ))?
        .head
    } else {
        None
    };
    Ok(PatchSource {
        root: computer::display(&root),
        branch,
        head,
        branches,
    })
}

struct HistoryEntry<'a> {
    commit: &'a str,
    tree: &'a str,
    merge: bool,
}

fn parse_history(output: &str) -> Result<Vec<HistoryEntry<'_>>> {
    output
        .lines()
        .map(|line| {
            let mut values = line.split_ascii_whitespace();
            match (values.next(), values.next()) {
                (Some(commit), Some(tree)) if valid_oid(commit) && valid_oid(tree) => {
                    Ok(HistoryEntry {
                        commit,
                        tree,
                        merge: values.nth(1).is_some(),
                    })
                }
                _ => Err(Error::Other(
                    "Git returned unexpected commit information.".into(),
                )),
            }
        })
        .collect()
}

fn resolve_range(history: &[HistoryEntry<'_>], base: &PatchBase) -> Result<PatchRange> {
    let tip = history
        .first()
        .ok_or_else(|| Error::Other("The source repository has no commits.".into()))?;
    let exact = history
        .iter()
        .position(|entry| entry.commit.eq_ignore_ascii_case(&base.commit));
    let matching_tree = || {
        base.tree.as_deref().and_then(|tree| {
            history
                .iter()
                .position(|entry| entry.tree.eq_ignore_ascii_case(tree))
        })
    };
    let index = exact.or_else(matching_tree).ok_or_else(|| {
        Error::Other("The selected local history has no matching server commit or tree. Choose another source branch.".into())
    })?;
    let start = &history[index];
    if base
        .tree
        .as_ref()
        .is_some_and(|tree| !start.tree.eq_ignore_ascii_case(tree))
    {
        return Err(Error::Other(
            "The server commit and tree do not agree. Reload the server's Git status.".into(),
        ));
    }
    if start.tree == tip.tree {
        return Err(Error::Other("No changes to apply.".into()));
    }
    if history[..index].iter().any(|entry| entry.merge) {
        return Err(Error::Other("The selected range includes a merge commit. Choose a source with a linear commit range.".into()));
    }
    if history[..=index]
        .windows(2)
        .any(|pair| pair[0].tree == pair[1].tree)
    {
        return Err(Error::Other("The selected range includes an empty commit. Choose a range of commits with file changes.".into()));
    }
    Ok(PatchRange {
        base: start.commit.into(),
        base_tree: start.tree.into(),
        tip: tip.commit.into(),
        tip_tree: tip.tree.into(),
        commit_count: index as u32,
        matched_by_tree: exact.is_none(),
    })
}

async fn range(folder: &Path, source_tip: &str, base: &PatchBase) -> Result<PatchRange> {
    if !valid_oid(&base.commit) || base.tree.as_deref().is_some_and(|tree| !valid_oid(tree)) {
        return Err(Error::Other(
            "Enter a full server commit SHA and refresh its tree if needed.".into(),
        ));
    }
    if source_tip.trim().is_empty()
        || source_tip.len() > 1024
        || source_tip.chars().any(char::is_control)
    {
        return Err(Error::Other(
            "Choose a local source branch or commit.".into(),
        ));
    }
    let tip = git_text(
        folder,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{source_tip}^{{commit}}"),
        ],
    )
    .await?;
    let tip = tip.trim();
    if !valid_oid(tip) {
        return Err(Error::Other("Git didn't return a source commit.".into()));
    }
    let limit = format!("--max-count={HISTORY_LIMIT}");
    let history = git_text(
        folder,
        &[
            "log",
            "--first-parent",
            "--format=%H %T %P",
            &limit,
            tip,
            "--",
        ],
    )
    .await?;
    resolve_range(&parse_history(&history)?, base)
}

pub(crate) async fn generate(
    folder: &str,
    source_tip: &str,
    base: &PatchBase,
) -> Result<(PatchRange, Vec<u8>)> {
    let folder = computer::path(folder)?;
    let range = range(&folder, source_tip, base).await?;
    let encoded = git(
        &folder,
        &[
            "format-patch",
            "--stdout",
            "--no-cover-letter",
            "--no-attach",
            "--no-thread",
            "--no-signature",
            "--no-add-header",
            "--no-ext-diff",
            "--no-textconv",
            "--full-index",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--binary",
            "--no-zero-commit",
            "--find-renames=50%",
            &format!("--base={}", range.base),
            &format!("--add-header={BASE_TREE_HEADER}: {}", range.base_tree),
            &format!("--add-header={TIP_TREE_HEADER}: {}", range.tip_tree),
            &format!("{}..{}", range.base, range.tip),
            "--",
        ],
    )
    .await?;
    let metadata = inspect_patch(&encoded)?;
    if metadata.base_commit.as_deref() != Some(range.base.as_str())
        || metadata.base_tree.as_deref() != Some(range.base_tree.as_str())
        || metadata.tip_tree.as_deref() != Some(range.tip_tree.as_str())
    {
        return Err(Error::Other(
            "Git didn't preserve the patch comparison metadata.".into(),
        ));
    }
    Ok((range, encoded))
}

pub async fn preview(folder: &str, source_tip: &str, base: &PatchBase) -> Result<PatchRange> {
    generate(folder, source_tip, base)
        .await
        .map(|(range, _)| range)
}

fn save_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let folder = path
        .parent()
        .filter(|_| path.file_name().is_some())
        .ok_or_else(|| Error::Other("Choose a destination file for the patch.".into()))?;
    match std::fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() => {
            return Err(Error::Other("Choose a regular destination file.".into()))
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    let temporary = folder.join(format!(".rookery-{}.part", new_id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = written.and_then(|()| std::fs::rename(&temporary, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    Ok(result?)
}

pub async fn export(
    folder: &str,
    source_tip: &str,
    base: &PatchBase,
    output: &str,
) -> Result<PatchRange> {
    let path = computer::path(output)?;
    let (range, bytes) = generate(folder, source_tip, base).await?;
    tokio::task::spawn_blocking(move || save_atomic(&path, &bytes))
        .await
        .map_err(|error| {
            Error::Other(format!("Couldn't finish saving the Git patch: {error}"))
        })??;
    Ok(range)
}

fn mbox_boundary(line: &str) -> bool {
    line.strip_prefix("From ")
        .and_then(|value| value.strip_suffix(" Mon Sep 17 00:00:00 2001"))
        .is_some_and(valid_oid)
}

fn record_oid(slot: &mut Option<String>, value: &str) -> Result<()> {
    let value = value.trim();
    if !valid_oid(value)
        || slot
            .as_ref()
            .is_some_and(|existing| !existing.eq_ignore_ascii_case(value))
    {
        return Err(Error::Other(
            "The Git patch has invalid or conflicting base or tip metadata.".into(),
        ));
    }
    *slot = Some(value.to_ascii_lowercase());
    Ok(())
}

fn forbidden_diff_header(line: &str) -> bool {
    if line == "GIT binary patch"
        || line.starts_with("Binary files ")
        || line.starts_with("diff --cc ")
        || line.starts_with("diff --combined ")
    {
        return true;
    }
    let mode = [
        "new file mode ",
        "deleted file mode ",
        "old mode ",
        "new mode ",
    ]
    .iter()
    .find_map(|prefix| line.strip_prefix(prefix))
    .or_else(|| {
        line.strip_prefix("index ")
            .and_then(|index| index.split_ascii_whitespace().nth(1))
    });
    matches!(mode, Some("120000" | "160000"))
}

pub(crate) fn inspect_patch(bytes: &[u8]) -> Result<PatchMetadata> {
    if bytes.len() > PATCH_LIMIT {
        return Err(patch_output_error());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| unsupported_patch())?;
    if text.contains('\0') {
        return Err(unsupported_patch());
    }
    let first = text
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or_default();
    let format = if mbox_boundary(first) {
        PatchFormat::Series
    } else if first.starts_with("diff --git ") || first.starts_with("--- ") {
        PatchFormat::Plain
    } else {
        return Err(Error::Other(
            "Choose a plain Git diff or a patch created with git format-patch.".into(),
        ));
    };
    let mut metadata = PatchMetadata {
        format,
        base_commit: None,
        base_tree: None,
        tip_tree: None,
    };
    let mut in_headers = false;
    let mut in_diff = format == PatchFormat::Plain;
    let mut saw_diff = false;
    for line in text.lines() {
        if format == PatchFormat::Series && mbox_boundary(line) {
            in_headers = true;
            in_diff = false;
        } else if in_headers {
            if line.is_empty() {
                in_headers = false;
            } else if let Some((name, value)) = line.split_once(':') {
                if name.eq_ignore_ascii_case(BASE_TREE_HEADER) {
                    record_oid(&mut metadata.base_tree, value)?;
                } else if name.eq_ignore_ascii_case(TIP_TREE_HEADER) {
                    record_oid(&mut metadata.tip_tree, value)?;
                }
            }
        }
        if line.starts_with("diff --git ")
            || line.starts_with("--- ") && format == PatchFormat::Plain
        {
            in_diff = true;
            saw_diff = true;
        }
        if in_diff {
            if forbidden_diff_header(line) {
                return Err(unsupported_patch());
            }
            if format == PatchFormat::Series {
                if let Some(base) = line.strip_prefix("base-commit: ") {
                    record_oid(&mut metadata.base_commit, base)?;
                } else if line.starts_with("prerequisite-patch-id: ") {
                    return Err(Error::Other("The patch has prerequisite patches. Export the full commit range from the server's base.".into()));
                }
            }
        }
    }
    if !saw_diff {
        return Err(Error::Other(
            "The Git patch contains no reviewable file changes.".into(),
        ));
    }
    if metadata.base_tree.is_some() && metadata.base_commit.is_none() {
        return Err(Error::Other(
            "The patch declares a base tree without a base commit.".into(),
        ));
    }
    Ok(metadata)
}

pub(crate) async fn read_upload(path: &str) -> Result<(PatchMetadata, Vec<u8>)> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let (bytes, _) = computer::read(&path, PATCH_LIMIT as u64)?;
        Ok((inspect_patch(&bytes)?, bytes))
    })
    .await
    .map_err(|error| Error::Other(format!("Couldn't read the Git patch: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn repo() -> tempfile::TempDir {
        let repo = tempfile::tempdir().unwrap();
        git(repo.path(), &["init", "-b", "main"]).await.unwrap();
        git(repo.path(), &["config", "user.name", "Developer"])
            .await
            .unwrap();
        git(
            repo.path(),
            &["config", "user.email", "developer@example.com"],
        )
        .await
        .unwrap();
        repo
    }

    async fn revision(folder: &Path, rev: &str) -> String {
        git_text(folder, &["rev-parse", rev])
            .await
            .unwrap()
            .trim()
            .to_owned()
    }

    async fn commit_file(folder: &Path, name: &str, contents: &[u8], message: &str) {
        std::fs::write(folder.join(name), contents).unwrap();
        git(folder, &["add", "--", name]).await.unwrap();
        git(folder, &["commit", "-m", message]).await.unwrap();
    }

    #[tokio::test]
    async fn source_reads_only_committed_metadata() {
        let repository = repo().await;
        let folder = repository.path();
        let path = folder.to_str().unwrap();
        let empty = source(path).await.unwrap();
        assert_eq!(empty.branch, "main");
        assert!(empty.head.is_none());
        commit_file(folder, "Dockerfile", b"FROM scratch\n", "Add Dockerfile").await;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let hook = folder.join(".git/monitor");
            std::fs::write(&hook, "#!/bin/sh\nprintf ran > .git/monitor-ran\n").unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
            git(
                folder,
                &["config", "core.fsmonitor", hook.to_str().unwrap()],
            )
            .await
            .unwrap();
        }
        std::fs::write(folder.join("Dockerfile"), "local draft\n").unwrap();
        let committed = source(path).await.unwrap();
        assert_eq!(committed.branches, vec!["main"]);
        let head = committed.head.unwrap();
        assert_eq!(head.subject, "Add Dockerfile");
        assert_eq!(head.oid, revision(folder, "HEAD").await);
        assert!(!folder.join(".git/monitor-ran").exists());
    }

    #[tokio::test]
    async fn export_is_a_git_am_series_and_allows_the_next_tree_matched_update() {
        let local = repo().await;
        let server = repo().await;
        for folder in [local.path(), server.path()] {
            commit_file(folder, "compose.yaml", b"version: '1'\n", "initial").await;
        }
        let server_base = revision(server.path(), "HEAD").await;
        let server_tree = revision(server.path(), "HEAD^{tree}").await;
        let local_base = revision(local.path(), "HEAD").await;
        commit_file(
            local.path(),
            "compose.yaml",
            b"version: '2'\n",
            "Update Compose",
        )
        .await;
        commit_file(
            local.path(),
            "Dockerfile",
            b"FROM scratch\n",
            "Add Dockerfile",
        )
        .await;
        let source_tip = revision(local.path(), "HEAD").await;
        // Deliberately exclude uncommitted local changes from preview and export.
        std::fs::write(local.path().join("Dockerfile"), b"uncommitted\n").unwrap();
        let artifact_dir = tempfile::tempdir().unwrap();
        let artifact = artifact_dir.path().join("nightly.patch");
        let base = PatchBase {
            commit: server_base,
            tree: Some(server_tree),
        };
        let local_path = local.path().to_str().unwrap();
        let prepared = preview(local_path, "main", &base).await.unwrap();
        let exported = export(local_path, &prepared.tip, &base, artifact.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(exported, prepared);
        assert_eq!(exported.base, local_base);
        assert_eq!(exported.tip, source_tip);
        assert_eq!(exported.commit_count, 2);
        let (meta, bytes) = read_upload(artifact.to_str().unwrap()).await.unwrap();
        assert_eq!(meta.format, PatchFormat::Series);
        assert_eq!(meta.base_tree.as_deref(), Some(exported.base_tree.as_str()));
        assert!(!std::str::from_utf8(&bytes).unwrap().contains("uncommitted"));

        git(server.path(), &["config", "user.name", "Server Operator"])
            .await
            .unwrap();
        git(
            server.path(),
            &["am", "--no-3way", "--", artifact.to_str().unwrap()],
        )
        .await
        .unwrap();
        let applied = revision(server.path(), "HEAD").await;
        assert_ne!(applied, source_tip);
        assert_eq!(
            revision(server.path(), "HEAD^{tree}").await,
            exported.tip_tree
        );
        assert_eq!(
            git_text(server.path(), &["log", "-2", "--format=%an|%s"])
                .await
                .unwrap(),
            "Developer|Add Dockerfile\nDeveloper|Update Compose\n"
        );

        commit_file(
            local.path(),
            "compose.yaml",
            b"version: '3'\n",
            "Next update",
        )
        .await;
        let next = preview(
            local_path,
            "main",
            &PatchBase {
                commit: applied,
                tree: Some(exported.tip_tree),
            },
        )
        .await
        .unwrap();
        assert!(next.matched_by_tree);
        assert_eq!(next.base, source_tip);
        assert_eq!(next.commit_count, 1);
    }

    #[tokio::test]
    async fn export_rejects_binary_merge_unmatched_and_empty_ranges() {
        let local = repo().await;
        let local_path = local.path().to_str().unwrap();
        commit_file(local.path(), "compose.yaml", b"initial\n", "initial").await;
        let base = PatchBase {
            commit: revision(local.path(), "HEAD").await,
            tree: None,
        };
        assert!(preview(local_path, "main", &base)
            .await
            .unwrap_err()
            .to_string()
            .contains("No changes"));
        let unknown = PatchBase {
            commit: "1".repeat(40),
            tree: Some("2".repeat(40)),
        };
        assert!(preview(local_path, "main", &unknown)
            .await
            .unwrap_err()
            .to_string()
            .contains("no matching"));

        git(local.path(), &["switch", "-c", "feature"])
            .await
            .unwrap();
        commit_file(local.path(), "Dockerfile", b"FROM scratch\n", "container").await;
        git(local.path(), &["switch", "main"]).await.unwrap();
        git(
            local.path(),
            &["merge", "--no-ff", "-m", "merge feature", "feature"],
        )
        .await
        .unwrap();
        assert!(preview(local_path, "main", &base)
            .await
            .unwrap_err()
            .to_string()
            .contains("merge commit"));

        git(local.path(), &["switch", "feature"]).await.unwrap();
        commit_file(local.path(), "binary", b"a\0b", "binary").await;
        assert!(preview(local_path, "feature", &base)
            .await
            .unwrap_err()
            .to_string()
            .contains("Binary"));
    }

    #[test]
    fn inspect_supports_plain_diff_and_rejects_unsupported_modes_and_conflicting_metadata() {
        let raw = b"diff --git a/Dockerfile b/Dockerfile\n--- a/Dockerfile\n+++ b/Dockerfile\n@@ -1 +1 @@\n-FROM old\n+FROM new\n";
        let inspected = inspect_patch(raw).unwrap();
        assert_eq!(inspected.format, PatchFormat::Plain);
        assert!(inspected.base_commit.is_none());
        for mode in ["120000", "160000"] {
            let patch = format!("diff --git a/file b/file\nnew file mode {mode}\n");
            assert!(inspect_patch(patch.as_bytes()).is_err());
        }
        let conflicting = format!(
            "From {} Mon Sep 17 00:00:00 2001\nX-Rookery-Base-Tree: {}\nX-Rookery-Base-Tree: {}\n\n{}",
            "0".repeat(40), "a".repeat(40), "b".repeat(40), std::str::from_utf8(raw).unwrap()
        );
        assert!(inspect_patch(conflicting.as_bytes())
            .unwrap_err()
            .to_string()
            .contains("conflicting"));
    }
}
