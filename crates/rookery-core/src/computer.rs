use crate::model::{FileEntry, FileKind};
use crate::{Error, Result};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, UNIX_EPOCH};
use tokio::io::AsyncReadExt;

pub const ID: &str = "__computer__";
pub const OUTPUT_LIMIT: usize = 4 * 1024 * 1024;

// Windows can reuse the creation time when a file is replaced at the same path.
#[cfg(windows)]
fn windows_file_id(file: &std::fs::File) -> std::io::Result<(u64, u64)> {
    let info = winapi_util::file::information(file)?;
    Ok((info.volume_serial_number(), info.file_index()))
}

#[cfg(windows)]
fn windows_path_id(path: &Path) -> std::io::Result<(u64, u64)> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(std::io::Error::other("Expected a regular file"));
    }
    windows_file_id(&file)
}

#[cfg(windows)]
async fn windows_path_id_async(path: &Path) -> std::io::Result<(u64, u64)> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || windows_path_id(&path))
        .await.map_err(std::io::Error::other)?
}

#[derive(PartialEq)]
pub(crate) struct LocalVersion {
    pub(crate) bytes: u64,
    modified: std::time::SystemTime,
    created: Option<std::time::SystemTime>,
    #[cfg(any(unix, windows))]
    identity: (u64, u64),
}

impl LocalVersion {
    pub(crate) async fn at_path(_path: &Path, meta: &std::fs::Metadata) -> Result<Self> {
        Self::from_metadata(
            meta,
            #[cfg(windows)]
            windows_path_id_async(_path).await?,
        )
    }

    pub(crate) fn from_file(file: &std::fs::File) -> Result<Self> {
        Self::from_metadata(
            &file.metadata()?,
            #[cfg(windows)]
            windows_file_id(file)?,
        )
    }

    fn from_metadata(meta: &std::fs::Metadata, #[cfg(windows)] identity: (u64, u64)) -> Result<Self> {
        if !meta.is_file() { return Err(Error::Other("Expected a regular file".into())); }
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            bytes: meta.len(),
            modified: meta.modified()?,
            created: meta.created().ok(),
            #[cfg(unix)]
            identity: (meta.dev(), meta.ino()),
            #[cfg(windows)]
            identity,
        })
    }

    pub(crate) fn at_path_sync(path: &Path) -> Result<Self> {
        Self::from_metadata(
            &std::fs::symlink_metadata(path)?,
            #[cfg(windows)]
            windows_path_id(path)?,
        )
    }

    #[cfg(unix)]
    pub(crate) fn matches_metadata(&self, meta: &std::fs::Metadata) -> bool {
        use std::os::unix::fs::MetadataExt;
        self.identity == (meta.dev(), meta.ino())
    }

    #[cfg(windows)]
    pub(crate) fn matches_handle(&self, file: &std::fs::File) -> Result<bool> {
        Ok(self.identity == windows_file_id(file)?)
    }

    pub(crate) fn same_file(&self, other: &Self) -> bool {
        #[cfg(any(unix, windows))]
        { self.identity == other.identity && self.created == other.created }
        #[cfg(not(any(unix, windows)))]
        { self.created.is_some() && self.created == other.created }
    }
}

pub fn display(path: &Path) -> String {
    let value = path.to_string_lossy();
    let value = value
        .strip_prefix(r"\\?\UNC\")
        .map(|p| format!("//{p}"))
        .unwrap_or_else(|| value.strip_prefix(r"\\?\").unwrap_or(&value).to_string());
    if cfg!(windows) {
        value.replace('\\', "/")
    } else {
        value
    }
}

pub fn path(value: &str) -> Result<PathBuf> {
    if value.is_empty() || value.contains('\0') || value.len() > 32768 {
        return Err(Error::Other("Enter an absolute local path.".into()));
    }
    let home =
        || dirs::home_dir().ok_or_else(|| Error::Other("Home folder is unavailable.".into()));
    let p = if value == "~" {
        home()?
    } else if let Some(rest) = value.strip_prefix("~/") {
        home()?.join(rest)
    } else {
        PathBuf::from(value)
    };
    if !p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(Error::Other("Use an absolute path without ..".into()));
    }
    Ok(p)
}

pub fn home() -> Result<String> {
    dirs::home_dir()
        .map(|p| display(&p))
        .ok_or_else(|| Error::Other("Home folder is unavailable.".into()))
}
pub fn mtime(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        .map(|v| v.as_secs() as i64)
        .unwrap_or(0)
}

pub fn list(value: &str) -> Result<Vec<FileEntry>> {
    let folder = path(value)?;
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(folder)? {
        if entries.len() >= 20_000 {
            return Err(Error::Other(
                "This folder has more than 20,000 entries. Open a smaller folder.".into(),
            ));
        }
        let entry = entry?;
        let meta = std::fs::symlink_metadata(entry.path())?;
        let kind = if meta.is_symlink() {
            FileKind::Link
        } else if meta.is_dir() {
            FileKind::Dir
        } else {
            FileKind::File
        };
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            Some(meta.permissions().mode())
        };
        #[cfg(not(unix))]
        let mode = None;
        entries.push(FileEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: display(&entry.path()),
            kind,
            size: meta.len(),
            mtime: mtime(&meta),
            mode,
        });
    }
    entries.sort_by_cached_key(|entry| (entry.kind != FileKind::Dir, entry.name.to_lowercase()));
    Ok(entries)
}
pub fn mkdir(value: &str) -> Result<()> {
    Ok(std::fs::create_dir(path(value)?)?)
}
/// Copy a regular file; refuses an existing destination.
pub fn duplicate(from: &str, to: &str) -> Result<()> {
    let (from, to) = (path(from)?, path(to)?);
    let meta = std::fs::symlink_metadata(&from)?;
    if !meta.is_file() {
        return Err(Error::Other("Only regular files can be duplicated.".into()));
    }
    let mut src = std::fs::File::open(&from)?;
    let mut dst = match std::fs::OpenOptions::new().write(true).create_new(true).open(&to) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err(Error::Other("A file or folder with this name already exists; nothing was replaced.".into()))
        }
        Err(e) => return Err(e.into()),
    };
    if let Err(e) = std::io::copy(&mut src, &mut dst).and_then(|_| dst.set_permissions(meta.permissions())) {
        drop(dst);
        let _ = std::fs::remove_file(&to);
        return Err(e.into());
    }
    Ok(())
}
/// Set permission bits of one local file or folder (Unix only; never recursive).
pub fn chmod(value: &str, mode: u32) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if mode > 0o7777 {
            return Err(Error::Other("Invalid permissions.".into()));
        }
        Ok(std::fs::set_permissions(path(value)?, std::fs::Permissions::from_mode(mode))?)
    }
    #[cfg(not(unix))]
    {
        let _ = (value, mode);
        Err(Error::Other("Permissions can be changed on Linux and macOS only.".into()))
    }
}
/// Create an empty file; refuses an existing one.
pub fn create_file(value: &str) -> Result<()> {
    let p = path(value)?;
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(Error::Other(
            "A file or folder with this name already exists; nothing was replaced.".into(),
        )),
        Err(e) => Err(e.into()),
    }
}
pub fn rename(from: &str, to: &str) -> Result<()> {
    let to = path(to)?;
    if std::fs::symlink_metadata(&to).is_ok() {
        return Err(Error::Other(
            "The destination already exists; nothing was replaced.".into(),
        ));
    }
    rename_exclusive(&path(from)?, &to)
}
pub(crate) fn rename_exclusive(from: &Path, to: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let from = std::ffi::CString::new(from.as_os_str().as_bytes())
            .map_err(|_| Error::Other("Invalid path.".into()))?;
        let to = std::ffi::CString::new(to.as_os_str().as_bytes())
            .map_err(|_| Error::Other("Invalid path.".into()))?;
        // RENAME_EXCL atomically refuses an existing destination.
        let result = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
        if result != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn MoveFileW(from: *const u16, to: *const u16) -> i32;
        }
        let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
        let result = unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) };
        if result == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let from = std::ffi::CString::new(from.as_os_str().as_bytes())
            .map_err(|_| Error::Other("Invalid path.".into()))?;
        let to = std::ffi::CString::new(to.as_os_str().as_bytes())
            .map_err(|_| Error::Other("Invalid path.".into()))?;
        // The kernel checks and renames atomically, including dangling destination symlinks.
        let result = unsafe { libc::renameat2(libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), libc::RENAME_NOREPLACE) };
        if result != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        Err(Error::Other(
            "Local rename is supported on macOS, Windows and Linux.".into(),
        ))
    }
}
pub fn delete(value: &str, recursive: bool, confirmed: bool) -> Result<()> {
    if !confirmed {
        return Err(Error::Other(
            "Confirm deletion on this computer first.".into(),
        ));
    }
    let p = path(value)?;
    let parent = p
        .parent()
        .ok_or_else(|| Error::Other("The root folder cannot be deleted here.".into()))?;
    let canonical_parent = std::fs::canonicalize(parent)?;
    let resolved = canonical_parent.join(
        p.file_name()
            .ok_or_else(|| Error::Other("Choose a file or folder.".into()))?,
    );
    let meta = std::fs::symlink_metadata(&p)?;
    let target = if meta.is_dir() && !meta.is_symlink() {
        std::fs::canonicalize(&p)?
    } else {
        resolved
    };
    let is_home = !meta.is_symlink()
        && dirs::home_dir()
            .and_then(|home| std::fs::canonicalize(home).ok())
            .is_some_and(|home| {
                if cfg!(windows) {
                    let home = display(&home).to_lowercase();
                    let target = display(&target).to_lowercase();
                    home == target
                        || home.starts_with(&format!("{}/", target.trim_end_matches('/')))
                } else {
                    home.starts_with(&target)
                }
            });
    if p.parent().is_none() || is_home {
        return Err(Error::Other(
            "The root and home folders cannot be deleted here.".into(),
        ));
    }
    if meta.is_dir() && !meta.is_symlink() {
        if recursive {
            std::fs::remove_dir_all(p)?;
        } else {
            std::fs::remove_dir(p)?;
        }
    } else {
        std::fs::remove_file(p)?;
    }
    Ok(())
}
pub fn read(value: &str, limit: u64) -> Result<(Vec<u8>, std::fs::Metadata)> {
    let p = path(value)?;
    if !std::fs::metadata(&p)?.is_file() {
        return Err(Error::Other("Select a regular file.".into()));
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let f = options.open(p)?;
    let meta = f.metadata()?;
    if !meta.is_file() {
        return Err(Error::Other("Select a regular file.".into()));
    }
    if meta.len() > limit {
        return Err(Error::Other(
            "This file is too large to open in the editor.".into(),
        ));
    }
    let mut bytes = Vec::new();
    f.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(Error::Other(
            "This file grew beyond the editor limit.".into(),
        ));
    }
    Ok((bytes, meta))
}

pub fn docker_endpoint() -> String {
    if cfg!(windows) {
        return "npipe:////./pipe/docker_engine".into();
    }
    if let Some(home) = dirs::home_dir() {
        let socket = home.join(".docker/run/docker.sock");
        if socket.exists() {
            return format!("unix://{}", display(&socket));
        }
    }
    "unix:///var/run/docker.sock".into()
}
pub const DOCKER_ENV: &[&str] = &[
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
];

pub(crate) fn pin_docker_command(command: &mut tokio::process::Command, endpoint: &str) {
    for key in DOCKER_ENV {
        command.env_remove(key);
    }
    command.args(["--host", endpoint]);
}

pub fn executable(program: &str) -> PathBuf {
    let name = if cfg!(windows) {
        format!("{program}.exe")
    } else {
        program.to_string()
    };
    if let Some(path) = std::env::var_os("PATH") {
        if let Some(found) = std::env::split_paths(&path)
            .map(|p| p.join(&name))
            .find(|p| p.is_file())
        {
            return found;
        }
    }
    #[cfg(target_os = "macos")]
    if program == "docker" {
        let path = PathBuf::from("/Applications/Docker.app/Contents/Resources/bin/docker");
        if path.is_file() {
            return path;
        }
    }
    #[cfg(windows)]
    if let Some(base) =
        std::env::var_os("ProgramFiles").filter(|_| program == "git" || program == "docker")
    {
        let path = PathBuf::from(base).join(if program == "git" {
            r"Git\cmd\git.exe"
        } else {
            r"Docker\Docker\resources\bin\docker.exe"
        });
        if path.is_file() {
            return path;
        }
    }
    PathBuf::from(program)
}

pub fn command(program: &str) -> tokio::process::Command {
    let mut c = process_command(program);
    if program == "docker" {
        pin_docker_command(&mut c, &docker_endpoint());
    }
    c
}

fn process_command(program: &str) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(executable(program));
    c.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    c.creation_flags(0x08000000);
    c
}
pub async fn run(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    seconds: u64,
) -> Result<String> {
    run_output(program, args, cwd, seconds, false).await
}
pub async fn run_output(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    seconds: u64,
    combine: bool,
) -> Result<String> {
    run_command_output(program, command(program).args(args), cwd, seconds, combine).await
}

pub(crate) async fn run_docker_at(
    endpoint: &str,
    args: &[&str],
    seconds: u64,
    combine: bool,
    stdin: Option<std::fs::File>,
) -> Result<String> {
    let mut command = process_command("docker");
    pin_docker_command(&mut command, endpoint);
    if let Some(file) = stdin {
        command.stdin(Stdio::from(file));
    }
    run_command_output("docker", command.args(args), None, seconds, combine).await
}

async fn run_command_output(
    program: &str,
    command: &mut tokio::process::Command,
    cwd: Option<&Path>,
    seconds: u64,
    combine: bool,
) -> Result<String> {
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_ASKPASS", "echo")
        .env("SSH_ASKPASS", "echo")
        .env("SSH_ASKPASS_REQUIRE", "force")
        .env("GIT_EDITOR", "true")
        .env("LC_ALL", "C");
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    #[cfg(test)]
    command.env("GIT_CONFIG_NOSYSTEM", "1").env(
        "GIT_CONFIG_GLOBAL",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
    );
    let mut child = command.spawn().map_err(|e| Error::Other(format!("Cannot start {program} on this computer: {e}. Install it and restart Rookery, then Reload.")))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let work = async {
        let read = |stream: Box<dyn tokio::io::AsyncRead + Unpin + Send>| async move {
            let mut out = Vec::new();
            stream
                .take(OUTPUT_LIMIT as u64 + 1)
                .read_to_end(&mut out)
                .await?;
            if out.len() > OUTPUT_LIMIT {
                return Err(Error::Other(
                    "Command output exceeds 4 MB. Narrow the selection.".into(),
                ));
            }
            Ok::<_, Error>(out)
        };
        let (out, err) = tokio::try_join!(read(Box::new(stdout)), read(Box::new(stderr)))?;
        let status = child.wait().await?;
        if !status.success() {
            return Err(Error::Other(
                format!(
                    "{}{}",
                    String::from_utf8_lossy(&err),
                    String::from_utf8_lossy(&out)
                )
                .trim()
                .to_string(),
            ));
        }
        let mut out = out;
        if combine {
            out.extend_from_slice(&err);
        }
        String::from_utf8(out).map_err(|_| Error::Other("Command output is not UTF-8 text.".into()))
    };
    tokio::time::timeout(Duration::from_secs(seconds), work)
        .await
        .map_err(|_| {
            Error::Other(format!(
                "{program} timed out. Reload before retrying; the operation may have completed."
            ))
        })?
}
pub fn args(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| v.to_string()).collect()
}

pub struct Metrics {
    system: sysinfo::System,
    disks: sysinfo::Disks,
    networks: sysinfo::Networks,
    previous: Option<std::time::Instant>,
}
impl Metrics {
    pub fn new() -> Self {
        Self {
            system: sysinfo::System::new(),
            disks: sysinfo::Disks::new(),
            networks: sysinfo::Networks::new(),
            previous: None,
        }
    }
    pub fn sample(&mut self) -> crate::model::MetricsSample {
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        self.networks.refresh(true);
        self.disks.refresh(true);
        let now = std::time::Instant::now();
        let elapsed = self.previous.map(|p| now.duration_since(p).as_secs_f64());
        let home = dirs::home_dir().unwrap_or_default();
        let disk = self
            .disks
            .iter()
            .filter(|d| home.starts_with(d.mount_point()))
            .max_by_key(|d| d.mount_point().as_os_str().len());
        let total = disk.map(|d| d.total_space()).unwrap_or(0);
        let used = disk
            .map(|d| d.total_space().saturating_sub(d.available_space()))
            .unwrap_or(0);
        let rx: u64 = self
            .networks
            .iter()
            .filter(|(n, _)| !n.to_ascii_lowercase().starts_with("lo"))
            .map(|(_, n)| n.received())
            .sum();
        let tx: u64 = self
            .networks
            .iter()
            .filter(|(n, _)| !n.to_ascii_lowercase().starts_with("lo"))
            .map(|(_, n)| n.transmitted())
            .sum();
        let load = sysinfo::System::load_average();
        self.previous = Some(now);
        crate::model::MetricsSample {
            ts_ms: crate::now_ms(),
            cpu_pct: elapsed.map(|_| self.system.global_cpu_usage()),
            ram_used_bytes: self.system.used_memory(),
            ram_total_bytes: self.system.total_memory(),
            disk_pct: if total > 0 {
                used as f32 / total as f32 * 100.0
            } else {
                0.0
            },
            disk_used_bytes: used,
            disk_total_bytes: total,
            load1: load.one as f32,
            load5: load.five as f32,
            load15: load.fifteen as f32,
            uptime_s: sysinfo::System::uptime(),
            net_rx_bps: elapsed.map(|e| (rx as f64 / e.max(0.001)) as u64),
            net_tx_bps: elapsed.map(|e| (tx as f64 / e.max(0.001)) as u64),
        }
    }
}

pub async fn docker_stream<F, Fut>(values: Vec<String>, emit: F) -> Result<()>
where
    F: FnMut(Vec<String>) -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    let child = command("docker").args(values).spawn().map_err(|e| {
        Error::Other(format!(
            "Cannot start Docker CLI: {e}. Install Docker and restart Rookery, then Reload Docker."
        ))
    })?;
    stream_docker_child(child, emit).await
}

async fn stream_docker_child<F, Fut>(mut child: tokio::process::Child, mut emit: F) -> Result<()>
where
    F: FnMut(Vec<String>) -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let mut stdout = crate::ssh::LineSplitter::default();
    let mut stderr = crate::ssh::LineSplitter::default();
    let (mut out_open, mut err_open) = (true, true);
    let mut ob = [0u8; 16384];
    let mut eb = [0u8; 16384];
    let mut error = String::new();
    while out_open || err_open {
        let lines = tokio::select! {
            n = out.read(&mut ob), if out_open => {
                let n = n?;
                if n == 0 {
                    out_open = false;
                    stdout.finish().into_iter().collect()
                } else {
                    stdout.push(&ob[..n])
                }
            }
            n = err.read(&mut eb), if err_open => {
                let n = n?;
                if n == 0 {
                    err_open = false;
                    stderr.finish().into_iter().collect()
                } else {
                    if error.len() < 8192 {
                        error.push_str(&String::from_utf8_lossy(&eb[..n.min(8192 - error.len())]));
                    }
                    stderr.push(&eb[..n])
                }
            }
        };
        if !lines.is_empty() {
            emit(lines).await?;
        }
    }
    let status = child.wait().await?;
    if !status.success() {
        return Err(Error::Other(if error.trim().is_empty() {
            "Docker stopped. Check Docker Desktop, then Reload Docker.".into()
        } else {
            error.trim().into()
        }));
    }
    Ok(())
}

/// `docker <args>` on this computer with raw (binary-safe) output, e.g. `docker save`: stdout bytes
/// arrive untouched as [`crate::ssh::BinChunk::Out`], stderr separately as `Err`, then `Exit`.
/// Dropping the receiver kills the process.
pub fn docker_stream_bytes(values: Vec<String>) -> Result<tokio::sync::mpsc::Receiver<crate::ssh::BinChunk>> {
    use crate::ssh::BinChunk;
    let mut child = command("docker").args(values).spawn().map_err(|e| {
        Error::Other(format!(
            "Cannot start Docker CLI: {e}. Install Docker and restart Rookery, then Reload Docker."
        ))
    })?;
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let (tx, rx) = tokio::sync::mpsc::channel(64);
    tokio::spawn(async move {
        let err_tx = tx.clone();
        let errors = tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf).await {
                if n == 0 || err_tx.send(BinChunk::Err(buf[..n].to_vec())).await.is_err() {
                    break;
                }
            }
        });
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            tokio::select! {
                // The receiver is gone (cancelled): returning drops `child`, which kills docker.
                _ = tx.closed() => { errors.abort(); return; }
                n = out.read(&mut buf) => match n {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if tx.send(BinChunk::Out(buf[..n].to_vec())).await.is_err() {
                            errors.abort();
                            return;
                        }
                    }
                },
            }
        }
        let _ = errors.await;
        let code = child.wait().await.ok().and_then(|s| s.code()).map(|c| c as u32);
        let _ = tx.send(BinChunk::Exit(code)).await;
    });
    Ok(rx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn docker_stream_flushes_both_final_lines_before_returning_exit_error() {
        let child = command("sh")
            .args([
                "-c",
                "printf 'out\\nlast out'; printf 'err\\nlast err' >&2; exit 7",
            ])
            .spawn()
            .unwrap();
        let mut lines = Vec::new();
        let error = stream_docker_child(child, |batch| {
            lines.extend(batch);
            std::future::ready(Ok(()))
        })
        .await
        .unwrap_err();

        assert!(matches!(error, Error::Other(s) if s == "err\nlast err"));
        assert_eq!(lines.len(), 4);
        assert_eq!(
            lines
                .iter()
                .filter(|s| s.ends_with("out"))
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["out", "last out"]
        );
        assert_eq!(
            lines
                .iter()
                .filter(|s| s.ends_with("err"))
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["err", "last err"]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn docker_stream_flushes_each_pipe_while_the_other_is_still_open() {
        for script in [
            "printf first; exec 1>&-; read -r _; printf second >&2",
            "printf first >&2; exec 2>&-; read -r _; printf second",
        ] {
            let mut child = command("sh")
                .args(["-c", script])
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take();
            let mut lines = Vec::new();
            let stream = stream_docker_child(child, |batch| {
                if batch.iter().any(|line| line == "first") {
                    // Release the child only after the first pipe's tail has arrived.
                    drop(stdin.take());
                }
                lines.extend(batch);
                std::future::ready(Ok(()))
            });
            tokio::time::timeout(Duration::from_secs(5), stream)
                .await
                .expect("the first pipe's EOF must be handled before the other pipe closes")
                .unwrap();

            assert_eq!(lines, ["first", "second"]);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn local_list_sorts_directories_first_with_stable_unicode_ties() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["Zoo", "apple"] {
            std::fs::create_dir(dir.path().join(name)).unwrap();
        }
        for name in ["i\u{307}-file", "Zebra", "İ-file", "banana", "Ä-file"] {
            std::fs::File::create(dir.path().join(name)).unwrap();
        }
        let tied_names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name == "İ-file" || name == "i\u{307}-file")
            .collect();
        let entries = list(&display(dir.path())).unwrap();
        let names: Vec<_> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(tied_names.len(), 2);
        assert_eq!(
            names,
            [
                "apple",
                "Zoo",
                "banana",
                &tied_names[0],
                &tied_names[1],
                "Zebra",
                "Ä-file",
            ]
        );
    }

    #[tokio::test]
    async fn computer_resource_never_acquires_an_ssh_session() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        assert!(core.connections.acquire(ID).await.is_err());
        assert!(core.connections.all_info().is_empty());
    }
    #[test]
    fn docker_is_pinned_to_local_socket_and_remote_environment_is_removed() {
        let mut command = tokio::process::Command::new("docker");
        command
            .env("DOCKER_HOST", "ssh://production")
            .env("DOCKER_CONTEXT", "production");
        pin_docker_command(&mut command, "unix:///fixture/docker.sock");
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|v| v.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, vec!["--host", "unix:///fixture/docker.sock"]);
        let vars: std::collections::HashMap<_, _> = command.as_std().get_envs().collect();
        for name in DOCKER_ENV {
            assert_eq!(vars.get(std::ffi::OsStr::new(name)), Some(&None));
        }
    }
    #[test]
    fn local_files_are_bounded_and_rename_never_replaces() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("file '$() &.txt");
        let other = dir.path().join("other.txt");
        std::fs::write(&original, b"original").unwrap();
        std::fs::write(&other, b"other").unwrap();
        assert!(read(&display(&original), 3).is_err());
        assert!(delete(&display(&original), false, false).is_err());
        assert_eq!(std::fs::read(&original).unwrap(), b"original");
        assert!(rename(&display(&original), &display(&other)).is_err());
        assert_eq!(std::fs::read(&other).unwrap(), b"other");
        let next = dir.path().join("new.txt");
        rename(&display(&original), &display(&next)).unwrap();
        assert_eq!(read(&display(&next), 20).unwrap().0, b"original");
        assert!(path("relative/file").is_err());
        assert!(path(&format!("{}/../file", display(dir.path()))).is_err());
    }
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    #[test]
    fn native_rename_refuses_existing_files_and_directories() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let destination = dir.path().join("destination");
        std::fs::write(&source, b"source").unwrap();
        std::fs::write(&destination, b"destination").unwrap();
        assert!(rename_exclusive(&source, &destination).is_err());
        assert_eq!(std::fs::read(&source).unwrap(), b"source");
        assert_eq!(std::fs::read(&destination).unwrap(), b"destination");
        let folder = dir.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        assert!(rename_exclusive(&source, &folder).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn native_rename_refuses_dangling_destination_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let link = dir.path().join("link");
        std::fs::write(&source, b"source").unwrap();
        std::os::unix::fs::symlink(dir.path().join("missing"), &link).unwrap();
        assert!(rename_exclusive(&source, &link).is_err());
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read(&source).unwrap(), b"source");
    }
    #[cfg(unix)]
    #[test]
    fn local_read_rejects_fifo_and_symlink_to_fifo_without_opening_it() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let fifo = dir.path().join("pipe");
        let name = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert!(read(&display(&fifo), 100).is_err());
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&fifo, &link).unwrap();
        assert!(read(&display(&link), 100).is_err());
        assert!(read(&display(dir.path()), 100).is_err());
    }
}
