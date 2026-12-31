//! "Import images": a `.tar` / `.tar.gz` made by `docker save`, loaded with `docker load -i`.
//!
//! Inspect and hash the archive locally, then show the destination's free space and tag conflicts.
//! The confirmed job stages remote uploads privately and verifies the bytes, Docker daemon, and
//! tag conflicts before calling `docker load`. If the load result is lost, inventory on that daemon
//! can show which images are present. Keep the staged file because Docker may still be reading it.
//! Local imports verify the archive before passing its open file handle to Docker.

use std::collections::{BTreeSet, HashMap};
use std::future::Future;
use std::fs::{File, Metadata, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use ring::digest::{Context, SHA256};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, Notify};
use ts_rs::TS;

use crate::collectors::valid_image_ref;
use crate::db::Db;
use crate::images::{clean_message, sh_quote, DockerImage};
use crate::sftp::{transport_failed, Sftp, UploadDestination, UploadProgress, UploadStaging};
use crate::shutdown::{wait_for_idle, Admission};
use crate::ssh::{exec, ConnectionManager, SshHandle};
use crate::sudo::Sudo;
use crate::{new_id, CoreEvent, Error, Result};

/// `manifest.json` / `index.json` bigger than this are not read (real ones are a few KB).
pub const JSON_MAX: u64 = 4 * 1024 * 1024;
/// Long-name and PAX header bodies are tiny; a bigger one is refused, never read.
const META_MAX: u64 = 64 * 1024;
/// Files up to this size are hashed while streaming, to prove that a config/manifest name is
/// really the hash of its content.
const HASH_FILE_MAX: u64 = 1024 * 1024;
const HASH_COUNT_MAX: usize = 4096;
/// Blobs up to this size are kept (up to the total below) to read the OCI manifest's config digest.
const BLOB_KEEP_MAX: u64 = 64 * 1024;
const BLOB_KEEP_TOTAL: usize = 8 * 1024 * 1024;
/// Most digest-shaped paths remembered; real archives have a few hundred.
const PATHS_MAX: usize = 100_000;
const TAGS_MAX: usize = 1000;
/// `docker load` of big images is slow.
const LOAD_SECONDS: u64 = 30 * 60;
const MIB: u64 = 1024 * 1024;
const NOT_DOCKER: &str = "This is not a Docker image file (made with docker save).";
const CHANGED: &str = "The file changed after you confirmed; import again.";
const DAEMON_CHANGED: &str = "The Docker daemon changed since preflight. Open a new import preview.";
const DAEMON_ID_MARKER: &str = "ROOKERY-DOCKER-ID:";
const DAEMON_ID_FORMAT: &str = "ROOKERY-DOCKER-ID:{{json .ID}}";
const INVENTORY_FORMAT: &str = "{{json .}}";
const DEFAULT_UPLOAD_DIR: &str = "/var/tmp";
const PREVIEW_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_PREVIEWS: usize = 16;

// ------------------------------------------------------------------ inspect the file

/// The ids an imported name can end up with, only those proven by hashing the archive's own bytes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct ImageTagIds {
    pub tag: String,
    /// Image ids (hex, no `sha256:`): the config hash (classic store) and/or the manifest digest
    /// (containerd store), as `docker image ls --no-trunc` would show them.
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct ImageArchiveInfo {
    /// Names (`repository:tag`, as `docker image ls` shows them) the images get. Empty = untagged.
    pub tags: Vec<String>,
    /// Verified ids per name (names without a proven id are left out).
    pub tag_ids: Vec<ImageTagIds>,
    /// Names in the file that could not be read (not a full `name:tag`): the images may get names that are not in `tags`.
    pub unreadable_names: u32,
    /// Size of the file as it is on disk.
    #[ts(type = "number")]
    pub file_bytes: u64,
    /// Size of the tar once unpacked (equals `file_bytes` for a plain `.tar`).
    #[ts(type = "number")]
    pub tar_bytes: u64,
    /// The file is gzip compressed (by its first bytes, not by its name).
    pub gzip: bool,
}

struct Counting<R> {
    inner: R,
    n: u64,
    cancel: Option<Arc<AtomicBool>>,
}

impl<R: Read> Read for Counting<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst)) {
            return Err(std::io::Error::other("cancelled"));
        }
        let n = self.inner.read(buf)?;
        self.n = self.n.saturating_add(n as u64);
        Ok(n)
    }
}

/// Look into the archive without extracting anything. Blocking: the whole file is read once
/// (the unpacked size is only known at the end), in small blocks.
pub fn inspect_archive(path: &Path) -> Result<ImageArchiveInfo> {
    inspect_archive_with(path, None)
}

/// [`inspect_archive`] that stops (with an error) when `cancel` is set.
pub fn inspect_archive_with(path: &Path, cancel: Option<Arc<AtomicBool>>) -> Result<ImageArchiveInfo> {
    Ok(inspect_and_hash(path, cancel)?.info)
}

struct InspectedArchive {
    info: ImageArchiveInfo,
    hash: [u8; 32],
}

struct HashingReader<R> {
    inner: R,
    hash: Context,
    bytes: u64,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.hash.update(&buf[..n]);
        self.bytes += n as u64;
        Ok(n)
    }
}

fn inspect_and_hash(path: &Path, cancel: Option<Arc<AtomicBool>>) -> Result<InspectedArchive> {
    let mut file = std::fs::File::open(path).map_err(|e| Error::Other(format!("Cannot read {}: {e}", path.display())))?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(Error::Other("Choose a file, not a folder.".into()));
    }
    let mut magic = [0u8; 2];
    let got = read_up_to(&mut file, &mut magic)?;
    let gzip = got == 2 && magic == [0x1f, 0x8b];
    std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(0))?;
    let mut reader = HashingReader { inner: file, hash: Context::new(&SHA256), bytes: 0 };
    let (found, tar_bytes) = {
        let buffered = std::io::BufReader::with_capacity(256 * 1024, &mut reader);
        if gzip { scan_tar(flate2::bufread::MultiGzDecoder::new(buffered), cancel)? } else { scan_tar(buffered, cancel)? }
    };
    if reader.bytes != meta.len() || file_metadata_changed(&meta, &reader.inner.metadata()?) {
        return Err(Error::Other("The archive changed while it was being read. Choose it again.".into()));
    }
    let (tags, tag_ids, unreadable_names) = tags_of(&found)?;
    let mut hash = [0; 32];
    hash.copy_from_slice(reader.hash.finish().as_ref());
    Ok(InspectedArchive {
        info: ImageArchiveInfo { tags, tag_ids, unreadable_names, file_bytes: reader.bytes, tar_bytes, gzip },
        hash,
    })
}

fn file_metadata_changed(before: &std::fs::Metadata, after: &std::fs::Metadata) -> bool {
    before.len() != after.len() || before.modified().ok() != after.modified().ok()
}

fn open_verified_archive(path: &Path, size: u64, hash: [u8; 32], cancel: Arc<AtomicBool>) -> Result<(File, Metadata)> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut file = options.open(path).map_err(|e| Error::Other(format!("Cannot read {}: {e}", path.display())))?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() != size {
        return Err(Error::Other(CHANGED.into()));
    }
    let counted = Counting { inner: (&mut file).take(size), n: 0, cancel: Some(cancel) };
    let mut reader = HashingReader { inner: counted, hash: Context::new(&SHA256), bytes: 0 };
    std::io::copy(&mut reader, &mut std::io::sink())?;
    if reader.bytes != size || reader.hash.finish().as_ref() != hash || file_metadata_changed(&meta, &file.metadata()?) {
        return Err(Error::Other(CHANGED.into()));
    }
    file.seek(SeekFrom::Start(0))?;
    Ok((file, meta))
}

fn read_up_to(r: &mut impl Read, buf: &mut [u8]) -> Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match r.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

#[derive(Default)]
struct Found {
    entries: u64,
    manifest: Option<Vec<u8>>,
    index: Option<Vec<u8>>,
    /// Path → sha256 (hex) of its content, for the small files that could be an image config or
    /// manifest; `None` when the path appears more than once.
    hashes: HashMap<String, Option<String>>,
    /// Content of the small hashed files (see `BLOB_KEEP_MAX`).
    blobs: HashMap<String, Vec<u8>>,
    kept: usize,
    /// Top-level `repositories` file (old `docker save` layout).
    repositories: Option<Vec<u8>>,
    /// Names of earlier links, and every folder an earlier entry lives in: a later entry may not
    /// go through a link, and a link may not take the place of a folder already used.
    links: std::collections::HashSet<String>,
    parents: std::collections::HashSet<String>,
}

fn damaged(e: impl std::fmt::Display) -> Error {
    Error::Other(format!("The file is damaged or incomplete ({e})."))
}

fn scan_tar<R: Read>(reader: R, cancel: Option<Arc<AtomicBool>>) -> Result<(Found, u64)> {
    let mut counted = Counting { inner: reader, n: 0, cancel: cancel.clone() };
    let found = scan_entries(&mut counted);
    if cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst)) {
        return Err(Error::Other("cancelled".into()));
    }
    let found = found?;
    // Padding after the end-of-archive marker: counted so the size is the real one.
    std::io::copy(&mut counted, &mut std::io::sink()).map_err(damaged)?;
    Ok((found, counted.n))
}

struct Header {
    name: Vec<u8>,
    size: u64,
    kind: u8,
}

fn cstr(b: &[u8]) -> &[u8] {
    &b[..b.iter().position(|c| *c == 0).unwrap_or(b.len())]
}

fn parse_octal(b: &[u8]) -> Option<u64> {
    let t = std::str::from_utf8(b).ok()?.trim_matches(|c| c == '\0' || c == ' ');
    if t.is_empty() { Some(0) } else { u64::from_str_radix(t, 8).ok() }
}

/// Octal digits, or the GNU/PAX base-256 form (high bit of the first byte) for sizes over 8 GB.
fn parse_size(b: &[u8]) -> Option<u64> {
    if b[0] & 0x80 == 0 {
        return parse_octal(b);
    }
    let mut v: u64 = (b[0] & 0x7f) as u64;
    for x in &b[1..] {
        v = v.checked_mul(256)?.checked_add(*x as u64)?;
    }
    Some(v)
}

fn parse_header(b: &[u8; 512]) -> Option<Header> {
    let stored = parse_octal(&b[148..156])?;
    let sum: u64 = b.iter().enumerate().map(|(i, x)| if (148..156).contains(&i) { 32 } else { *x as u64 }).sum();
    if sum != stored {
        return None;
    }
    let mut name = cstr(&b[..100]).to_vec();
    if &b[257..262] == b"ustar" && b[262] == 0 {
        let prefix = cstr(&b[345..500]);
        if !prefix.is_empty() {
            let mut full = prefix.to_vec();
            full.push(b'/');
            full.extend_from_slice(&name);
            name = full;
        }
    }
    Some(Header { name, size: parse_size(&b[124..136])?, kind: b[156] })
}

/// `<len> key=value\n` records of a PAX header: (key, value).
fn parse_pax(body: &[u8]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < body.len() {
        let Some(sp) = body[pos..].iter().position(|c| *c == b' ') else { break };
        let Some(len) = std::str::from_utf8(&body[pos..pos + sp]).ok().and_then(|t| t.parse::<usize>().ok()) else { break };
        // `len` comes from the file: no addition on it may wrap.
        let Some(end) = pos.checked_add(len).filter(|end| *end <= body.len()) else { break };
        if len <= sp + 1 {
            break;
        }
        let rec = &body[pos + sp + 1..end];
        let rec = rec.strip_suffix(b"\n").unwrap_or(rec);
        if let Some(eq) = rec.iter().position(|c| *c == b'=') {
            out.push((String::from_utf8_lossy(&rec[..eq]).into_owned(), String::from_utf8_lossy(&rec[eq + 1..]).into_owned()));
        }
        pos = end;
    }
    out
}

fn read_exact_n(r: &mut impl Read, n: u64) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    r.take(n).read_to_end(&mut buf).map_err(damaged)?;
    if buf.len() as u64 != n {
        return Err(damaged("the file ends inside an entry"));
    }
    Ok(buf)
}

fn skip(r: &mut impl Read, n: u64) -> Result<()> {
    let copied = std::io::copy(&mut r.take(n), &mut std::io::sink()).map_err(damaged)?;
    if copied != n {
        return Err(damaged("the file ends inside an entry"));
    }
    Ok(())
}

fn padding(size: u64) -> u64 {
    (512 - size % 512) % 512
}

/// Names that can be an image config (`<64 hex>.json`) or a blob (`blobs/sha256/<64 hex>`): the hex.
fn digest_of_path(p: &str) -> Option<String> {
    let base = match p.strip_prefix("blobs/sha256/") {
        Some(b) => b,
        None if !p.contains('/') => p,
        None => return None,
    };
    let hex = base.strip_suffix(".json").unwrap_or(base);
    (hex.len() == 64 && hex.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))).then(|| hex.to_string())
}

fn refuse(msg: String) -> Error {
    Error::Other(msg)
}

fn scan_entries<R: Read>(r: &mut Counting<R>) -> Result<Found> {
    let mut found = Found::default();
    // Long-name / PAX headers waiting for the entry they describe.
    let mut pending = Pending::default();
    let mut hashed = 0usize;
    let mut block = [0u8; 512];
    loop {
        let first = found.entries == 0;
        let got = read_up_to(r, &mut block).map_err(|e| if first { Error::Other(NOT_DOCKER.into()) } else { damaged(e) })?;
        if got < 512 {
            return Err(if first { Error::Other(NOT_DOCKER.into()) } else { damaged("the file ends without an end marker") });
        }
        if block.iter().all(|b| *b == 0) {
            break;
        }
        let Some(hdr) = parse_header(&block) else {
            return Err(if first { Error::Other(NOT_DOCKER.into()) } else { damaged("unreadable entry header") });
        };
        found.entries = found.entries.saturating_add(1);
        // Long names and PAX records: small, read here, and applied to the next entry. Anything
        // bigger than the limit is refused before a byte of it is read.
        if matches!(hdr.kind, b'L' | b'K' | b'x' | b'g' | b'X') {
            if hdr.size > META_MAX {
                return Err(refuse("This file has an oversized header entry, so it is not a Docker image file.".into()));
            }
            let body = read_exact_n(r, hdr.size)?;
            skip(r, padding(hdr.size))?;
            match hdr.kind {
                b'L' => {
                    pending.note(b'L', false)?;
                    pending.name = Some(cstr(&body).to_vec());
                }
                b'K' => pending.note(b'K', false)?,
                b'x' => {
                    let records = parse_pax(&body);
                    pending.note(b'x', records.iter().any(|(k, _)| k == "path"))?;
                    for (k, v) in records {
                        match k.as_str() {
                            "path" => pending.name = Some(v.into_bytes()),
                            "size" => pending.size = v.parse().ok(),
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let raw_name = pending.name.take().unwrap_or(hdr.name);
        // Links, directories and devices carry no data whatever their size field says.
        let size = if matches!(hdr.kind, b'1'..=b'6') { 0 } else { pending.size.take().unwrap_or(hdr.size) };
        pending = Pending::default();
        let name = clean_path(&raw_name)?;
        let regular = matches!(hdr.kind, b'0' | 0);
        let is_link = matches!(hdr.kind, b'1' | b'2');
        check_placement(&mut found, &name, is_link)?;
        if name == "manifest.json" || name == "index.json" || name == "repositories" {
            // Docker's loader takes the LAST such entry and follows links: anything but exactly one
            // regular file would let it see other names than the ones shown to the user.
            if !regular {
                return Err(refuse(format!("{name} in this file is not a regular file, so it is not a normal Docker image file.")));
            }
            let slot = match name.as_str() {
                "manifest.json" => &mut found.manifest,
                "index.json" => &mut found.index,
                _ => &mut found.repositories,
            };
            if slot.is_some() {
                return Err(refuse(format!("This file has {name} more than once, so it is not a normal Docker image file.")));
            }
            if size > JSON_MAX {
                return Err(refuse(format!("{name} in this file is larger than {} MB. Real image files have a small one, so this is not a normal Docker image file.", JSON_MAX / MIB)));
            }
            *slot = Some(read_exact_n(r, size)?);
            skip(r, padding(size))?;
            continue;
        }
        // `docker save` only ever links a layer to the same layer of another image folder. A link
        // anywhere else could redirect later entries (`x -> .`, then `x/manifest.json`) and make
        // Docker's loader write over a file we have already read.
        if is_link && !name.ends_with("/layer.tar") {
            return Err(refuse(format!("This file has a link (“{}”) that Docker image files do not have, so it is not a normal Docker image file.", name.chars().take(80).collect::<String>())));
        }
        if digest_of_path(&name).is_some() {
            // Every path that could be an image config or manifest is recorded, whatever it is or
            // however big: a second entry of the same path, a link, or a file too large to hash
            // leaves it untrusted (`None`), because which one Docker takes is not ours to guess.
            if found.hashes.contains_key(&name) {
                found.hashes.insert(name.clone(), None);
                if let Some(old) = found.blobs.remove(&name) {
                    found.kept -= old.len();
                }
                skip_entry(r, size)?;
                continue;
            }
            if found.hashes.len() >= PATHS_MAX {
                return Err(refuse("This file has far too many entries to be a normal Docker image file.".into()));
            }
            if regular && size <= HASH_FILE_MAX && hashed < HASH_COUNT_MAX {
                hashed += 1;
                let keep = size <= BLOB_KEEP_MAX && found.kept + size as usize <= BLOB_KEEP_TOTAL;
                let mut kept: Vec<u8> = Vec::new();
                let mut hasher = Sha256::new();
                let mut left = size;
                let mut buf = [0u8; 64 * 1024];
                while left > 0 {
                    let want = left.min(buf.len() as u64) as usize;
                    let n = r.read(&mut buf[..want]).map_err(damaged)?;
                    if n == 0 {
                        return Err(damaged("the file ends inside an entry"));
                    }
                    hasher.update(&buf[..n]);
                    if keep {
                        kept.extend_from_slice(&buf[..n]);
                    }
                    left -= n as u64;
                }
                skip(r, padding(size))?;
                found.hashes.insert(name.clone(), Some(format!("{:x}", hasher.finalize())));
                if keep {
                    found.kept += kept.len();
                    found.blobs.insert(name, kept);
                }
            } else {
                found.hashes.insert(name, None);
                skip_entry(r, size)?;
            }
            continue;
        }
        skip_entry(r, size)?;
    }
    Ok(found)
}

/// Where an entry sits relative to links and folders seen so far (see `Found::links`).
fn check_placement(found: &mut Found, name: &str, is_link: bool) -> Result<()> {
    let bad = |why: &str| refuse(format!("This file is not a normal Docker image file: “{}” {why}.", name.chars().take(80).collect::<String>()));
    if found.links.contains(name) {
        return Err(bad("repeats the name of a link"));
    }
    let mut prefix = String::new();
    let parts: Vec<&str> = name.split('/').collect();
    for part in &parts[..parts.len().saturating_sub(1)] {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(part);
        if found.links.contains(&prefix) {
            return Err(bad("goes through a link"));
        }
        if !found.parents.contains(&prefix) {
            if found.parents.len() >= PATHS_MAX {
                return Err(refuse("This file has far too many entries to be a normal Docker image file.".into()));
            }
            found.parents.insert(prefix.clone());
        }
    }
    if is_link {
        if found.parents.contains(name) {
            return Err(bad("is a link in the place of a folder that already has files"));
        }
        if found.links.len() >= PATHS_MAX {
            return Err(refuse("This file has far too many entries to be a normal Docker image file.".into()));
        }
        found.links.insert(name.to_string());
    }
    Ok(())
}

/// Skip an entry's data and its padding; a size that cannot be added up is refused.
fn skip_entry(r: &mut impl Read, size: u64) -> Result<()> {
    let total = size.checked_add(padding(size)).ok_or_else(|| refuse("An entry in this file claims an impossible size, so it is not a Docker image file.".into()))?;
    skip(r, total)
}

#[derive(Default)]
struct Pending {
    name: Option<Vec<u8>>,
    size: Option<u64>,
    long: bool,
    link: bool,
    pax: bool,
    pax_path: bool,
}

impl Pending {
    /// A long-name (`L`), link-name (`K`) or PAX (`x`) header came before the entry. Docker reads
    /// the entry with Go's rules, which differ in what wins when several are given, so more than
    /// one header of a kind, or a long name together with a PAX path, is refused.
    fn note(&mut self, kind: u8, pax_path: bool) -> Result<()> {
        let again = match kind {
            b'L' => std::mem::replace(&mut self.long, true),
            b'K' => std::mem::replace(&mut self.link, true),
            _ => std::mem::replace(&mut self.pax, true),
        };
        self.pax_path |= pax_path;
        if again || (self.long && self.pax_path) {
            return Err(refuse("This file has conflicting name headers for one entry, so it is not a normal Docker image file.".into()));
        }
        Ok(())
    }
}

/// The entry name the way Go's path cleaning sees it: empty and `.` parts dropped (`.//a`, `a/.`,
/// `a/`), `..` refused. Names that could escape a folder if the file were ever extracted are
/// refused (we only read, but a file like that is not a Docker image). Link targets are not looked
/// at: old `docker save` files link to `../<id>/layer.tar` on purpose.
fn clean_path(raw: &[u8]) -> Result<String> {
    let name = String::from_utf8_lossy(raw).into_owned();
    let bad = name.contains('\0')
        || name.starts_with('/')
        || name.starts_with('\\')
        || name.split(['/', '\\']).any(|part| part == "..")
        || (name.len() >= 2 && name.as_bytes()[1] == b':' && name.as_bytes()[0].is_ascii_alphabetic());
    if bad {
        let shown: String = name.chars().filter(|c| !c.is_control()).take(80).collect();
        return Err(Error::Other(format!("This file has an unsafe path inside it (“{shown}”), so it is not a Docker image file.")));
    }
    Ok(name.split('/').filter(|p| !p.is_empty() && *p != ".").collect::<Vec<_>>().join("/"))
}

/// One name given to an image by a list in the archive, and the file whose hash is its id.
struct Named {
    tag: String,
    path: Option<String>,
}

fn tags_of(found: &Found) -> Result<(Vec<String>, Vec<ImageTagIds>, u32)> {
    let manifest = found.manifest.as_deref().map(parse_manifest);
    let index = found.index.as_deref().map(parse_index);
    if found.manifest.is_none() && found.index.is_none() {
        return Err(Error::Other(if found.repositories.is_some() {
            "This is an old Docker export format (it has a repositories file but no manifest.json), which Rookery does not import.".into()
        } else {
            NOT_DOCKER.into()
        }));
    }
    // Names in a `repositories` file are shown too. Real `docker save` / Podman files carry it next
    // to `manifest.json`, and moby only reads it when `manifest.json` is missing (legacy loader), so
    // with a manifest it changes nothing and names the manifest lists keep their proof; names only
    // `repositories` has get no proof, so they warn. Without `manifest.json` (index.json only) it is
    // not known which file the loader goes by, so every name in `repositories` stays unproven.
    let (legacy, mut unreadable) = match found.repositories.as_deref() {
        Some(raw) => parse_repositories(raw)?,
        None => (Vec::new(), 0),
    };
    let (mut classic, mut oci): (Vec<Named>, Vec<Named>) = (Vec::new(), Vec::new());
    let mut images = 0usize;
    let mut error = None;
    for (parsed, into) in [(manifest, &mut classic), (index, &mut oci)] {
        match parsed {
            Some(Ok((names, n, bad))) => {
                images += n;
                unreadable += bad;
                into.extend(names);
            }
            Some(Err(e)) => error = Some(e),
            None => {}
        }
    }
    // One unreadable list is fine while the other one is good.
    if images == 0 {
        return Err(error.unwrap_or_else(|| Error::Other("This Docker image file contains no images.".into())));
    }
    let mut tags: Vec<String> = Vec::new();
    for tag in classic.iter().chain(oci.iter()).map(|n| &n.tag).chain(legacy.iter()) {
        if !tags.contains(tag) {
            if tags.len() >= TAGS_MAX {
                return Err(Error::Other(format!("This file names more than {TAGS_MAX} images, which is not a normal Docker image file.")));
            }
            tags.push(tag.clone());
        }
    }
    let tag_ids = tags
        .iter()
        .filter_map(|t| {
            if found.manifest.is_none() && legacy.contains(t) {
                return None;
            }
            let m: Vec<&Named> = classic.iter().filter(|n| &n.tag == t).collect();
            let i: Vec<&Named> = oci.iter().filter(|n| &n.tag == t).collect();
            proven_ids(&m, &i, found).map(|ids| ImageTagIds { tag: t.clone(), ids })
        })
        .collect();
    Ok((tags, tag_ids, unreadable))
}

/// The hash of the file at `path` when the archive holds exactly one such file and its bytes
/// really hash to the hex in its name.
fn verified(found: &Found, path: Option<&str>) -> Option<String> {
    let path = path?;
    let hex = digest_of_path(path)?;
    (found.hashes.get(path)?.as_deref() == Some(hex.as_str())).then_some(hex)
}

/// `config.digest` (hex) of an OCI image manifest.
fn config_digest(blob: &[u8]) -> Option<String> {
    let v: serde_json::Value = serde_json::from_slice(blob).ok()?;
    v.get("config")?.get("digest")?.as_str()?.strip_prefix("sha256:").map(str::to_string)
}

/// The ids a name will have after loading, or `None` (= the user gets the warning) unless every
/// list that names it names it exactly once, every pairing is verified, and when both lists name it
/// they agree: the OCI manifest's config digest is the classic list's `Config`. Without that, one
/// list could show a harmless pairing while the loader acts on the other.
fn proven_ids(m: &[&Named], i: &[&Named], found: &Found) -> Option<Vec<String>> {
    if m.len() > 1 || i.len() > 1 {
        return None;
    }
    let classic = match m.first() {
        Some(n) => Some(verified(found, n.path.as_deref())?),
        None => None,
    };
    let oci = match i.first() {
        Some(n) => Some((verified(found, n.path.as_deref())?, n.path.clone()?)),
        None => None,
    };
    let manifest_config = oci.as_ref().and_then(|(_, path)| found.blobs.get(path)).and_then(|b| config_digest(b));
    match (classic, oci) {
        (Some(c), Some((d, _))) => (manifest_config.as_deref() == Some(c.as_str())).then(|| vec![c, d]),
        (Some(c), None) => Some(vec![c]),
        (None, Some((d, _))) => {
            let mut ids = vec![d];
            // The config of a verified manifest is an id too (classic store loading an OCI file).
            if let Some(c) = manifest_config {
                if verified(found, Some(&format!("blobs/sha256/{c}"))).as_deref() == Some(c.as_str()) {
                    ids.push(c);
                }
            }
            Some(ids)
        }
        (None, None) => None,
    }
}

fn parse_manifest(raw: &[u8]) -> Result<(Vec<Named>, usize, u32)> {
    let bad = || Error::Other("manifest.json in this file is damaged, so it is not a usable Docker image file.".into());
    let v: serde_json::Value = serde_json::from_slice(raw).map_err(|_| bad())?;
    let list = v.as_array().ok_or_else(bad)?;
    let mut names = Vec::new();
    let mut unreadable = 0u32;
    for e in list {
        let config = e.get("Config").and_then(|c| c.as_str()).and_then(|c| clean_path(c.as_bytes()).ok());
        for t in e.get("RepoTags").and_then(|t| t.as_array()).into_iter().flatten() {
            match t.as_str().and_then(normalize_ref) {
                Some(tag) => names.push(Named { tag, path: config.clone() }),
                None => unreadable = unreadable.saturating_add(1),
            }
        }
    }
    Ok((names, list.len(), unreadable))
}

fn parse_index(raw: &[u8]) -> Result<(Vec<Named>, usize, u32)> {
    let bad = || Error::Other("index.json in this file is damaged, so it is not a usable Docker image file.".into());
    let v: serde_json::Value = serde_json::from_slice(raw).map_err(|_| bad())?;
    let list = v.get("manifests").and_then(|m| m.as_array()).ok_or_else(bad)?;
    let mut names = Vec::new();
    let mut unreadable = 0u32;
    for m in list {
        let blob = m.get("digest").and_then(|d| d.as_str()).and_then(|d| d.strip_prefix("sha256:")).map(|h| format!("blobs/sha256/{h}"));
        // One descriptor can carry the same name twice (`image.name` and `ref.name`): that is one naming.
        let mut seen: Vec<String> = Vec::new();
        let mut given = 0u32;
        for key in ["io.containerd.image.name", "org.opencontainers.image.ref.name"] {
            // `ref.name` is often only the tag (`latest`) next to a full name: not a name by itself.
            let value = m.get("annotations").and_then(|a| a.get(key)).and_then(|s| s.as_str());
            given += u32::from(value.is_some());
            if let Some(tag) = value.and_then(normalize_ref) {
                if !seen.contains(&tag) {
                    seen.push(tag.clone());
                    names.push(Named { tag, path: blob.clone() });
                }
            }
        }
        // Names were given, but none of them is a full `name:tag` (a bare `app`): the loader may still use one.
        if given > 0 && seen.is_empty() {
            unreadable = unreadable.saturating_add(1);
        }
    }
    Ok((names, list.len(), unreadable))
}

/// Old-style `repositories` file: `{"repo": {"tag": "<layer id>"}}` → names, and how many could not be read.
fn parse_repositories(raw: &[u8]) -> Result<(Vec<String>, u32)> {
    let bad = || Error::Other("repositories in this file is damaged, so it is not a usable Docker image file.".into());
    let v: serde_json::Value = serde_json::from_slice(raw).map_err(|_| bad())?;
    let repos = v.as_object().ok_or_else(bad)?;
    let (mut tags, mut unreadable) = (Vec::new(), 0u32);
    for (repo, per_tag) in repos {
        for tag in per_tag.as_object().ok_or_else(bad)?.keys() {
            match normalize_ref(&format!("{repo}:{tag}")) {
                Some(t) => tags.push(t),
                None => unreadable = unreadable.saturating_add(1),
            }
        }
    }
    Ok((tags, unreadable))
}

/// `docker.io/library/nginx:latest` → `nginx:latest` (how `docker image ls` shows it); a trailing
/// `@sha256:…` is dropped. `None` for anything that is not a full `name:tag` (no tag, digest only,
/// odd characters).
pub fn normalize_ref(r: &str) -> Option<String> {
    let r = r.trim();
    if !valid_image_ref(r) {
        return None;
    }
    let r = r.split('@').next().unwrap_or(r);
    let mut n = r;
    for prefix in ["index.docker.io/", "docker.io/"] {
        if let Some(rest) = n.strip_prefix(prefix) {
            n = rest;
            break;
        }
    }
    if let Some(rest) = n.strip_prefix("library/") {
        if !rest.contains('/') {
            n = rest;
        }
    }
    let last = n.rsplit('/').next().unwrap_or(n);
    let (name, tag) = last.split_once(':')?;
    (!name.is_empty() && !tag.is_empty()).then(|| n.to_string())
}

// ------------------------------------------------------------------ free space

/// One filesystem as `df -Pk` reports it.
#[derive(Debug, Clone, PartialEq)]
pub struct Fs {
    pub device: String,
    pub mount: String,
    pub free: u64,
}

/// The data line of `df -Pk <path>` (POSIX format: one line per filesystem). The columns are read
/// from the right (`1024-blocks Used Available Capacity`) because device and mount point names
/// can contain spaces.
pub fn parse_df(out: &str) -> Option<Fs> {
    let line = out.lines().skip_while(|l| !l.trim_start().starts_with("Filesystem")).nth(1).or_else(|| out.lines().nth(1))?;
    let t: Vec<&str> = line.split_whitespace().collect();
    let pct = t.iter().rposition(|x| x.ends_with('%') && x[..x.len() - 1].chars().all(|c| c.is_ascii_digit()) || *x == "-")?;
    if pct < 4 || pct + 1 >= t.len() {
        return None;
    }
    let avail_kb: u64 = t[pct - 1].parse().ok()?;
    t[pct - 2].parse::<u64>().ok()?;
    t[pct - 3].parse::<u64>().ok()?;
    Some(Fs { device: t[..pct - 3].join(" "), mount: t[pct + 1..].join(" "), free: avail_kb.saturating_mul(1024) })
}

/// ZFS-like `pool/dataset` (not a path, no `host:`): the pool.
fn pool_of(device: &str) -> Option<&str> {
    let (pool, _) = device.split_once('/')?;
    (!pool.is_empty() && !pool.contains(':')).then_some(pool)
}

/// Do these share their free space? Same mount point, the same real block device (bind mounts,
/// subfolders of one disk), or datasets of one pool (`rpool/ROOT`, `rpool/var`). `tmpfs` /
/// `overlay` names say nothing, so they only match by mount.
pub fn same_disk(a: &Fs, b: &Fs) -> bool {
    a.mount == b.mount
        || (a.device == b.device && a.device.starts_with("/dev/"))
        || (!a.device.starts_with('/') && pool_of(&a.device).is_some() && pool_of(&a.device) == pool_of(&b.device))
}

/// Safety margin on top of what a copy needs: 5%, at least 256 MB.
fn margin(n: u64) -> u64 {
    (n / 20).max(256 * MIB)
}

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct ImportSpaceReport {
    /// false for this computer: no upload, nothing measured.
    pub checked: bool,
    pub upload_dir: Option<String>,
    /// The upload folder is not `/var/tmp` (the home folder is used instead).
    pub upload_in_home: bool,
    #[ts(type = "number | null")]
    pub upload_free: Option<u64>,
    pub docker_root: Option<String>,
    #[ts(type = "number | null")]
    pub docker_free: Option<u64>,
    /// The upload folder and Docker's folder are on one disk, so the two needs add up.
    pub shared_disk: bool,
    /// Archive size plus margin.
    #[ts(type = "number")]
    pub needed_upload: u64,
    /// Peak need on Docker's folder: twice the unpacked size (loading unpacks to a temporary
    /// place first) plus margin.
    #[ts(type = "number")]
    pub needed_docker: u64,
    /// Why the import must not start (not enough space).
    pub problem: Option<String>,
    /// Something could not be measured; the import may still go on.
    pub warning: Option<String>,
}

impl ImportSpaceReport {
    pub fn unchecked() -> Self {
        Self { checked: false, upload_dir: None, upload_in_home: false, upload_free: None, docker_root: None, docker_free: None, shared_disk: false, needed_upload: 0, needed_docker: 0, problem: None, warning: None }
    }
}

pub fn human(n: u64) -> String {
    if n < 1000 {
        return format!("{n} B");
    }
    let units = ["kB", "MB", "GB", "TB"];
    let (mut v, mut u) = (n as f64, 0usize);
    v /= 1000.0;
    while v >= 1000.0 && u < units.len() - 1 {
        v /= 1000.0;
        u += 1;
    }
    if v >= 100.0 { format!("{v:.0} {}", units[u]) } else { format!("{v:.1} {}", units[u]) }
}

/// What is known about Docker's data folder on the server.
pub enum DockerSide<'a> {
    /// Folder, and its filesystem if `df` answered.
    Known(&'a str, Option<&'a Fs>),
    /// `docker info` did not answer.
    Unknown,
    /// The server's Docker CLI talks to another Docker (context / `DOCKER_HOST`): the text says which.
    Elsewhere(&'a str),
}

/// Is there room? `upload` = (folder, its filesystem if it could be read). A half that could not
/// be measured is skipped with a warning; a measured half that is too small is a `problem`.
pub fn decide_space(upload: (&str, Option<&Fs>), docker: DockerSide<'_>, archive_bytes: u64, tar_bytes: u64) -> ImportSpaceReport {
    let needed_upload = archive_bytes.saturating_add(margin(archive_bytes));
    let needed_docker = tar_bytes.saturating_mul(2).saturating_add(margin(tar_bytes));
    let (up_dir, up_fs) = upload;
    let (docker_root, docker_fs, elsewhere) = match docker {
        DockerSide::Known(root, fs) => (Some(root.to_string()), fs, None),
        DockerSide::Unknown => (None, None, None),
        DockerSide::Elsewhere(what) => (None, None, Some(what)),
    };
    let mut r = ImportSpaceReport {
        checked: true,
        upload_dir: Some(up_dir.to_string()),
        upload_in_home: up_dir != DEFAULT_UPLOAD_DIR,
        upload_free: up_fs.map(|f| f.free),
        docker_root,
        docker_free: docker_fs.map(|f| f.free),
        shared_disk: false,
        needed_upload,
        needed_docker,
        problem: None,
        warning: None,
    };
    let mut warnings = Vec::new();
    let mut problems = Vec::new();
    if up_fs.is_none() {
        warnings.push(format!("Could not read the free space in {up_dir}, so it was not checked."));
    }
    match (docker_fs, elsewhere) {
        (_, Some(what)) => warnings.push(format!("This server's Docker CLI uses {what}, so Docker's data folder was not checked.")),
        (None, None) => warnings.push("Could not read Docker's data folder, so the space for loading the images was not checked.".to_string()),
        _ => {}
    }
    let peak = format!("images {} unpacked, up to twice that while loading, plus a safety margin", human(tar_bytes));
    match (up_fs, docker_fs) {
        (Some(u), Some(d)) if same_disk(u, d) => {
            r.shared_disk = true;
            let need = needed_upload.saturating_add(needed_docker);
            if u.free < need {
                problems.push(format!(
                    "Not enough free space. {up_dir} and Docker's folder {} are on the same disk with {} free, and the upload plus loading needs up to {} at peak (file {}, {peak}).",
                    r.docker_root.as_deref().unwrap_or("?"),
                    human(u.free),
                    human(need),
                    human(archive_bytes),
                ));
            }
        }
        (u, d) => {
            if let Some(u) = u {
                if u.free < needed_upload {
                    problems.push(format!("Not enough free space to upload the file: {up_dir} has {} free, the upload needs {} (file {} plus a safety margin).", human(u.free), human(needed_upload), human(archive_bytes)));
                }
            }
            if let Some(d) = d {
                if d.free < needed_docker {
                    problems.push(format!(
                        "Not enough free space for Docker to load the images: {} has {} free, loading needs up to {} at peak ({peak}).",
                        r.docker_root.as_deref().unwrap_or("Docker's folder"),
                        human(d.free),
                        human(needed_docker),
                    ));
                }
            }
        }
    }
    r.problem = (!problems.is_empty()).then(|| problems.join(" "));
    r.warning = (!warnings.is_empty()).then(|| warnings.join(" "));
    r
}

const DIR_MARK: &str = "ROOKERY-DIR:";

/// Output of the upload-folder probe: the marked folder line (login banners before it are
/// ignored) and the `df` text after it.
pub fn parse_upload_probe(out: &str) -> Result<(String, Option<Fs>)> {
    let none = || Error::Other("No folder to upload to: /var/tmp is not writable on the server and it has no home folder.".into());
    let mut lines = out.lines();
    let dir = lines.by_ref().find_map(|l| l.strip_prefix(DIR_MARK)).ok_or_else(none)?;
    let dir = dir.trim().trim_end_matches('/');
    if !dir.starts_with('/') || dir.chars().any(char::is_control) {
        return Err(none());
    }
    let df: Vec<&str> = lines.collect();
    Ok((dir.to_string(), parse_df(&df.join("\n"))))
}

/// What the Docker CLI of the login points at, if not the default local Docker.
pub fn parse_context_probe(out: &str) -> Option<String> {
    let get = |mark: &str| out.lines().find_map(|l| l.strip_prefix(mark)).map(str::trim).unwrap_or("");
    let (ctx, host) = (get("ROOKERY-CTX:"), get("ROOKERY-HOST:"));
    let short = |s: &str| s.chars().filter(|c| !c.is_control()).take(80).collect::<String>();
    if !host.is_empty() {
        Some(format!("DOCKER_HOST={}", short(host)))
    } else if !ctx.is_empty() && ctx != "default" {
        Some(format!("the Docker context “{}”", short(ctx)))
    } else {
        None
    }
}

/// `Loaded image: nginx:latest` / `Loaded image ID: sha256:…` lines of `docker load`: the names
/// (or `sha256:<id>` for images without a tag).
pub fn parse_loaded(out: &str) -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    for l in out.lines().map(str::trim) {
        let item = l.strip_prefix("Loaded image ID:").or_else(|| l.strip_prefix("Loaded image:")).map(str::trim).filter(|s| !s.is_empty());
        if let Some(s) = item {
            if !v.iter().any(|x| x == s) {
                v.push(s.to_string());
            }
        }
    }
    v
}

// ------------------------------------------------------------------ the job

#[derive(Debug, Clone, Deserialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct ImageImportRequest {
    pub host_id: String,
    pub preview_id: String,
}

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct ImageImportPreview {
    pub id: String,
    pub info: ImageArchiveInfo,
}

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct ImageImportPreflight {
    pub space: ImportSpaceReport,
    pub images: Vec<DockerImage>,
}

type TagInventory = HashMap<String, BTreeSet<String>>;

#[derive(Clone)]
struct ImportDestination {
    ssh: UploadDestination,
    sudo: bool,
}

struct ImportApproval {
    inventory: TagInventory,
    daemon: ApprovedDaemon,
}

enum ApprovedDaemon {
    Local { endpoint: String, id: String },
    Remote(String),
}

struct ImportPreviewReceipt {
    host_id: String,
    destination: Option<ImportDestination>,
    path: String,
    archive: InspectedArchive,
    expires: Instant,
    approval: Option<ImportApproval>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../../apps/desktop/src/ipc/bindings/")]
pub struct ImageImportJob {
    pub id: String,
    pub host_id: String,
    pub path: String,
    /// running | done | failed | cancelled | unknown
    pub state: String,
    /// While running: checking | uploading | paused | resuming | verifying_upload | loading | verifying_images
    pub phase: String,
    #[ts(optional = nullable)]
    pub retry_attempt: Option<u32>,
    /// Bytes uploaded so far (servers only).
    #[ts(type = "number")]
    pub bytes: u64,
    /// File size.
    #[ts(type = "number")]
    pub total: u64,
    /// What Docker reported loading, or tags verified present after a lost result.
    pub loaded: Vec<String>,
    /// All previewed tags, with verified archive IDs where known.
    pub expected: Vec<ImageTagIds>,
    pub error: Option<String>,
    /// Things the user should know that are not the error: space not measurable, the temporary
    /// file left on the server, a cancelled load that may still finish.
    pub note: Option<String>,
}

impl ImageImportJob {
    fn add_note(&mut self, text: &str) {
        self.note = Some(match self.note.take() {
            Some(n) => format!("{n} {text}"),
            None => text.to_string(),
        });
    }
}

enum Outcome {
    Done,
    Cancelled,
    Unknown,
}

fn expected_tags(info: &ImageArchiveInfo) -> Vec<ImageTagIds> {
    info.tags.iter().map(|tag| {
        info.tag_ids.iter().find(|proof| &proof.tag == tag).cloned()
            .unwrap_or_else(|| ImageTagIds { tag: tag.clone(), ids: Vec::new() })
    }).collect()
}

fn image_tags(expected: &[ImageTagIds], rows: impl IntoIterator<Item = (String, String)>) -> TagInventory {
    let names: BTreeSet<_> = expected.iter().map(|image| image.tag.as_str()).collect();
    let mut inventory = TagInventory::new();
    for (reference, id) in rows {
        if let Some(tag) = normalize_ref(&reference) {
            if names.contains(tag.as_str()) {
                inventory.entry(tag).or_default().insert(id);
            }
        }
    }
    inventory
}

fn changed_replacements(expected: &[ImageTagIds], approved: &TagInventory, current: &TagInventory) -> Vec<String> {
    expected.iter().filter_map(|image| {
        let current_ids = current.get(&image.tag)?;
        let approved_ids = approved.get(&image.tag);
        current_ids.iter()
            .any(|id| !image.ids.contains(id) && !approved_ids.is_some_and(|ids| ids.contains(id)))
            .then(|| image.tag.clone())
    }).collect()
}

fn check_tag_replacements(expected: &[ImageTagIds], approved: &TagInventory, current: &TagInventory) -> Result<()> {
    if let Some(first) = changed_replacements(expected, approved, current).first() {
        return Err(Error::Other(format!(
            "Docker tags changed since confirmation (including {first}). Open a new import preview to review the current replacements."
        )));
    }
    Ok(())
}

fn inventory_from_output(expected: &[ImageTagIds], out: &str) -> TagInventory {
    image_tags(expected, crate::images::parse_image_ls(out).into_iter()
        .map(|row| (format!("{}:{}", row.repository, row.tag), row.id)))
}

fn local_inventory(expected: &[ImageTagIds], out: &str) -> Result<TagInventory> {
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Row {
        #[serde(rename = "ID")]
        id: String,
        repository: String,
        tag: String,
    }

    let bad_inventory = || Error::Other("Could not verify Docker tags. Open a new import preview.".into());
    let names: BTreeSet<_> = expected.iter().map(|image| image.tag.as_str()).collect();
    let mut inventory = TagInventory::new();
    for line in out.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let row: Row = serde_json::from_str(line).map_err(|_| bad_inventory())?;
        let id = row.id.strip_prefix("sha256:").unwrap_or(&row.id);
        if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(bad_inventory());
        }
        let valid_repository = !row.repository.is_empty()
            && row.repository.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-/:[]".contains(&byte));
        if !valid_repository && row.repository != "<none>" {
            return Err(bad_inventory());
        }
        if row.tag == "<none>" {
            continue;
        }
        if !valid_repository || row.tag.is_empty()
            || !row.tag.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        {
            return Err(bad_inventory());
        }
        // Compare the same references the archive preview can identify. Docker can also list
        // unrelated references outside those rules, including bracketed IPv6 registries.
        if let Some(tag) = normalize_ref(&format!("{}:{}", row.repository, row.tag))
            .filter(|tag| names.contains(tag.as_str()))
        {
            inventory.entry(tag).or_default().insert(id.to_owned());
        }
    }
    Ok(inventory)
}

fn unverified_daemon() -> Error {
    Error::Other("Could not verify the Docker daemon identity. Open a new import preview.".into())
}

fn parse_daemon_id(out: &str) -> Result<String> {
    let mut values = out.lines().filter_map(|line| line.trim().strip_prefix(DAEMON_ID_MARKER));
    let id = match (values.next(), values.next()) {
        (Some(value), None) => serde_json::from_str::<String>(value).ok(),
        _ => None,
    };
    id.filter(|id| !id.is_empty() && !id.chars().any(|c| c.is_whitespace() || c.is_control()))
        .ok_or_else(unverified_daemon)
}

fn check_daemon_id(actual: &str, approved: &str) -> Result<()> {
    if actual != approved {
        return Err(Error::Other(DAEMON_CHANGED.into()));
    }
    Ok(())
}

async fn local_daemon_id(endpoint: &str) -> Result<String> {
    let out = crate::computer::run_docker_at(endpoint, &["info", "--format", DAEMON_ID_FORMAT], 30, false, None).await?;
    parse_daemon_id(&out)
}

fn proven_present(expected: &[ImageTagIds], inventory: &TagInventory) -> Vec<String> {
    expected.iter().filter_map(|image| {
        let ids = inventory.get(&image.tag)?;
        ids.iter().all(|id| image.ids.contains(id)).then(|| image.tag.clone())
    }).collect()
}

fn expired_preview() -> Error {
    Error::Other("The import preview expired. Choose the archive again.".into())
}

#[derive(Default)]
struct ImportJobs {
    admission: Admission,
    /// Job id → (cancel flag, host). The slot stays occupied through staging cleanup.
    running: HashMap<String, (Arc<AtomicBool>, String)>,
}

pub struct ImageImports {
    db: Arc<Db>,
    conns: Arc<ConnectionManager>,
    sudo: Arc<Sudo>,
    sftp: Arc<Sftp>,
    events: broadcast::Sender<CoreEvent>,
    jobs: Mutex<ImportJobs>,
    idle: Notify,
    status: Mutex<Vec<ImageImportJob>>,
    previews: Mutex<HashMap<String, ImportPreviewReceipt>>,
}

impl ImageImports {
    pub fn new(db: Arc<Db>, conns: Arc<ConnectionManager>, sudo: Arc<Sudo>, sftp: Arc<Sftp>, events: broadcast::Sender<CoreEvent>) -> Self {
        Self {
            db, conns, sudo, sftp, events,
            jobs: Default::default(), idle: Notify::new(), status: Default::default(), previews: Default::default(),
        }
    }

    fn check_path(path: &str) -> Result<PathBuf> {
        let p = PathBuf::from(path);
        if !p.is_absolute() {
            return Err(Error::Other("Choose the file in the file dialog.".into()));
        }
        Ok(p)
    }

    pub async fn inspect(&self, host_id: &str, path: &str) -> Result<ImageImportPreview> {
        let destination = if host_id == crate::computer::ID {
            None
        } else {
            Some(ImportDestination {
                ssh: UploadDestination::capture(&self.db, host_id)?,
                sudo: self.sudo.state(host_id).enabled,
            })
        };
        let archive = Self::inspect_with(path, None).await?;
        let jobs = self.jobs.lock();
        if jobs.admission != Admission::Open {
            return Err(Error::VaultLocked);
        }
        let mut previews = self.previews.lock();
        let now = Instant::now();
        previews.retain(|_, preview| preview.expires > now);
        if previews.len() >= MAX_PREVIEWS {
            if let Some(id) = previews.iter().min_by_key(|(_, preview)| preview.expires).map(|(id, _)| id.clone()) {
                previews.remove(&id);
            }
        }
        let id = new_id();
        let preview = ImageImportPreview { id: id.clone(), info: archive.info.clone() };
        previews.insert(id, ImportPreviewReceipt {
            host_id: host_id.to_owned(), destination, path: path.to_owned(), archive,
            expires: now + PREVIEW_TTL, approval: None,
        });
        Ok(preview)
    }

    async fn inspect_with(path: &str, cancel: Option<Arc<AtomicBool>>) -> Result<InspectedArchive> {
        let p = Self::check_path(path)?;
        tokio::task::spawn_blocking(move || inspect_and_hash(&p, cancel))
            .await
            .map_err(|e| Error::Other(format!("reading the file failed: {e}")))?
    }

    pub async fn preflight(&self, host_id: &str, preview_id: &str) -> Result<ImageImportPreflight> {
        let info = {
            let previews = self.previews.lock();
            let preview = previews.get(preview_id)
                .filter(|preview| preview.host_id == host_id && preview.expires > Instant::now())
                .ok_or_else(expired_preview)?;
            self.validate_destination(&preview.host_id, preview.destination.as_ref())?;
            preview.archive.info.clone()
        };
        let lease = if host_id == crate::computer::ID { None } else { Some(self.conns.acquire(host_id).await?) };
        let h = match &lease {
            Some(lease) => Some(lease.handle().await?),
            None => None,
        };
        let space = match &h {
            Some(h) => self.space_report(h, host_id, info.file_bytes, info.tar_bytes).await?,
            None => ImportSpaceReport::unchecked(),
        };
        // The inventory used to warn about replacements also forms the approval baseline.
        let (images, approval) = if space.problem.is_none() {
            let (images, daemon) = match &h {
                Some(h) => {
                    let id = self.docker_daemon_id(h, host_id).await?;
                    let images = crate::images::list(&self.conns, &self.sudo, host_id).await?;
                    self.verify_docker_daemon(h, host_id, &id).await?;
                    (images, ApprovedDaemon::Remote(id))
                }
                None => {
                    let endpoint = crate::computer::docker_endpoint();
                    let id = local_daemon_id(&endpoint).await?;
                    let images = crate::images::list_local(&self.sudo, &endpoint).await?;
                    check_daemon_id(&local_daemon_id(&endpoint).await?, &id)?;
                    (images, ApprovedDaemon::Local { endpoint, id })
                }
            };
            let inventory = image_tags(
                &expected_tags(&info), images.iter().map(|image| (image.reference.clone(), image.id.clone())),
            );
            (images, Some(ImportApproval { inventory, daemon }))
        } else {
            (Vec::new(), None)
        };
        let mut previews = self.previews.lock();
        let preview = previews.get_mut(preview_id)
            .filter(|preview| preview.expires > Instant::now())
            .ok_or_else(expired_preview)?;
        self.validate_destination(&preview.host_id, preview.destination.as_ref())?;
        preview.approval = approval;
        Ok(ImageImportPreflight { space, images })
    }

    fn validate_destination(&self, host_id: &str, approved: Option<&ImportDestination>) -> Result<()> {
        if approved.is_some_and(|approved| !approved.ssh.matches(&self.db) || approved.sudo != self.sudo.state(host_id).enabled) {
            return Err(Error::Other("The destination changed since the archive was selected. Open a new import preview.".into()));
        }
        Ok(())
    }

    async fn docker_daemon_id(&self, h: &SshHandle, host_id: &str) -> Result<String> {
        let format = sh_quote(DAEMON_ID_FORMAT);
        let out = self.sudo.exec_docker(h, host_id, &format!("info --format {format}"), Duration::from_secs(30)).await?;
        if out.exit.is_none() {
            return Err(Error::Ssh("connection lost while identifying the Docker daemon".into()));
        }
        if out.exit != Some(0) {
            return Err(unverified_daemon());
        }
        parse_daemon_id(&out.stdout)
    }

    async fn verify_docker_daemon(&self, h: &SshHandle, host_id: &str, approved: &str) -> Result<()> {
        check_daemon_id(&self.docker_daemon_id(h, host_id).await?, approved)
    }

    /// Free space before the upload. This computer: nothing to check.
    pub async fn check_space(&self, host_id: &str, archive_bytes: u64, tar_bytes: u64) -> Result<ImportSpaceReport> {
        if host_id == crate::computer::ID {
            return Ok(ImportSpaceReport::unchecked());
        }
        self.db.get_host(host_id)?;
        let lease = self.conns.acquire(host_id).await?;
        let h = lease.handle().await?;
        self.space_report(&h, host_id, archive_bytes, tar_bytes).await
    }

    async fn space_report(&self, h: &SshHandle, host_id: &str, archive_bytes: u64, tar_bytes: u64) -> Result<ImportSpaceReport> {
        let (dir, up_fs) = probe_upload_dir(h).await?;
        let docker = self.probe_docker_root(h, host_id).await?;
        let side = match &docker {
            DockerProbe::Root(root, fs) => DockerSide::Known(root, fs.as_ref()),
            DockerProbe::Unknown => DockerSide::Unknown,
            DockerProbe::Elsewhere(what) => DockerSide::Elsewhere(what),
        };
        let mut r = decide_space((&dir, up_fs.as_ref()), side, archive_bytes, tar_bytes);
        if r.upload_in_home && self.sudo.enabled(host_id) {
            let w = format!("The file goes to {dir} because {DEFAULT_UPLOAD_DIR} is not writable. If that home folder is on NFS, root (sudo) may not be able to read the file and docker load can fail.");
            r.warning = Some(match r.warning.take() {
                Some(x) => format!("{x} {w}"),
                None => w,
            });
        }
        Ok(r)
    }

    /// Docker's data folder and its filesystem; `Unknown` when `docker info` does not answer.
    async fn probe_docker_root(&self, h: &SshHandle, host_id: &str) -> Result<DockerProbe> {
        let ctx = exec(h, "c=$(docker context show 2>/dev/null); printf 'ROOKERY-CTX:%s\\nROOKERY-HOST:%s\\n' \"$c\" \"${DOCKER_HOST:-}\"", Duration::from_secs(30)).await?;
        if ctx.exit.is_none() {
            return Err(Error::Ssh("connection lost while checking the Docker context".into()));
        }
        if let Some(what) = parse_context_probe(&ctx.stdout) {
            return Ok(DockerProbe::Elsewhere(what));
        }
        let out = match self.sudo.exec_docker(h, host_id, &format!("info --format {}", sh_quote("{{.DockerRootDir}}")), Duration::from_secs(30)).await {
            Ok(o) if o.exit == Some(0) => o,
            Ok(o) if o.exit.is_none() => return Err(Error::Ssh("connection lost while checking Docker storage".into())),
            Ok(_) => return Ok(DockerProbe::Unknown),
            // A refused sudo password must be seen, not skipped.
            Err(e) if self.sudo.state(host_id).error.is_some() => return Err(e),
            Err(e) if transport_failed(&e) => return Err(e),
            Err(_) => return Ok(DockerProbe::Unknown),
        };
        let Some(root) = out.stdout.lines().map(str::trim).rev().find(|l| l.starts_with('/') && !l.chars().any(char::is_control)) else {
            return Ok(DockerProbe::Unknown);
        };
        let disk = exec(h, &format!("df -Pk {} 2>&1", sh_quote(root)), Duration::from_secs(30)).await?;
        if disk.exit.is_none() {
            return Err(Error::Ssh("connection lost while checking Docker free space".into()));
        }
        let fs = (disk.exit == Some(0)).then(|| parse_df(&disk.stdout)).flatten();
        Ok(DockerProbe::Root(root.to_string(), fs))
    }

    /// Check the request and start the import; progress comes as `CoreEvent::ImageImport`.
    pub fn start(self: &Arc<Self>, req: ImageImportRequest) -> Result<String> {
        let id = new_id();
        let cancel = Arc::new(AtomicBool::new(false));
        let receipt = {
            let mut jobs = self.jobs.lock();
            match jobs.admission {
                Admission::Open => {}
                Admission::Locking => return Err(Error::Other("Rookery is locking; no import can start now.".into())),
                Admission::Exiting => return Err(Error::Other("Rookery is closing; no import can start now.".into())),
            }
            if jobs.running.values().any(|(_, host)| *host == req.host_id) {
                return Err(Error::Other("Another import to this server is still running. Wait for it to finish or cancel it.".into()));
            }
            let mut previews = self.previews.lock();
            let preview = previews.get(&req.preview_id)
                .filter(|preview| preview.host_id == req.host_id && preview.expires > Instant::now())
                .ok_or_else(expired_preview)?;
            self.validate_destination(&preview.host_id, preview.destination.as_ref())?;
            if preview.approval.is_none() {
                return Err(Error::Other("Check the destination before starting the import.".into()));
            }
            let metadata = std::fs::metadata(&preview.path)
                .map_err(|e| Error::Other(format!("Cannot read {}: {e}", preview.path)))?;
            if !metadata.is_file() || metadata.len() != preview.archive.info.file_bytes {
                return Err(Error::Other(CHANGED.into()));
            }
            let receipt = previews.remove(&req.preview_id).ok_or_else(expired_preview)?;
            jobs.running.insert(id.clone(), (cancel.clone(), req.host_id.clone()));
            receipt
        };
        let this = self.clone();
        let job_id = id.clone();
        tokio::spawn(async move {
            let initial = ImageImportJob {
                id: job_id,
                host_id: req.host_id.clone(),
                path: receipt.path.clone(),
                state: "running".into(),
                phase: "checking".into(),
                retry_attempt: None,
                bytes: 0,
                total: receipt.archive.info.file_bytes,
                loaded: Vec::new(),
                expected: expected_tags(&receipt.archive.info),
                error: None,
                note: None,
            };
            this.emit(&initial);
            // Shared with the worker so the cleanup still knows the file if the worker panics.
            let temp: Arc<Mutex<Option<UploadStaging>>> = Default::default();
            let destination = receipt.destination.clone();
            let worker = {
                let (this, cancel, temp, mut job) = (this.clone(), cancel.clone(), temp.clone(), initial.clone());
                tokio::spawn(async move {
                    match this.run(receipt, &cancel, &mut job, &temp).await {
                        Ok(Outcome::Done) => job.state = "done".into(),
                        Ok(Outcome::Cancelled) => job.state = "cancelled".into(),
                        Ok(Outcome::Unknown) => job.state = "unknown".into(),
                        Err(_) if cancel.load(Ordering::SeqCst) => job.state = "cancelled".into(),
                        Err(e) => {
                            job.state = "failed".into();
                            job.error = Some(e.to_string());
                        }
                    }
                    job
                })
            };
            let mut job = match worker.await {
                Ok(job) => job,
                Err(_) => {
                    let mut j = initial;
                    j.state = "failed".into();
                    j.error = Some("The import stopped because of an internal error.".into());
                    j
                }
            };
            // An unconfirmed remote load may still need the staged archive.
            let leftover = temp.lock().take();
            if let Some(UploadStaging::Possible(path)) = &leftover {
                job.add_note(&format!("A temporary archive may remain at {path}."));
            }
            if let Some(UploadStaging::Confirmed(path)) = leftover {
                if job.state == "unknown" {
                    job.add_note(&format!("The archive remains at {path}. Remove it once any server-side load finishes."));
                } else if this.validate_destination(&req.host_id, destination.as_ref()).is_err() {
                    job.add_note(&format!("The server settings changed. The temporary file {path} may still be on the original server."));
                } else if !this.conns.has_live_transport(&req.host_id) {
                    job.add_note(&format!("The connection is closed. The temporary file {path} may still be on the server."));
                } else if let Err(e) = this.sftp.remove_file_best_effort(&req.host_id, &path).await {
                    let why = clean_message(&e.to_string());
                    job.add_note(&format!("The temporary file {path} could not be deleted from the server ({why}). Delete it by hand."));
                }
            }
            job.phase = String::new();
            job.retry_attempt = None;
            this.complete_job(&job);
        });
        Ok(id)
    }

    pub fn cancel(&self, job_id: &str) {
        if let Some((flag, _)) = self.jobs.lock().running.get(job_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub fn cancel_all(&self) {
        for (flag, _) in self.jobs.lock().running.values() {
            flag.store(true, Ordering::SeqCst);
        }
    }

    /// Stop admitting jobs during vault lock and cancel every running job.
    pub fn begin_shutdown(&self) {
        self.stop_jobs(Admission::Locking);
    }

    /// Permanently close admission once native exit has been accepted.
    pub fn begin_exit(&self) {
        self.stop_jobs(Admission::Exiting);
    }

    fn stop_jobs(&self, admission: Admission) {
        let mut jobs = self.jobs.lock();
        jobs.admission.stop(admission);
        self.previews.lock().clear();
        for (flag, _) in jobs.running.values() {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub fn allow_new(&self) {
        self.jobs.lock().admission.resume();
    }

    fn complete_job(&self, job: &ImageImportJob) {
        let mut jobs = self.jobs.lock();
        jobs.running.remove(&job.id);
        // Publish the final status before a waiter can observe the empty registry.
        self.emit(job);
        let idle = jobs.running.is_empty();
        drop(jobs);
        if idle {
            self.idle.notify_waiters();
        }
    }

    pub fn has_running(&self) -> bool {
        !self.jobs.lock().running.is_empty()
    }

    /// Wait (at most `max`) until every job has finished, temporary files cleaned up included.
    /// Used before connections close (vault lock, quit) so the cleanup can still reach the server.
    pub async fn wait_idle(&self, max: Duration) {
        wait_for_idle(&self.idle, max, || self.has_running()).await;
    }

    /// Recover live imports and missed results without returning unrelated import history.
    pub fn status(&self, ids: &[String]) -> Vec<ImageImportJob> {
        self.status.lock().iter()
            .filter(|job| job.state == "running" || ids.contains(&job.id))
            .cloned().collect()
    }

    fn emit(&self, job: &ImageImportJob) {
        let mut status = self.status.lock();
        status.retain(|previous| previous.id != job.id);
        status.push(job.clone());
        // Keep recent completions in order without evicting an active upload.
        if status.len() > 100 {
            if let Some(oldest) = status.iter().position(|item| item.state != "running") {
                status.remove(oldest);
            }
        }
        drop(status);
        let _ = self.events.send(CoreEvent::ImageImport { job: job.clone() });
    }

    async fn run(&self, receipt: ImportPreviewReceipt, cancel: &Arc<AtomicBool>, job: &mut ImageImportJob, temp: &Mutex<Option<UploadStaging>>) -> Result<Outcome> {
        macro_rules! stoppable {
            ($f:expr) => {
                match until_cancelled($f, cancel).await {
                    Some(v) => v,
                    None => return Ok(Outcome::Cancelled),
                }
            };
        }
        let host_id = receipt.host_id.as_str();
        let info = &receipt.archive.info;
        self.validate_destination(host_id, receipt.destination.as_ref())?;
        let approval = receipt.approval.as_ref().ok_or_else(expired_preview)?;
        if let ApprovedDaemon::Local { endpoint, id } = &approval.daemon {
            if cancel.load(Ordering::SeqCst) {
                return Ok(Outcome::Cancelled);
            }
            let path = Self::check_path(&receipt.path)?;
            let size = info.file_bytes;
            let hash = receipt.archive.hash;
            let flag = cancel.clone();
            let verified = tokio::task::spawn_blocking(move || open_verified_archive(&path, size, hash, flag));
            let (file, metadata) = stoppable!(verified)
                .map_err(|e| Error::Other(format!("reading the file failed: {e}")))??;
            stoppable!(async {
                if crate::computer::docker_endpoint() != *endpoint {
                    return Err(Error::Other(DAEMON_CHANGED.into()));
                }
                check_daemon_id(&local_daemon_id(endpoint).await?, id)?;
                let args = ["image", "ls", "--no-trunc", "--format", INVENTORY_FORMAT];
                let out = crate::computer::run_docker_at(endpoint, &args, 30, false, None).await?;
                let current = local_inventory(&job.expected, &out)?;
                check_tag_replacements(&job.expected, &approval.inventory, &current)?;
                check_daemon_id(&local_daemon_id(endpoint).await?, id)
            })?;
            if file_metadata_changed(&metadata, &file.metadata()?) {
                return Err(Error::Other(CHANGED.into()));
            }
            return self.load_local(endpoint, file, cancel, job).await;
        }

        let destination = receipt.destination.as_ref().ok_or_else(expired_preview)?;
        let ApprovedDaemon::Remote(daemon_id) = &approval.daemon else {
            return Err(expired_preview());
        };
        let daemon_id = daemon_id.as_str();
        let lease = self.sftp.acquire_upload_lease(&destination.ssh, cancel, |attempt| {
            job.retry_attempt = attempt;
            job.phase = "paused".into();
            self.emit(job);
        }).await?;
        job.phase = "checking".into();
        job.retry_attempt = None;
        self.emit(job);
        let mut attempt = 0;
        let space = loop {
            self.validate_destination(host_id, Some(destination))?;
            let result = stoppable!(async {
                let h = lease.handle().await?;
                self.verify_docker_daemon(&h, host_id, daemon_id).await?;
                self.space_report(&h, host_id, info.file_bytes, info.tar_bytes).await
            });
            match result {
                Ok(space) => break space,
                Err(error) if transport_failed(&error) => {
                    stoppable!(self.sftp.retry_upload_step(&destination.ssh, cancel, &mut attempt, error, |n| {
                        job.phase = "paused".into();
                        job.retry_attempt = Some(n);
                        self.emit(job);
                    }))?;
                    job.retry_attempt = None;
                    job.phase = "checking".into();
                    self.emit(job);
                }
                Err(error) => return Err(error),
            }
        };
        if let Some(problem) = space.problem {
            return Err(Error::Other(problem));
        }
        if let Some(warning) = space.warning {
            job.add_note(&warning);
        }
        self.validate_destination(host_id, receipt.destination.as_ref())?;
        let dir = space.upload_dir.as_deref().unwrap_or(DEFAULT_UPLOAD_DIR);
        let remote = format!("{dir}/rookery-import-{}.tar{}", job.id, if info.gzip { ".gz" } else { "" });
        job.phase = "uploading".into();
        self.emit(job);
        let sent = self.sftp.put_verified_file(
            &destination.ssh, &lease, Path::new(&receipt.path), &remote, receipt.archive.hash, cancel, false,
            |progress| {
                job.retry_attempt = None;
                match progress {
                    UploadProgress::CreatingStage | UploadProgress::StageUncertain => {
                        *temp.lock() = Some(UploadStaging::Possible(remote.clone()));
                        return;
                    }
                    UploadProgress::StageNotCreated => {
                        *temp.lock() = None;
                        return;
                    }
                    UploadProgress::Staged(_) => {
                        *temp.lock() = Some(UploadStaging::Confirmed(remote.clone()));
                        return;
                    }
                    UploadProgress::Resuming => job.phase = "resuming".into(),
                    UploadProgress::Sending(bytes) | UploadProgress::Checkpoint(bytes) => {
                        job.phase = "uploading".into();
                        job.bytes = bytes;
                    }
                    UploadProgress::Paused(bytes, attempt) => {
                        job.retry_attempt = Some(attempt);
                        job.phase = "paused".into();
                        job.bytes = bytes;
                    }
                    UploadProgress::Verifying => {
                        job.phase = "verifying_upload".into();
                        job.bytes = job.total;
                    }
                }
                self.emit(job);
            },
        ).await?;
        let Some(uploaded) = sent else {
            job.add_note("The upload was stopped before loading into Docker.");
            return Ok(Outcome::Cancelled);
        };

        // A failed pre-load check can mean another file occupies this path.
        // Only the successful checks below restore automatic cleanup.
        *temp.lock() = Some(UploadStaging::Possible(remote.clone()));
        let mut attempt = 0;
        let h = loop {
            self.validate_destination(host_id, Some(destination))?;
            let check = stoppable!(async {
                let conn = self.sftp.check_verified_upload(&destination.ssh, &lease, &remote, &uploaded).await?;
                let h = conn.handle.clone();
                self.check_before_load(&h, job, &approval.inventory, daemon_id, info.tar_bytes).await?;
                if h.is_closed() {
                    return Err(Error::Ssh("connection lost before loading the archive".into()));
                }
                Ok(h)
            });
            match check {
                Ok(h) => break h,
                Err(error) if transport_failed(&error) => {
                    stoppable!(self.sftp.retry_upload_step(&destination.ssh, cancel, &mut attempt, error, |n| {
                        job.phase = "paused".into();
                        job.retry_attempt = Some(n);
                        self.emit(job);
                    }))?;
                    job.retry_attempt = None;
                    job.phase = "verifying_upload".into();
                    self.emit(job);
                }
                Err(error) => return Err(error),
            }
        };
        self.validate_destination(host_id, Some(destination))?;
        *temp.lock() = Some(UploadStaging::Confirmed(remote.clone()));
        if cancel.load(Ordering::SeqCst) {
            return Ok(Outcome::Cancelled);
        }
        job.phase = "loading".into();
        self.emit(job);

        let command = format!("load -i {}", sh_quote(&remote));
        let load = self.sudo.exec_docker(&h, host_id, &command, Duration::from_secs(LOAD_SECONDS));
        let Some(result) = until_cancelled(load, cancel).await else {
            job.add_note("Stopped waiting for Docker. The server may still be loading the images.");
            return Ok(Outcome::Unknown);
        };
        match result {
            Ok(out) if out.exit == Some(0) => {
                job.loaded = parse_loaded(&out.stdout);
                Ok(Outcome::Done)
            }
            Ok(out) if out.exit.is_some() => Err(Error::Other(clean_message(&out.stdout))),
            Err(e) if !e.is_ssh() => Err(e),
            result => {
                if let Err(error) = result {
                    job.add_note(&format!("Lost the Docker load result ({error})."));
                }
                self.reconcile_load(job, info, destination, daemon_id, &lease, cancel).await;
                Ok(Outcome::Unknown)
            }
        }
    }

    async fn check_before_load(&self, h: &SshHandle, job: &ImageImportJob, approved: &TagInventory, daemon_id: &str, tar_bytes: u64) -> Result<()> {
        self.verify_docker_daemon(h, &job.host_id, daemon_id).await?;
        if let DockerProbe::Root(root, Some(fs)) = self.probe_docker_root(h, &job.host_id).await? {
            // The staged archive already occupies its disk space. Check the remaining Docker need.
            let needed = tar_bytes.saturating_mul(2).saturating_add(margin(tar_bytes));
            if fs.free < needed {
                return Err(Error::Other(format!(
                    "Not enough free space in {root} to load the archive. Docker needs up to {} and has {}.",
                    human(needed), human(fs.free)
                )));
            }
        }
        let current = self.remote_inventory(h, job).await?;
        check_tag_replacements(&job.expected, approved, &current)?;
        self.verify_docker_daemon(h, &job.host_id, daemon_id).await
    }

    async fn remote_inventory(&self, h: &SshHandle, job: &ImageImportJob) -> Result<TagInventory> {
        let args = format!("image ls --no-trunc --format {}", sh_quote(INVENTORY_FORMAT));
        let out = self.sudo.exec_docker(h, &job.host_id, &args, Duration::from_secs(30)).await?;
        if out.exit.is_none() {
            return Err(Error::Ssh("connection lost while listing images".into()));
        }
        if out.exit != Some(0) {
            return Err(Error::Other(clean_message(&out.stdout)));
        }
        Ok(inventory_from_output(&job.expected, &out.stdout))
    }

    async fn reconcile_load(&self, job: &mut ImageImportJob, info: &ImageArchiveInfo, destination: &ImportDestination, daemon_id: &str, lease: &crate::ssh::Lease, cancel: &AtomicBool) {
        job.phase = "verifying_images".into();
        self.emit(job);
        let lookup = async {
            let mut attempt = 0;
            loop {
                if !self.sftp.wait_for_upload_connection(&destination.ssh, cancel).await? {
                    return Ok::<Option<TagInventory>, Error>(None);
                }
                self.validate_destination(&job.host_id, Some(destination))?;
                let result = async {
                    let h = lease.handle().await?;
                    self.verify_docker_daemon(&h, &job.host_id, daemon_id).await?;
                    let inventory = self.remote_inventory(&h, job).await?;
                    self.verify_docker_daemon(&h, &job.host_id, daemon_id).await?;
                    Ok(inventory)
                }.await;
                match result {
                    Ok(inventory) => return Ok(Some(inventory)),
                    Err(error) => self.sftp.retry_upload_step(&destination.ssh, cancel, &mut attempt, error, |n| {
                        job.retry_attempt = Some(n);
                        self.emit(job);
                    }).await?,
                }
            }
        };
        match until_cancelled(lookup, cancel).await {
            Some(Ok(Some(inventory))) => {
                job.loaded = proven_present(&job.expected, &inventory);
                if !job.loaded.is_empty() && job.loaded.len() == job.expected.len() && info.unreadable_names == 0 {
                    if job.note.is_none() {
                        job.add_note("The SSH channel closed before Docker reported the load result.");
                    }
                } else {
                    job.add_note("Some archive images could not be verified. Check the image list before retrying.");
                }
            }
            Some(Err(error)) => job.add_note(&format!("Could not verify the Docker inventory ({error}).")),
            _ => job.add_note("Image verification was stopped."),
        }
    }

    /// This computer: Docker reads the verified file on stdin without reopening the path.
    async fn load_local(&self, endpoint: &str, file: File, cancel: &AtomicBool, job: &mut ImageImportJob) -> Result<Outcome> {
        if cancel.load(Ordering::SeqCst) {
            return Ok(Outcome::Cancelled);
        }
        job.phase = "loading".into();
        self.emit(job);
        let run = crate::computer::run_docker_at(endpoint, &["load"], LOAD_SECONDS, true, Some(file));
        let Some(result) = until_cancelled(run, cancel).await else {
            job.add_note("Cancelled while docker load was running. The Docker command was stopped, but Docker may already have loaded some images: refresh the list.");
            return Ok(Outcome::Cancelled);
        };
        let out = result.map_err(|e| Error::Other(clean_message(&e.to_string())))?;
        job.loaded = parse_loaded(&out);
        Ok(Outcome::Done)
    }
}

enum DockerProbe {
    Root(String, Option<Fs>),
    Unknown,
    Elsewhere(String),
}

/// The result of `fut`, or `None` as soon as `cancel` is set (the future is dropped).
async fn until_cancelled<F: Future>(fut: F, cancel: &AtomicBool) -> Option<F::Output> {
    until_cancelled_after(fut, cancel, Duration::ZERO).await
}

/// Like [`until_cancelled`], but a future that checks the flag itself gets `grace` to finish on
/// its own after the flag is set, so it is only dropped (abandoned mid-way) when it is stuck.
async fn until_cancelled_after<F: Future>(fut: F, cancel: &AtomicBool, grace: Duration) -> Option<F::Output> {
    tokio::pin!(fut);
    loop {
        tokio::select! {
            r = &mut fut => return Some(r),
            _ = tokio::time::sleep(Duration::from_millis(150)) => {
                if cancel.load(Ordering::SeqCst) {
                    return tokio::time::timeout(grace, &mut fut).await.ok();
                }
            }
        }
    }
}

/// `/var/tmp` (disk-backed, unlike `/tmp` which can be tmpfs) when it is writable, else `$HOME`;
/// with the filesystem the folder is on (`None` when `df` did not answer).
async fn probe_upload_dir(h: &SshHandle) -> Result<(String, Option<Fs>)> {
    let script = format!("d={DEFAULT_UPLOAD_DIR}; if [ ! -d \"$d\" ] || [ ! -w \"$d\" ]; then d=\"$HOME\"; fi; printf '{DIR_MARK}%s\\n' \"$d\"; df -Pk \"$d\" 2>&1");
    let out = exec(h, &script, Duration::from_secs(20)).await?;
    if out.exit.is_none() {
        return Err(Error::Ssh("connection lost while checking upload space".into()));
    }
    parse_upload_probe(&out.stdout)
}

/// Optional SSH fixture exercise. The supplied archive should be large enough to interrupt and
/// contain a named image. The Docker daemon on the disposable SSH host will retain that image.
#[cfg(test)]
pub(crate) async fn exercise_interrupted_import(core: &crate::Core, host_id: &str, archive: &str) {
    let imports = &core.image_imports;
    let started = Instant::now();
    let interrupt = std::env::var_os("ROOKERY_TEST_DOCKER_TIMING").is_none();
    let preview = imports.inspect(host_id, archive).await.unwrap();
    assert!(!preview.info.tags.is_empty(), "supply a tagged Docker save archive");
    let preflight = imports.preflight(host_id, &preview.id).await.unwrap();
    assert!(preflight.space.problem.is_none(), "{:?}", preflight.space.problem);
    assert!(
        !preflight.images.iter().any(|image| preview.info.tags.contains(&image.reference)),
        "use fresh test tags so the fixture cannot replace an existing image"
    );

    let preflight_elapsed = started.elapsed();
    let mut events = core.subscribe_events();
    let id = imports.start(ImageImportRequest { host_id: host_id.into(), preview_id: preview.id }).unwrap();
    let mut interrupted = false;
    let mut paused = false;
    let mut resumed = false;
    let finished = tokio::time::timeout(Duration::from_secs(300), async {
        loop {
            let CoreEvent::ImageImport { job } = events.recv().await.unwrap() else { continue };
            if job.id != id {
                continue;
            }
            if job.state != "running" {
                break job;
            }
            if interrupt && !interrupted && job.phase == "uploading" && job.bytes > 0 && job.bytes < job.total {
                interrupted = true;
                core.connections.close(host_id).await;
            } else if job.phase == "paused" {
                paused = true;
                core.connections.acquire(host_id).await.unwrap();
            } else if paused && job.phase == "uploading" && job.bytes > 0 {
                resumed = true;
            }
        }
    }).await.expect("interrupted import did not finish");
    if interrupt {
        assert!(interrupted && paused && resumed, "expected to resume from partial progress");
        eprintln!("Verified interrupted Docker import resumed and loaded");
    } else {
        eprintln!("Verified Docker import timing: preflight {preflight_elapsed:?}, total {:?}", started.elapsed());
    }
    assert_eq!(finished.state, "done", "{:?}", finished.error);
    let inventory = crate::images::list(&core.connections, &core.sudo, host_id).await.unwrap();
    assert!(preview.info.tags.iter().all(|tag| inventory.iter().any(|image| &image.reference == tag)));

    if interrupt && std::env::var_os("ROOKERY_TEST_DOCKER_DELAYED_LOAD").is_some() {
        let retry = imports.inspect(host_id, archive).await.unwrap();
        let space = imports.preflight(host_id, &retry.id).await.unwrap().space;
        let id = imports.start(ImageImportRequest { host_id: host_id.into(), preview_id: retry.id }).unwrap();
        let finished = tokio::time::timeout(Duration::from_secs(90), async {
            loop {
                let CoreEvent::ImageImport { job } = events.recv().await.unwrap() else { continue };
                if job.id != id { continue; }
                if job.state != "running" { break job; }
                if job.phase == "loading" { imports.cancel(&job.id); }
            }
        }).await.expect("stop waiting should return an unconfirmed result");
        assert_eq!(finished.state, "unknown", "{:?}", finished.error);
        assert!(finished.note.unwrap().contains("The archive remains at"));
        let dir = space.upload_dir.as_deref().unwrap_or(DEFAULT_UPLOAD_DIR);
        let extension = if retry.info.gzip { ".gz" } else { "" };
        let path = format!("{dir}/rookery-import-{id}.tar{extension}");
        let conn = core.sftp.conn(host_id).await.unwrap();
        assert!(conn.s.symlink_metadata(path).await.unwrap().is_regular());
        drop(conn);

        let preview = imports.inspect(host_id, archive).await.unwrap();
        imports.preflight(host_id, &preview.id).await.unwrap();
        let id = imports.start(ImageImportRequest { host_id: host_id.into(), preview_id: preview.id }).unwrap();
        let mut lost_connection = false;
        let finished = tokio::time::timeout(Duration::from_secs(90), async {
            loop {
                let CoreEvent::ImageImport { job } = events.recv().await.unwrap() else { continue };
                if job.id != id { continue; }
                if job.state != "running" { break job; }
                if job.phase == "loading" && !lost_connection {
                    lost_connection = true;
                    core.connections.close(host_id).await;
                    core.connections.acquire(host_id).await.unwrap();
                }
            }
        }).await.expect("an interrupted load should reconcile after reconnect");
        assert!(lost_connection);
        assert_eq!(finished.state, "unknown", "{:?}", finished.error);
        assert!(finished.note.unwrap().contains("The archive remains at"));
    }
    core.sftp.close(host_id).await;
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    mod live;
    #[cfg(unix)]
    mod local;
    mod recovery;
    use super::*;
    use std::io::Write;

    // ---- tiny tar writer: full control over names, types and sizes

    fn header(name: &str, size: u64, kind: u8, link: &str) -> [u8; 512] {
        let mut h = [0u8; 512];
        h[..name.len()].copy_from_slice(name.as_bytes());
        h[100..107].copy_from_slice(b"0000644");
        h[108..115].copy_from_slice(b"0000000");
        h[116..123].copy_from_slice(b"0000000");
        h[124..135].copy_from_slice(format!("{size:011o}").as_bytes());
        h[136..147].copy_from_slice(b"00000000000");
        h[148..156].copy_from_slice(b"        ");
        h[156] = kind;
        h[157..157 + link.len()].copy_from_slice(link.as_bytes());
        h[257..263].copy_from_slice(b"ustar\0");
        h[263..265].copy_from_slice(b"00");
        let sum: u32 = h.iter().map(|b| *b as u32).sum();
        h[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
        h
    }

    fn file(out: &mut Vec<u8>, name: &str, data: &[u8]) {
        out.extend_from_slice(&header(name, data.len() as u64, b'0', ""));
        out.extend_from_slice(data);
        out.resize(out.len().div_ceil(512) * 512, 0);
    }

    fn finish(mut out: Vec<u8>) -> Vec<u8> {
        out.extend_from_slice(&[0u8; 1024]);
        out
    }

    fn docker_tar(tags: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        file(&mut out, "blobs/sha256/layer1", &[7u8; 3000]);
        let tags: Vec<String> = tags.iter().map(|t| format!("\"{t}\"")).collect();
        let manifest = format!("[{{\"Config\":\"blobs/sha256/abc\",\"RepoTags\":[{}],\"Layers\":[\"blobs/sha256/layer1\"]}}]", tags.join(","));
        file(&mut out, "manifest.json", manifest.as_bytes());
        finish(out)
    }

    fn write_tmp(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        p
    }

    fn gz(data: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
        e.write_all(data).unwrap();
        e.finish().unwrap()
    }

    fn msg(r: Result<ImageArchiveInfo>) -> String {
        r.unwrap_err().to_string()
    }

    // ---- inspection

    #[test]
    fn reads_tags_and_sizes_of_a_docker_save_file() {
        let dir = tempfile::tempdir().unwrap();
        let tar = docker_tar(&["myapp:latest", "myapp:1.2", "registry.local:5000/team/api:v3"]);
        let p = write_tmp(dir.path(), "a.tar", &tar);
        let info = inspect_archive(&p).unwrap();
        assert_eq!(info.tags, vec!["myapp:latest", "myapp:1.2", "registry.local:5000/team/api:v3"]);
        assert_eq!(info.file_bytes, tar.len() as u64);
        assert_eq!(info.tar_bytes, tar.len() as u64);
        assert!(!info.gzip);
    }

    #[test]
    fn untagged_images_have_no_tags() {
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        file(&mut out, "manifest.json", br#"[{"Config":"x.json","RepoTags":null,"Layers":[]}]"#);
        let p = write_tmp(dir.path(), "u.tar", &finish(out));
        assert!(inspect_archive(&p).unwrap().tags.is_empty());
        let p = write_tmp(dir.path(), "v.tar", &docker_tar(&[]));
        assert!(inspect_archive(&p).unwrap().tags.is_empty());
    }

    #[test]
    fn gzip_is_found_by_its_first_bytes_not_its_name() {
        let dir = tempfile::tempdir().unwrap();
        let tar = docker_tar(&["web:1"]);
        let zipped = gz(&tar);
        // a gzip file called .tar, and a plain tar called .tar.gz
        let a = inspect_archive(&write_tmp(dir.path(), "looks-plain.tar", &zipped)).unwrap();
        assert!(a.gzip);
        assert_eq!(a.tags, vec!["web:1"]);
        assert_eq!(a.file_bytes, zipped.len() as u64);
        assert_eq!(a.tar_bytes, tar.len() as u64, "unpacked size is counted while streaming");
        assert!(a.file_bytes < a.tar_bytes);
        let b = inspect_archive(&write_tmp(dir.path(), "looks-zipped.tar.gz", &tar)).unwrap();
        assert!(!b.gzip);
        assert_eq!(b.tar_bytes, tar.len() as u64);
    }

    #[test]
    fn unpacked_size_includes_padding_after_the_end_marker() {
        let dir = tempfile::tempdir().unwrap();
        let mut tar = docker_tar(&["a:1"]);
        tar.resize(10240, 0); // tar pads to 10 KiB records
        let info = inspect_archive(&write_tmp(dir.path(), "p.tar", &gz(&tar))).unwrap();
        assert_eq!(info.tar_bytes, 10240);
    }

    #[test]
    fn oci_layout_uses_full_names_from_annotations() {
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        file(&mut out, "oci-layout", br#"{"imageLayoutVersion":"1.0.0"}"#);
        let index = r#"{"schemaVersion":2,"manifests":[
            {"digest":"sha256:1","annotations":{"io.containerd.image.name":"docker.io/library/nginx:latest","org.opencontainers.image.ref.name":"latest"}},
            {"digest":"sha256:2","annotations":{"io.containerd.image.name":"docker.io/acme/web:2","org.opencontainers.image.ref.name":"2"}},
            {"digest":"sha256:3","annotations":{"org.opencontainers.image.ref.name":"ghcr.io/acme/tool:9"}},
            {"digest":"sha256:4","annotations":{"org.opencontainers.image.ref.name":"only-a-tag"}},
            {"digest":"sha256:5"}]}"#;
        file(&mut out, "index.json", index.as_bytes());
        let p = write_tmp(dir.path(), "oci.tar", &finish(out));
        assert_eq!(inspect_archive(&p).unwrap().tags, vec!["nginx:latest", "acme/web:2", "ghcr.io/acme/tool:9"]);
    }

    #[test]
    fn manifest_and_index_together_do_not_repeat_names() {
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        file(&mut out, "manifest.json", br#"[{"RepoTags":["nginx:latest"]}]"#);
        file(&mut out, "index.json", br#"{"manifests":[{"annotations":{"io.containerd.image.name":"docker.io/library/nginx:latest"}}]}"#);
        let p = write_tmp(dir.path(), "both.tar", &finish(out));
        assert_eq!(inspect_archive(&p).unwrap().tags, vec!["nginx:latest"]);
    }

    #[test]
    fn not_a_tar_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            ("text.tar", b"hello, this is not an archive at all\n".repeat(100)),
            ("empty.tar", Vec::new()),
            ("zeros.tar", vec![0u8; 4096]),
            ("zip.tar", b"PK\x03\x04garbage".repeat(200)),
        ] {
            assert_eq!(msg(inspect_archive(&write_tmp(dir.path(), name, &bytes))), NOT_DOCKER, "{name}");
        }
        // gzip around something that is not a tar
        assert_eq!(msg(inspect_archive(&write_tmp(dir.path(), "t.tgz", &gz(&b"plain text".repeat(500))))), NOT_DOCKER);
        // a folder and a missing file
        assert!(inspect_archive(dir.path()).is_err());
        assert!(inspect_archive(&dir.path().join("missing.tar")).is_err());
    }

    #[test]
    fn a_tar_without_a_manifest_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        file(&mut out, "etc/passwd", b"root:x:0:0\n");
        file(&mut out, "nested/manifest.json", b"[]");
        let p = write_tmp(dir.path(), "plain.tar", &finish(out));
        assert_eq!(msg(inspect_archive(&p)), NOT_DOCKER);
    }

    #[test]
    fn a_huge_manifest_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        // The header claims 5 MB but the file ends: refused from the header alone.
        let mut out = Vec::new();
        out.extend_from_slice(&header("manifest.json", 5 * MIB, b'0', ""));
        let p = write_tmp(dir.path(), "huge.tar", &out);
        let m = msg(inspect_archive(&p));
        assert!(m.contains("larger than 4 MB"), "{m}");
        // 5 MB of real data behind it
        let mut out = Vec::new();
        file(&mut out, "index.json", &vec![b' '; (5 * MIB) as usize]);
        let p = write_tmp(dir.path(), "huge2.tar", &finish(out));
        assert!(msg(inspect_archive(&p)).contains("larger than 4 MB"));
    }

    #[test]
    fn a_garbage_manifest_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        for (i, body) in ["not json {{{", "{\"a\":1}", "\"just a string\"", "[]"].iter().enumerate() {
            let mut out = Vec::new();
            file(&mut out, "manifest.json", body.as_bytes());
            let p = write_tmp(dir.path(), &format!("g{i}.tar"), &finish(out));
            let m = msg(inspect_archive(&p));
            assert!(m.contains("damaged") || m.contains("no images"), "{body}: {m}");
        }
        // a good index rescues a bad manifest
        let mut out = Vec::new();
        file(&mut out, "manifest.json", b"nope");
        file(&mut out, "index.json", br#"{"manifests":[{"annotations":{"io.containerd.image.name":"a/b:1"}}]}"#);
        assert_eq!(inspect_archive(&write_tmp(dir.path(), "mix.tar", &finish(out))).unwrap().tags, vec!["a/b:1"]);
    }

    #[test]
    fn path_traversal_names_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        for bad in ["../evil", "a/../../evil", "/etc/passwd", "..\\evil", "C:/x", "ok/..", "\\\\server\\share"] {
            let mut out = Vec::new();
            file(&mut out, bad, b"x");
            file(&mut out, "manifest.json", br#"[{"RepoTags":["a:1"]}]"#);
            let p = write_tmp(dir.path(), "t.tar", &finish(out));
            let m = msg(inspect_archive(&p));
            assert!(m.contains("unsafe path"), "{bad}: {m}");
        }
        // ...but dots inside names and "./" prefixes are fine, and so are old-style link targets
        let mut out = Vec::new();
        file(&mut out, "./blobs/a..b/c.json", b"x");
        out.extend_from_slice(&header("abc/layer.tar", 0, b'2', "../def/layer.tar"));
        file(&mut out, "./manifest.json", br#"[{"RepoTags":["a:1"]}]"#);
        let p = write_tmp(dir.path(), "ok.tar", &finish(out));
        assert_eq!(inspect_archive(&p).unwrap().tags, vec!["a:1"]);
    }

    #[test]
    fn a_cut_off_file_is_reported_as_damaged() {
        let dir = tempfile::tempdir().unwrap();
        let mut tar = docker_tar(&["a:1"]);
        tar.truncate(1000); // inside the first entry's data
        let m = msg(inspect_archive(&write_tmp(dir.path(), "cut.tar", &tar)));
        assert!(m.contains("damaged or incomplete"), "{m}");
        let zipped = gz(&docker_tar(&["a:1"]));
        let m = msg(inspect_archive(&write_tmp(dir.path(), "cut.tgz", &zipped[..zipped.len() / 2])));
        assert!(m.contains("damaged or incomplete") || m == NOT_DOCKER, "{m}");
    }

    #[test]
    fn names_are_normalised_like_docker_image_ls() {
        assert_eq!(normalize_ref("docker.io/library/nginx:latest").as_deref(), Some("nginx:latest"));
        assert_eq!(normalize_ref("index.docker.io/library/nginx:1").as_deref(), Some("nginx:1"));
        assert_eq!(normalize_ref("docker.io/acme/web:2").as_deref(), Some("acme/web:2"));
        assert_eq!(normalize_ref("library/nginx:1").as_deref(), Some("nginx:1"));
        assert_eq!(normalize_ref("localhost:5000/app:1").as_deref(), Some("localhost:5000/app:1"));
        assert_eq!(normalize_ref("localhost:5000/app"), None, "a registry port is not a tag");
        assert_eq!(normalize_ref("latest"), None);
        assert_eq!(normalize_ref("nginx@sha256:abcd"), None);
        assert_eq!(normalize_ref("nginx:"), None);
        assert_eq!(normalize_ref("bad name:1"), None);
        assert_eq!(normalize_ref(""), None);
    }

    // ---- free space

    const DF: &str = "Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sda1         41152812  12345678  26543210      32% /\n";

    #[test]
    fn parses_df() {
        let fs = parse_df(DF).unwrap();
        assert_eq!(fs, Fs { device: "/dev/sda1".into(), mount: "/".into(), free: 26_543_210 * 1024 });
        // names with spaces, long device names, a wrapped-looking header
        let odd = "Filesystem 1024-blocks Used Available Capacity Mounted on\nmap auto_home 100 40 60 40% /System/Volumes/Data/home\n";
        let fs = parse_df(odd).unwrap();
        assert_eq!((fs.device.as_str(), fs.mount.as_str(), fs.free), ("map auto_home", "/System/Volumes/Data/home", 60 * 1024));
        let tmp = "Filesystem 1024-blocks Used Available Capacity Mounted on\ntmpfs 2000 0 2000 0% /var/tmp\n";
        assert_eq!(parse_df(tmp).unwrap().mount, "/var/tmp");
        assert_eq!(parse_df("df: /nope: No such file or directory\n"), None);
        assert_eq!(parse_df(""), None);
        assert_eq!(parse_df("Filesystem 1024-blocks Used Available Capacity Mounted on\n"), None);
        assert_eq!(parse_df("Filesystem blocks\nshort line 5%\n"), None);
    }

    fn fs(device: &str, mount: &str, free_gb: u64) -> Fs {
        Fs { device: device.into(), mount: mount.into(), free: free_gb * 1_000_000_000 }
    }

    #[test]
    fn different_disks_are_checked_separately() {
        let up = fs("/dev/sda1", "/", 5);
        let dk = fs("/dev/sdb1", "/var/lib/docker", 25);
        // file 4 GB (needs 4.3 GB with margin), images 10 GB (peak: 2 x 10 + 0.5 = 20.5 GB)
        let r = decide_space(("/var/tmp", Some(&up)), DockerSide::Known("/var/lib/docker", Some(&dk)), 4_000_000_000, 10_000_000_000);
        assert!(r.problem.is_none(), "{:?}", r.problem);
        assert!(!r.shared_disk);
        assert_eq!(r.needed_upload, 4_000_000_000 + 256 * MIB);
        assert_eq!(r.needed_docker, 20_000_000_000 + 500_000_000);
        // upload folder too small
        let small = fs("/dev/sda1", "/", 3);
        let r = decide_space(("/var/tmp", Some(&small)), DockerSide::Known("/var/lib/docker", Some(&dk)), 4_000_000_000, 10_000_000_000);
        let p = r.problem.unwrap();
        assert!(p.contains("upload the file") && p.contains("/var/tmp") && p.contains("3.0 GB") && !p.contains("load the images"), "{p}");
        // docker folder too small
        let tiny = fs("/dev/sdb1", "/var/lib/docker", 8);
        let p = decide_space(("/var/tmp", Some(&up)), DockerSide::Known("/var/lib/docker", Some(&tiny)), 4_000_000_000, 10_000_000_000).problem.unwrap();
        assert!(p.contains("for Docker to load") && p.contains("8.0 GB") && p.contains("up to 20.5 GB at peak"), "{p}");
        // both
        let p = decide_space(("/var/tmp", Some(&small)), DockerSide::Known("/var/lib/docker", Some(&tiny)), 4_000_000_000, 10_000_000_000).problem.unwrap();
        assert!(p.contains("upload the file") && p.contains("for Docker to load"));
    }

    #[test]
    fn one_disk_needs_the_sum() {
        let root = fs("/dev/sda1", "/", 24);
        // 4.27 + 20.5 = 24.77 GB needed but 24 GB free
        let r = decide_space(("/var/tmp", Some(&root)), DockerSide::Known("/var/lib/docker", Some(&root)), 4_000_000_000, 10_000_000_000);
        assert!(r.shared_disk);
        let p = r.problem.unwrap();
        assert!(p.contains("same disk") && p.contains("24.0 GB free") && p.contains("up to 24.8 GB at peak"), "{p}");
        // each half alone would have fit
        assert!(decide_space(("/var/tmp", Some(&root)), DockerSide::Unknown, 4_000_000_000, 10_000_000_000).problem.is_none());
        let roomy = fs("/dev/sda1", "/", 26);
        assert!(decide_space(("/var/tmp", Some(&roomy)), DockerSide::Known("/var/lib/docker", Some(&roomy)), 4_000_000_000, 10_000_000_000).problem.is_none());
    }

    #[test]
    fn same_disk_rules() {
        assert!(same_disk(&fs("/dev/sda1", "/", 1), &fs("/dev/sda1", "/var/lib/docker", 1)), "bind mounts of one device");
        assert!(same_disk(&fs("tmpfs", "/var", 1), &fs("tmpfs", "/var", 1)));
        assert!(!same_disk(&fs("tmpfs", "/var/tmp", 1), &fs("tmpfs", "/run", 1)), "two tmpfs are two memory areas");
        assert!(!same_disk(&fs("/dev/sda1", "/", 1), &fs("/dev/sdb1", "/data", 1)));
        assert!(!same_disk(&fs("overlay", "/", 1), &fs("overlay", "/data", 1)));
        // ZFS-style datasets of one pool share their space
        assert!(same_disk(&fs("rpool/ROOT/ubuntu", "/", 1), &fs("rpool/var/lib/docker", "/var/lib/docker", 1)));
        assert!(!same_disk(&fs("rpool/ROOT", "/", 1), &fs("tank/data", "/data", 1)));
        assert!(!same_disk(&fs("server:/export/a", "/a", 1), &fs("other:/export/a", "/b", 1)));
    }

    #[test]
    fn unmeasurable_halves_warn_and_do_not_block() {
        let up = fs("/dev/sda1", "/", 50);
        let r = decide_space(("/var/tmp", Some(&up)), DockerSide::Unknown, 1_000_000_000, 3_000_000_000);
        assert!(r.problem.is_none());
        assert!(r.warning.unwrap().contains("Docker's data folder"));
        let r = decide_space(("/home/me", None), DockerSide::Known("/var/lib/docker", Some(&up)), 1_000_000_000, 3_000_000_000);
        assert!(r.problem.is_none() && r.warning.unwrap().contains("/home/me"));
        // what could be measured is still enforced
        let r = decide_space(("/home/me", None), DockerSide::Known("/var/lib/docker", Some(&fs("/dev/sdb1", "/var/lib/docker", 1))), 1_000_000_000, 3_000_000_000);
        assert!(r.problem.is_some() && r.warning.is_some());
        assert!(!ImportSpaceReport::unchecked().checked);
    }

    #[test]
    fn sizes_read_like_the_screen() {
        assert_eq!(human(999), "999 B");
        assert_eq!(human(1_500_000_000), "1.5 GB");
        assert_eq!(human(192_000_000), "192 MB");
        assert_eq!(human(0), "0 B");
    }

    // ---- docker load output

    #[test]
    fn parses_loaded_lines() {
        let out = "Loaded image: myapp:latest\nLoaded image: myapp:1.2\nLoaded image ID: sha256:0123456789abcdef\nLoaded image: myapp:latest\nsome warning\n";
        assert_eq!(parse_loaded(out), vec!["myapp:latest", "myapp:1.2", "sha256:0123456789abcdef"]);
        assert_eq!(parse_loaded("Loaded image:   \nnothing here"), Vec::<String>::new());
        assert!(parse_loaded("").is_empty());
    }

    // ---- job

    #[tokio::test]
    async fn requests_are_checked_before_anything_starts() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let imports = core.image_imports.clone();
        let host_id = crate::computer::ID;
        let path = write_tmp(dir.path(), "a.tar", &docker_tar(&["a:1"]));
        let path = path.to_str().unwrap();
        assert!(imports.inspect(host_id, "relative.tar").await.is_err());
        assert!(imports.inspect(host_id, dir.path().to_str().unwrap()).await.is_err());
        assert!(imports.inspect("nope", path).await.is_err(), "unknown server");
        let preview = imports.inspect(host_id, path).await.unwrap();
        let err = imports.start(ImageImportRequest { host_id: host_id.into(), preview_id: preview.id }).unwrap_err();
        assert!(err.to_string().contains("Check the destination"));
        assert!(!imports.has_running());
    }

    #[tokio::test]
    async fn a_preview_is_bound_to_its_server_environment_and_host_key() {
        use crate::model::{AuthKind, EnvLabel, Host, Identity};

        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let imports = &core.image_imports;
        let mut identity = core.db.save_identity(Identity {
            id: String::new(), name: "Fixture".into(), username: "deployer".into(),
            auth: AuthKind::Password, key_path: None, has_password: false, has_key: false,
            has_passphrase: false, has_sudo: false, updated_at: 0,
        }).unwrap();
        let mut host = core.db.save_host(Host {
            id: String::new(), group_id: None, name: "fixture".into(), address: "test.invalid".into(),
            port: 22, env_label: EnvLabel::Dev, tags: Vec::new(), identity_id: Some(identity.id.clone()), jump_host_id: None,
            theme: None, start_view: Default::default(), start_folder: None, auto_reconnect: false,
            keepalive_s: 30, terminal_mode: Default::default(), restore_terminals: true,
            log_session: false, refresh: Default::default(), sort: 0, created_at: 0, updated_at: 0,
        }).unwrap();
        let path = write_tmp(dir.path(), "a.tar", &docker_tar(&["a:1"]));
        let preview = imports.inspect(&host.id, path.to_str().unwrap()).await.unwrap();
        assert!(imports.preflight(crate::computer::ID, &preview.id).await.is_err());
        core.db.trust_host_key(&host.id, "ssh-ed25519", "replacement-key").unwrap();
        let error = imports.preflight(&host.id, &preview.id).await.unwrap_err();
        assert!(error.to_string().contains("destination changed"));
        let preview = imports.inspect(&host.id, path.to_str().unwrap()).await.unwrap();
        identity.username = "different-user".into();
        core.db.save_identity(identity).unwrap();
        let error = imports.preflight(&host.id, &preview.id).await.unwrap_err();
        assert!(error.to_string().contains("destination changed"));
        let preview = imports.inspect(&host.id, path.to_str().unwrap()).await.unwrap();
        host.env_label = EnvLabel::Prod;
        core.db.save_host(host.clone()).unwrap();
        let error = imports.preflight(&host.id, &preview.id).await.unwrap_err();
        assert!(error.to_string().contains("destination changed"));
        assert!(core.connections.all_info().is_empty());
    }

    #[tokio::test]
    async fn a_file_that_is_not_an_image_fails_before_preflight() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let path = write_tmp(dir.path(), "notes.tar", b"just some notes");
        let result = core.image_imports.inspect(crate::computer::ID, path.to_str().unwrap()).await;
        assert_eq!(result.unwrap_err().to_string(), NOT_DOCKER);
        assert!(core.image_imports.previews.lock().is_empty());
    }

    #[test]
    fn raw_fingerprint_includes_the_entire_gzip_archive() {
        let dir = tempfile::tempdir().unwrap();
        let tar = docker_tar(&["a:1"]);
        let mut bytes = gz(&tar[..512]);
        bytes.extend(gz(&tar[512..]));
        let p = write_tmp(dir.path(), "a.tar.gz", &bytes);
        let archive = inspect_and_hash(&p, None).unwrap();
        assert_eq!(archive.info.tags, ["a:1"]);
        assert_eq!(archive.info.file_bytes, bytes.len() as u64);
        assert_eq!(archive.info.tar_bytes, tar.len() as u64);
        assert_eq!(archive.hash, <[u8; 32]>::from(Sha256::digest(&bytes)));
    }

    #[test]
    fn replacement_checks_keep_preapproved_and_proven_equal_tags_only() {
        let expected = vec![
            ImageTagIds { tag: "old:1".into(), ids: Vec::new() },
            ImageTagIds { tag: "new:1".into(), ids: vec!["expected".into()] },
            ImageTagIds { tag: "conflict:1".into(), ids: vec!["expected".into()] },
        ];
        let approved = image_tags(&expected, [
            ("old:1".into(), "previous".into()),
            ("conflict:1".into(), "previous".into()),
        ]);
        let current = image_tags(&expected, [
            ("old:1".into(), "previous".into()),
            ("docker.io/library/new:1".into(), "expected".into()),
            ("conflict:1".into(), "different".into()),
        ]);
        assert_eq!(changed_replacements(&expected, &approved, &current), ["conflict:1"]);
        assert_eq!(proven_present(&expected, &current), ["new:1"]);
    }

    #[tokio::test]
    async fn one_import_per_server_at_a_time_and_cancel_flags_the_job() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let imports = core.image_imports.clone();
        let flag = Arc::new(AtomicBool::new(false));
        imports.jobs.lock().running.insert("j1".into(), (flag.clone(), crate::computer::ID.into()));
        let err = imports.start(ImageImportRequest {
            host_id: crate::computer::ID.into(), preview_id: "unused".into(),
        }).unwrap_err();
        assert!(err.to_string().contains("still running"));
        imports.cancel("j1");
        assert!(flag.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn until_cancelled_returns_the_result_or_none() {
        let flag = AtomicBool::new(false);
        assert_eq!(until_cancelled(async { 5 }, &flag).await, Some(5));
        flag.store(true, Ordering::SeqCst);
        assert_eq!(until_cancelled(std::future::pending::<u8>(), &flag).await, None);
    }

    #[test]
    fn import_status_recovers_active_jobs_and_requested_results_only() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let imports = &core.image_imports;
        let mut job = ImageImportJob {
            id: "live".into(), host_id: "h".into(), path: "p".into(), state: "running".into(),
            phase: "uploading".into(), retry_attempt: None, bytes: 0, total: 10,
            loaded: vec![], expected: vec![], error: None, note: None,
        };
        imports.emit(&job);
        job.phase = "paused".into();
        job.bytes = 5;
        imports.emit(&job);
        let active = imports.status(&[]);
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].phase, "paused");
        assert_eq!(active[0].bytes, 5);
        job.state = "done".into();
        for n in 0..105 {
            job.id = format!("old-{n}");
            imports.emit(&job);
        }
        assert_eq!(imports.status(&["old-0".into()]).len(), 1);
        job.id = "live".into();
        job.state = "unknown".into();
        job.note = Some("Archive remains at /tmp/file.tar".into());
        imports.emit(&job);
        assert!(imports.status(&[]).is_empty());
        let result = imports.status(&[job.id.clone()]);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].state, "unknown");
        assert_eq!(result[0].note, job.note);
    }

    #[test]
    fn job_notes_accumulate() {
        let mut j = ImageImportJob { id: "j".into(), host_id: "h".into(), path: "p".into(), state: "running".into(), phase: String::new(), retry_attempt: None, bytes: 0, total: 0, loaded: vec![], expected: vec![], error: None, note: None };
        j.add_note("One.");
        j.add_note("Two.");
        assert_eq!(j.note.as_deref(), Some("One. Two."));
    }


    // ---- hostile headers

    fn sha(b: &[u8]) -> String {
        format!("{:x}", Sha256::digest(b))
    }

    fn pax(k: &str, v: &str) -> Vec<u8> {
        let body = format!(" {k}={v}\n");
        let mut len = body.len() + 1;
        while len.to_string().len() + body.len() != len {
            len = len.to_string().len() + body.len();
        }
        format!("{len}{body}").into_bytes()
    }

    fn meta(out: &mut Vec<u8>, kind: u8, body: &[u8]) {
        out.extend_from_slice(&header("././@meta", body.len() as u64, kind, ""));
        out.extend_from_slice(body);
        out.resize(out.len().div_ceil(512) * 512, 0);
    }

    #[test]
    fn oversized_long_name_and_pax_entries_are_refused_unread() {
        let dir = tempfile::tempdir().unwrap();
        for kind in [b'L', b'x', b'K', b'g'] {
            // Only a header that claims 4 GB: the parser must not try to read that much.
            let mut out = header("././@meta", 4 << 30, kind, "").to_vec();
            out.extend_from_slice(&[b'a'; 1000]);
            let m = msg(inspect_archive(&write_tmp(dir.path(), "big.tar", &out)));
            assert!(m.contains("oversized header entry"), "{}: {m}", kind as char);
            // the same inside a gzip (the case that used to allocate gigabytes)
            let m = msg(inspect_archive(&write_tmp(dir.path(), "big.tgz", &gz(&out))));
            assert!(m.contains("oversized header entry"), "{}: {m}", kind as char);
        }
        // just under the limit is read normally
        let mut out = Vec::new();
        meta(&mut out, b'g', &vec![b'x'; 60_000]);
        file(&mut out, "manifest.json", br#"[{"RepoTags":["a:1"]}]"#);
        assert_eq!(inspect_archive(&write_tmp(dir.path(), "ok.tar", &finish(out))).unwrap().tags, vec!["a:1"]);
    }

    #[test]
    fn long_name_and_pax_headers_apply_to_the_next_entry() {
        let dir = tempfile::tempdir().unwrap();
        // GNU long name: the real name is manifest.json, the short one is a decoy
        let mut out = Vec::new();
        meta(&mut out, b'L', b"manifest.json\0");
        file(&mut out, "decoy", br#"[{"RepoTags":["long:1"]}]"#);
        assert_eq!(inspect_archive(&write_tmp(dir.path(), "l.tar", &finish(out))).unwrap().tags, vec!["long:1"]);
        // PAX path
        let mut out = Vec::new();
        meta(&mut out, b'x', &pax("path", "manifest.json"));
        file(&mut out, "decoy", br#"[{"RepoTags":["pax:1"]}]"#);
        assert_eq!(inspect_archive(&write_tmp(dir.path(), "x.tar", &finish(out))).unwrap().tags, vec!["pax:1"]);
        // PAX size beats the header size (layers over 8 GB are written that way)
        let mut out = Vec::new();
        meta(&mut out, b'x', &pax("size", "700"));
        out.extend_from_slice(&header("blobs/sha256/big", 0, b'0', ""));
        out.extend_from_slice(&[9u8; 700]);
        out.resize(out.len().div_ceil(512) * 512, 0);
        file(&mut out, "manifest.json", br#"[{"RepoTags":["after:1"]}]"#);
        assert_eq!(inspect_archive(&write_tmp(dir.path(), "s.tar", &finish(out))).unwrap().tags, vec!["after:1"]);
        // a path made unsafe through a long name is still refused
        let mut out = Vec::new();
        meta(&mut out, b'L', b"../../evil\0");
        file(&mut out, "x", b"1");
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "e.tar", &finish(out)))).contains("unsafe path"));
    }

    #[test]
    fn base_256_sizes_are_understood() {
        let mut h = header("blobs/sha256/huge", 0, b'0', "");
        h[124..136].copy_from_slice(&[0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10, 0]); // 4096
        let sum: u32 = h.iter().enumerate().map(|(i, b)| if (148..156).contains(&i) { 32 } else { *b as u32 }).sum();
        h[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
        assert_eq!(parse_header(&h).unwrap().size, 4096);
    }

    // ---- what Docker's loader would see

    #[test]
    fn a_repeated_manifest_or_index_is_refused_in_every_spelling() {
        let dir = tempfile::tempdir().unwrap();
        for (a, b) in [("manifest.json", "manifest.json"), ("manifest.json", "./manifest.json"), ("./index.json", "././index.json"), ("manifest.json", "manifest.json/")] {
            let mut out = Vec::new();
            file(&mut out, a, br#"[{"RepoTags":["shown:1"]}]"#);
            file(&mut out, b, br#"[{"RepoTags":["loaded:2"]}]"#);
            let m = msg(inspect_archive(&write_tmp(dir.path(), "dup.tar", &finish(out))));
            assert!(m.contains("more than once") || m.contains("not a regular file"), "{a} + {b}: {m}");
        }
    }

    #[test]
    fn a_manifest_that_is_a_link_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        for kind in [b'2', b'1', b'5'] {
            let mut out = Vec::new();
            file(&mut out, "real.json", br#"[{"RepoTags":["hidden:1"]}]"#);
            out.extend_from_slice(&header("manifest.json", 0, kind, "real.json"));
            let m = msg(inspect_archive(&write_tmp(dir.path(), "link.tar", &finish(out))));
            assert!(m.contains("not a regular file"), "{}: {m}", kind as char);
        }
        let mut out = Vec::new();
        out.extend_from_slice(&header("index.json", 0, b'2', "elsewhere.json"));
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "link2.tar", &finish(out)))).contains("not a regular file"));
    }

    #[test]
    fn too_many_names_are_refused_not_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let tags: Vec<String> = (0..=TAGS_MAX).map(|i| format!("\"app:{i}\"")).collect();
        let mut out = Vec::new();
        file(&mut out, "manifest.json", format!("[{{\"RepoTags\":[{}]}}]", tags.join(",")).as_bytes());
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "many.tar", &finish(out)))).contains("more than 1000"));
    }

    #[test]
    fn a_digest_after_the_tag_is_dropped() {
        assert_eq!(normalize_ref("nginx:1.25@sha256:abcd").as_deref(), Some("nginx:1.25"));
        assert_eq!(normalize_ref("docker.io/library/nginx:1@sha256:abcd").as_deref(), Some("nginx:1"));
        assert_eq!(normalize_ref("nginx@sha256:abcd"), None);
    }

    // ---- image ids proven by hashing

    #[test]
    fn classic_config_names_are_trusted_only_when_the_content_hashes_to_them() {
        let dir = tempfile::tempdir().unwrap();
        let config = br#"{"architecture":"amd64","os":"linux"}"#;
        let id = sha(config);
        // new-style path and old-style <id>.json both work
        for config_path in [format!("blobs/sha256/{id}"), format!("{id}.json")] {
            let mut out = Vec::new();
            file(&mut out, &config_path, config);
            file(&mut out, "manifest.json", format!("[{{\"Config\":\"{config_path}\",\"RepoTags\":[\"app:1\",\"app:latest\"],\"Layers\":[]}}]").as_bytes());
            let info = inspect_archive(&write_tmp(dir.path(), "c.tar", &finish(out))).unwrap();
            assert_eq!(info.tag_ids, vec![ImageTagIds { tag: "app:1".into(), ids: vec![id.clone()] }, ImageTagIds { tag: "app:latest".into(), ids: vec![id.clone()] }], "{config_path}");
        }
        // forged: the file is called after the id of some other image, but holds something else
        let victim = "a".repeat(64);
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{victim}"), config);
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{victim}\",\"RepoTags\":[\"app:1\"]}}]").as_bytes());
        let info = inspect_archive(&write_tmp(dir.path(), "forged.tar", &finish(out))).unwrap();
        assert_eq!(info.tags, vec!["app:1"]);
        assert!(info.tag_ids.is_empty(), "{:?}", info.tag_ids);
        // config missing from the archive, config named in a odd way, config appearing twice
        let mut out = Vec::new();
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{id}\",\"RepoTags\":[\"app:1\"]}}]").as_bytes());
        assert!(inspect_archive(&write_tmp(dir.path(), "missing.tar", &finish(out))).unwrap().tag_ids.is_empty());
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{id}"), config);
        file(&mut out, &format!("./blobs/sha256/{id}"), config);
        let m = format!("[{{\"Config\":\"blobs/sha256/{id}\",\"RepoTags\":[\"app:1\"]}}]");
        file(&mut out, "manifest.json", m.as_bytes());
        // ("./x" and "x" are the same path, so neither copy is trusted)
        let found = inspect_archive(&write_tmp(dir.path(), "twice.tar", &finish(out))).unwrap();
        assert!(found.tag_ids.is_empty());
    }

    #[test]
    fn oci_manifest_digests_are_trusted_only_when_the_blob_hashes_to_them() {
        let dir = tempfile::tempdir().unwrap();
        let blob = br#"{"schemaVersion":2,"config":{}}"#;
        let digest = sha(blob);
        let index = |d: &str| format!("{{\"manifests\":[{{\"digest\":\"sha256:{d}\",\"annotations\":{{\"io.containerd.image.name\":\"docker.io/library/web:2\"}}}}]}}");
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{digest}"), blob);
        file(&mut out, "index.json", index(&digest).as_bytes());
        let info = inspect_archive(&write_tmp(dir.path(), "o.tar", &finish(out))).unwrap();
        assert_eq!(info.tag_ids, vec![ImageTagIds { tag: "web:2".into(), ids: vec![digest.clone()] }]);
        // forged blob name
        let fake = "b".repeat(64);
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{fake}"), blob);
        file(&mut out, "index.json", index(&fake).as_bytes());
        assert!(inspect_archive(&write_tmp(dir.path(), "of.tar", &finish(out))).unwrap().tag_ids.is_empty());
        // classic and OCI lists for one name give both ids
        let config = br#"{"os":"linux"}"#;
        let tied = format!("{{\"schemaVersion\":2,\"config\":{{\"digest\":\"sha256:{}\"}}}}", sha(config));
        let tied_digest = sha(tied.as_bytes());
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{}", sha(config)), config);
        file(&mut out, &format!("blobs/sha256/{tied_digest}"), tied.as_bytes());
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{}\",\"RepoTags\":[\"web:2\"]}}]", sha(config)).as_bytes());
        file(&mut out, "index.json", index(&tied_digest).as_bytes());
        let info = inspect_archive(&write_tmp(dir.path(), "both.tar", &finish(out))).unwrap();
        assert_eq!(info.tag_ids[0].ids, vec![sha(config), tied_digest]);
        // the two lists name the tag but do not agree (the manifest's config is another one): no id is proven
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{}", sha(config)), config);
        file(&mut out, &format!("blobs/sha256/{digest}"), blob);
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{}\",\"RepoTags\":[\"web:2\"]}}]", sha(config)).as_bytes());
        file(&mut out, "index.json", index(&digest).as_bytes());
        let info = inspect_archive(&write_tmp(dir.path(), "apart.tar", &finish(out))).unwrap();
        assert_eq!(info.tags, vec!["web:2"]);
        assert!(info.tag_ids.is_empty(), "{:?}", info.tag_ids);
    }

    // ---- probes

    #[test]
    fn upload_probe_ignores_login_banners() {
        let out = "Welcome to Ubuntu\nLast login: today\nROOKERY-DIR:/var/tmp\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100 40 60 40% /\n";
        let (dir, fs) = parse_upload_probe(out).unwrap();
        assert_eq!(dir, "/var/tmp");
        assert_eq!(fs.unwrap().free, 60 * 1024);
        let (dir, fs) = parse_upload_probe("banner\nROOKERY-DIR:/home/me/\ndf: not found\n").unwrap();
        assert_eq!((dir.as_str(), fs), ("/home/me", None));
        assert!(parse_upload_probe("ROOKERY-DIR:\n").is_err());
        assert!(parse_upload_probe("ROOKERY-DIR:relative\n").is_err());
        assert!(parse_upload_probe("just a banner\n").is_err());
    }

    #[test]
    fn a_non_default_docker_is_recognised() {
        assert_eq!(parse_context_probe("banner\nROOKERY-CTX:default\nROOKERY-HOST:\n"), None);
        assert_eq!(parse_context_probe("ROOKERY-CTX:\nROOKERY-HOST:\n"), None);
        assert!(parse_context_probe("ROOKERY-CTX:prod\nROOKERY-HOST:\n").unwrap().contains("context “prod”"));
        assert!(parse_context_probe("ROOKERY-CTX:default\nROOKERY-HOST:tcp://10.0.0.5:2375\n").unwrap().contains("DOCKER_HOST=tcp://10.0.0.5:2375"));
        let r = decide_space(("/var/tmp", Some(&fs("/dev/sda1", "/", 50))), DockerSide::Elsewhere("DOCKER_HOST=tcp://x"), 1_000_000_000, 3_000_000_000);
        assert!(r.problem.is_none() && r.warning.unwrap().contains("DOCKER_HOST=tcp://x"));
    }

    #[test]
    fn the_home_folder_is_reported() {
        let up = fs("/dev/sda1", "/", 50);
        assert!(!decide_space(("/var/tmp", Some(&up)), DockerSide::Unknown, 1, 1).upload_in_home);
        assert!(decide_space(("/home/me", Some(&up)), DockerSide::Unknown, 1, 1).upload_in_home);
    }

    // ---- the job around a changed file, and shutdown

    #[tokio::test]
    async fn import_exit_admission_stays_closed_after_lock_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let imports = &core.image_imports;
        let host_id = crate::computer::ID;
        let path = write_tmp(dir.path(), "a.tar", &docker_tar(&["a:1"]));
        let path = path.to_str().unwrap();

        core.lock(false).await;
        let preview = imports.inspect(host_id, path).await.unwrap();
        imports.begin_exit();
        core.lock(false).await;

        assert!(matches!(imports.inspect(host_id, path).await, Err(Error::VaultLocked)));
        let error = imports.start(ImageImportRequest { host_id: host_id.into(), preview_id: preview.id }).unwrap_err();
        assert!(error.to_string().contains("no import can start"));
        assert!(!imports.has_running());
    }

    #[tokio::test]
    async fn a_file_that_changed_after_confirmation_is_not_imported() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let imports = core.image_imports.clone();
        let host_id = crate::computer::ID;
        let original = docker_tar(&["a:1"]);
        let changed = docker_tar(&["b:1"]);
        assert_eq!(original.len(), changed.len());
        let p = write_tmp(dir.path(), "a.tar", &original);
        let preview = imports.inspect(host_id, p.to_str().unwrap()).await.unwrap();
        imports.previews.lock().get_mut(&preview.id).unwrap().approval = Some(ImportApproval {
            inventory: TagInventory::new(),
            daemon: ApprovedDaemon::Local { endpoint: String::new(), id: String::new() },
        });
        std::fs::write(p, changed).unwrap();
        let mut rx = core.subscribe_events();
        imports.start(ImageImportRequest { host_id: host_id.into(), preview_id: preview.id.clone() }).unwrap();
        let last = loop {
            if let CoreEvent::ImageImport { job } = rx.recv().await.unwrap() {
                if job.state != "running" {
                    break job;
                }
            }
        };
        assert_eq!(last.state, "failed");
        assert_eq!(last.error.as_deref(), Some(CHANGED));
        assert!(!imports.previews.lock().contains_key(&preview.id), "the approval can run only once");
    }

    #[tokio::test]
    async fn import_wait_idle_wakes_all_waiters_after_last_cleanup_even_after_timeout() {
        use std::future::Future;
        use std::task::{Context, Waker};

        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::init(dir.path()).unwrap();
        let imports = &core.image_imports;
        let mut cx = Context::from_waker(Waker::noop());
        let limit = Duration::from_secs(60);
        assert!(std::pin::pin!(imports.wait_idle(limit)).as_mut().poll(&mut cx).is_ready());
        for id in ["first", "last"] {
            imports.jobs.lock().running.insert(id.into(), (Arc::new(AtomicBool::new(false)), id.into()));
        }
        imports.begin_shutdown();
        let started = Instant::now();
        imports.wait_idle(Duration::from_millis(10)).await;
        assert!(started.elapsed() >= Duration::from_millis(10));
        assert!(imports.has_running());

        let mut first = std::pin::pin!(imports.wait_idle(limit));
        let mut second = std::pin::pin!(imports.wait_idle(limit));
        assert!(first.as_mut().poll(&mut cx).is_pending());
        assert!(second.as_mut().poll(&mut cx).is_pending());
        let mut job = ImageImportJob {
            id: "first".into(), host_id: "h".into(), path: "p".into(), state: "cancelled".into(),
            phase: String::new(), retry_attempt: None, bytes: 0, total: 0,
            loaded: vec![], expected: vec![], error: None, note: None,
        };
        imports.complete_job(&job);
        assert!(first.as_mut().poll(&mut cx).is_pending());
        assert!(second.as_mut().poll(&mut cx).is_pending());
        job.id = "last".into();
        imports.complete_job(&job);
        assert!(first.as_mut().poll(&mut cx).is_ready());
        assert!(second.as_mut().poll(&mut cx).is_ready());
    }

    // ---- arithmetic on numbers from the file never panics or wraps

    #[test]
    fn huge_numbers_in_headers_are_refused_not_wrapped() {
        // PAX record length near u64::MAX
        assert!(parse_pax(b"18446744073709551615 path=x\n").is_empty());
        assert!(parse_pax(b"18446744073709551610 path=x\n").is_empty());
        assert!(parse_pax(b"99999999999999999999999 path=x\n").is_empty());
        assert_eq!(parse_pax(&pax("path", "a/b")), vec![("path".to_string(), "a/b".to_string())]);
        // The same inside a real file, followed by a good manifest
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        meta(&mut out, b'x', b"18446744073709551615 path=x\n");
        file(&mut out, "manifest.json", br#"[{"RepoTags":["a:1"]}]"#);
        assert!(inspect_archive(&write_tmp(dir.path(), "pax.tar", &finish(out))).is_ok());
        // entry size u64::MAX (base-256): size + padding overflows
        for name in ["layer.tar", "blobs/sha256/".to_string().as_str()] {
            let mut h = header(name, 0, b'0', "");
            h[124..136].copy_from_slice(&[0x80, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
            let sum: u32 = h.iter().enumerate().map(|(i, b)| if (148..156).contains(&i) { 32 } else { *b as u32 }).sum();
            h[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
            let m = msg(inspect_archive(&write_tmp(dir.path(), "max.tar", &h)));
            assert!(m.contains("impossible size"), "{name}: {m}");
        }
        // a PAX size of u64::MAX on a normal entry
        let mut out = Vec::new();
        meta(&mut out, b'x', &pax("size", "18446744073709551615"));
        file(&mut out, "layer.tar", b"x");
        let m = msg(inspect_archive(&write_tmp(dir.path(), "paxmax.tar", &finish(out))));
        assert!(m.contains("impossible size") || m.contains("damaged"), "{m}");
        // a size that is merely bigger than the file
        let mut out = Vec::new();
        out.extend_from_slice(&header("layer.tar", 1 << 32, b'0', ""));
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "short.tar", &out))).contains("damaged"));
    }

    // ---- names the way Go sees them

    #[test]
    fn manifest_names_are_cleaned_before_they_are_compared() {
        let dir = tempfile::tempdir().unwrap();
        for (a, b) in [("manifest.json", ".//manifest.json"), ("manifest.json", "manifest.json/."), ("./manifest.json", "a/../manifest.json"), ("index.json", ".//./index.json")] {
            let mut out = Vec::new();
            file(&mut out, a, br#"[{"RepoTags":["shown:1"]}]"#);
            file(&mut out, b, br#"[{"RepoTags":["loaded:2"]}]"#);
            let m = msg(inspect_archive(&write_tmp(dir.path(), "dup.tar", &finish(out))));
            assert!(m.contains("more than once") || m.contains("unsafe path"), "{a} + {b}: {m}");
        }
        // an odd spelling alone is the manifest
        let mut out = Vec::new();
        file(&mut out, ".//manifest.json", br#"[{"RepoTags":["only:1"]}]"#);
        assert_eq!(inspect_archive(&write_tmp(dir.path(), "odd.tar", &finish(out))).unwrap().tags, vec!["only:1"]);
        assert_eq!(clean_path(b"./a//b/./c/").unwrap(), "a/b/c");
        assert!(clean_path(b"a/../b").is_err());
    }

    #[test]
    fn conflicting_name_headers_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let good = br#"[{"RepoTags":["a:1"]}]"#;
        let cases: Vec<(&str, Vec<(u8, Vec<u8>)>)> = vec![
            ("long name + pax path", vec![(b'L', b"manifest.json\0".to_vec()), (b'x', pax("path", "decoy"))]),
            ("pax path + long name", vec![(b'x', pax("path", "decoy")), (b'L', b"manifest.json\0".to_vec())]),
            ("two pax", vec![(b'x', pax("mtime", "1")), (b'x', pax("path", "manifest.json"))]),
            ("two long names", vec![(b'L', b"a\0".to_vec()), (b'L', b"manifest.json\0".to_vec())]),
            ("two link names", vec![(b'K', b"a\0".to_vec()), (b'K', b"b\0".to_vec())]),
        ];
        for (what, metas) in cases {
            let mut out = Vec::new();
            for (k, body) in &metas {
                meta(&mut out, *k, body);
            }
            file(&mut out, "decoy", good);
            let m = msg(inspect_archive(&write_tmp(dir.path(), "c.tar", &finish(out))));
            assert!(m.contains("conflicting name headers"), "{what}: {m}");
        }
        // one of each kind, and headers for separate entries, are fine
        let mut out = Vec::new();
        meta(&mut out, b'x', &pax("mtime", "1"));
        meta(&mut out, b'K', b"t\0");
        file(&mut out, "other", b"1");
        meta(&mut out, b'x', &pax("path", "manifest.json"));
        file(&mut out, "decoy", good);
        assert_eq!(inspect_archive(&write_tmp(dir.path(), "fine.tar", &finish(out))).unwrap().tags, vec!["a:1"]);
    }

    #[test]
    fn a_repeated_digest_path_is_never_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let config = br#"{"os":"linux"}"#;
        let id = sha(config);
        let path = format!("blobs/sha256/{id}");
        let manifest = format!("[{{\"Config\":\"{path}\",\"RepoTags\":[\"app:1\"]}}]");
        let ids = |out: Vec<u8>| inspect_archive(&write_tmp(dir.path(), "r.tar", &finish(out))).unwrap().tag_ids;
        // control: once, it is proven
        let mut out = Vec::new();
        file(&mut out, &path, config);
        file(&mut out, "manifest.json", manifest.as_bytes());
        assert_eq!(ids(out).len(), 1);
        // again as a large file (too big to hash), as a link, in another spelling, after the manifest
        let big = vec![b'x'; (HASH_FILE_MAX + 10) as usize];
        let repeats: Vec<Box<dyn Fn(&mut Vec<u8>)>> = vec![
            Box::new(|o| file(o, &format!("blobs/sha256/{}", &sha(br#"{"os":"linux"}"#)), &vec![b'x'; (HASH_FILE_MAX + 10) as usize])),
            Box::new(|o| file(o, &format!("blobs/./sha256/{}", sha(br#"{"os":"linux"}"#)), br#"{"os":"linux"}"#)),
            Box::new(|o| file(o, &format!("./blobs//sha256/{}", sha(br#"{"os":"linux"}"#)), b"{}")),
        ];
        assert!(big.len() > 1);
        for (n, repeat) in repeats.iter().enumerate() {
            for before_manifest in [true, false] {
                let mut out = Vec::new();
                file(&mut out, &path, config);
                if before_manifest {
                    repeat(&mut out);
                }
                file(&mut out, "manifest.json", manifest.as_bytes());
                if !before_manifest {
                    repeat(&mut out);
                }
                assert!(ids(out).is_empty(), "repeat {n} (before manifest: {before_manifest})");
            }
        }
        // a link under a blob name is refused outright (see `links_are_only_for_layers`); an oversized file is just not proven
        let mut out = Vec::new();
        out.extend_from_slice(&header(&path, 0, b'2', "elsewhere"));
        file(&mut out, "manifest.json", manifest.as_bytes());
        assert!(inspect_archive(&write_tmp(dir.path(), "l.tar", &finish(out))).is_err());
        let mut out = Vec::new();
        file(&mut out, &path, &big);
        file(&mut out, "manifest.json", manifest.as_bytes());
        assert!(ids(out).is_empty());
    }

    // ---- two lists must not tell different stories

    #[test]
    fn a_tag_named_differently_by_the_two_lists_is_not_called_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let evil = br#"{"os":"linux","cmd":["/evil"]}"#;
        let real_config = br#"{"os":"linux","cmd":["/app"]}"#;
        // E: a real, public image manifest, whose config is the real config
        let e_manifest = format!("{{\"schemaVersion\":2,\"config\":{{\"digest\":\"sha256:{}\"}}}}", sha(real_config));
        let e = sha(e_manifest.as_bytes());
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{}", sha(evil)), evil);
        file(&mut out, &format!("blobs/sha256/{}", sha(real_config)), real_config);
        file(&mut out, &format!("blobs/sha256/{e}"), e_manifest.as_bytes());
        // classic loader: app:1 becomes the evil config; the index claims the real image
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{}\",\"RepoTags\":[\"app:1\"]}}]", sha(evil)).as_bytes());
        file(&mut out, "index.json", format!("{{\"manifests\":[{{\"digest\":\"sha256:{e}\",\"annotations\":{{\"io.containerd.image.name\":\"docker.io/library/app:1\"}}}}]}}").as_bytes());
        let info = inspect_archive(&write_tmp(dir.path(), "forged.tar", &finish(out))).unwrap();
        assert_eq!(info.tags, vec!["app:1"]);
        assert!(info.tag_ids.is_empty(), "{:?}", info.tag_ids);
        // the same two lists, agreeing: proven, with both ids
        let honest = format!("[{{\"Config\":\"blobs/sha256/{}\",\"RepoTags\":[\"app:1\"]}}]", sha(real_config));
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{}", sha(real_config)), real_config);
        file(&mut out, &format!("blobs/sha256/{e}"), e_manifest.as_bytes());
        file(&mut out, "manifest.json", honest.as_bytes());
        file(&mut out, "index.json", format!("{{\"manifests\":[{{\"digest\":\"sha256:{e}\",\"annotations\":{{\"io.containerd.image.name\":\"docker.io/library/app:1\"}}}}]}}").as_bytes());
        let info = inspect_archive(&write_tmp(dir.path(), "honest.tar", &finish(out))).unwrap();
        assert_eq!(info.tag_ids, vec![ImageTagIds { tag: "app:1".into(), ids: vec![sha(real_config), e.clone()] }]);
        // a tag named twice in one list is not proven, whatever the pairings say
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{}", sha(real_config)), real_config);
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{c}\",\"RepoTags\":[\"app:1\"]}},{{\"Config\":\"blobs/sha256/{c}\",\"RepoTags\":[\"app:1\"]}}]", c = sha(real_config)).as_bytes());
        assert!(inspect_archive(&write_tmp(dir.path(), "twice.tar", &finish(out))).unwrap().tag_ids.is_empty());
    }

    // ---- links cannot redirect later entries

    fn link(out: &mut Vec<u8>, name: &str, target: &str) {
        out.extend_from_slice(&header(name, 0, b'2', target));
    }

    #[test]
    fn links_are_only_for_layers() {
        let dir = tempfile::tempdir().unwrap();
        let good = br#"[{"RepoTags":["shown:1"]}]"#;
        let evil = br#"[{"RepoTags":["loaded:2"]}]"#;
        // x -> . then x/manifest.json would overwrite the manifest we read
        let mut out = Vec::new();
        file(&mut out, "manifest.json", good);
        link(&mut out, "x", ".");
        file(&mut out, "x/manifest.json", evil);
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "x.tar", &finish(out)))).contains("link"));
        // b -> blobs then b/sha256/<E> replaces a verified config
        let config = br#"{"os":"linux"}"#;
        let e = sha(config);
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{e}"), config);
        link(&mut out, "b", "blobs");
        file(&mut out, &format!("b/sha256/{e}"), b"{}");
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{e}\",\"RepoTags\":[\"app:1\"]}}]").as_bytes());
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "b.tar", &finish(out)))).contains("link"));
        // hardlinks too
        let mut out = Vec::new();
        out.extend_from_slice(&header("y", 0, b'1', "manifest.json"));
        file(&mut out, "manifest.json", good);
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "h.tar", &finish(out)))).contains("link"));
    }

    #[test]
    fn entries_may_not_go_through_or_replace_links() {
        let dir = tempfile::tempdir().unwrap();
        let good = br#"[{"RepoTags":["a:1"]}]"#;
        // through a layer link
        let mut out = Vec::new();
        link(&mut out, "abc/layer.tar", "../def/layer.tar");
        file(&mut out, "abc/layer.tar/manifest.json", b"x");
        file(&mut out, "manifest.json", good);
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "t.tar", &finish(out)))).contains("goes through a link"));
        // a link in the place of a folder that already holds files
        let mut out = Vec::new();
        file(&mut out, "abc/layer.tar/manifest.json", b"x");
        link(&mut out, "abc/layer.tar", "../def/layer.tar");
        file(&mut out, "manifest.json", good);
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "p.tar", &finish(out)))).contains("place of a folder"));
        // a file with the name of a link
        let mut out = Vec::new();
        link(&mut out, "abc/layer.tar", "../def/layer.tar");
        file(&mut out, "abc/layer.tar", b"data");
        file(&mut out, "manifest.json", good);
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "n.tar", &finish(out)))).contains("repeats the name of a link"));
    }

    #[test]
    fn an_old_style_docker_save_still_passes() {
        let dir = tempfile::tempdir().unwrap();
        let (l1, l2) = ("1".repeat(64), "2".repeat(64));
        let config = br#"{"os":"linux"}"#;
        let mut out = Vec::new();
        for l in [&l1, &l2] {
            out.extend_from_slice(&header(&format!("{l}/"), 0, b'5', ""));
            file(&mut out, &format!("{l}/VERSION"), b"1.0");
            file(&mut out, &format!("{l}/json"), b"{}");
        }
        file(&mut out, &format!("{l1}/layer.tar"), &[5u8; 2000]);
        // the second image shares the first one's layer through a link
        link(&mut out, &format!("{l2}/layer.tar"), &format!("../{l1}/layer.tar"));
        file(&mut out, &format!("{}.json", sha(config)), config);
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"{}.json\",\"RepoTags\":[\"old:1\"],\"Layers\":[\"{l1}/layer.tar\",\"{l2}/layer.tar\"]}}]", sha(config)).as_bytes());
        file(&mut out, "repositories", format!("{{\"old\":{{\"1\":\"{l2}\"}}}}").as_bytes());
        let info = inspect_archive(&write_tmp(dir.path(), "old.tar", &finish(out))).unwrap();
        assert_eq!(info.tags, vec!["old:1"]);
        // `repositories` next to manifest.json does not cancel the proof of the config
        assert_eq!(info.tag_ids, vec![ImageTagIds { tag: "old:1".into(), ids: vec![sha(config)] }]);
        assert_eq!(info.unreadable_names, 0);
    }

    // ---- names that cannot be read are counted, not dropped

    #[test]
    fn old_export_formats_and_repository_names() {
        let dir = tempfile::tempdir().unwrap();
        // repositories without manifest.json: the legacy loader would apply its names
        let mut out = Vec::new();
        file(&mut out, "repositories", br#"{"app":{"v1":"abc"}}"#);
        file(&mut out, &format!("{}/layer.tar", "a".repeat(64)), b"x");
        let m = msg(inspect_archive(&write_tmp(dir.path(), "legacy.tar", &finish(out))));
        assert!(m.contains("old Docker export format"), "{m}");
        // with a manifest, tags that only `repositories` has are shown (and never proven)
        let mut out = Vec::new();
        file(&mut out, "manifest.json", br#"[{"RepoTags":["app:1"]}]"#);
        file(&mut out, "repositories", br#"{"app":{"1":"x","extra":"y"},"other/img":{"9":"z"}}"#);
        let info = inspect_archive(&write_tmp(dir.path(), "r.tar", &finish(out))).unwrap();
        assert_eq!(info.tags, vec!["app:1", "app:extra", "other/img:9"]);
        assert!(info.tag_ids.is_empty());
        // a damaged repositories file and a repeated one
        let mut out = Vec::new();
        file(&mut out, "manifest.json", br#"[{"RepoTags":["app:1"]}]"#);
        file(&mut out, "repositories", b"{{{");
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "d.tar", &finish(out)))).contains("repositories in this file is damaged"));
        let mut out = Vec::new();
        file(&mut out, "manifest.json", br#"[{"RepoTags":["app:1"]}]"#);
        file(&mut out, "repositories", b"{}");
        file(&mut out, "./repositories", b"{}");
        assert!(msg(inspect_archive(&write_tmp(dir.path(), "dd.tar", &finish(out)))).contains("more than once"));
    }

    #[test]
    fn unreadable_names_are_counted() {
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        file(&mut out, "manifest.json", br#"[{"RepoTags":["good:1","Bad Name:1","notag"]}]"#);
        file(&mut out, "index.json", br#"{"manifests":[
            {"annotations":{"org.opencontainers.image.ref.name":"app"}},
            {"annotations":{"io.containerd.image.name":"docker.io/library/web:2","org.opencontainers.image.ref.name":"2"}},
            {"annotations":{"org.opencontainers.image.ref.name":"latest"}},
            {"digest":"sha256:1"}]}"#);
        let info = inspect_archive(&write_tmp(dir.path(), "u.tar", &finish(out))).unwrap();
        assert_eq!(info.tags, vec!["good:1", "web:2"]);
        // "Bad Name:1", "notag", and the two descriptors whose only name is a bare tag; the "2" next to a full name is normal
        assert_eq!(info.unreadable_names, 4);
        let mut out = Vec::new();
        file(&mut out, "manifest.json", br#"[{"RepoTags":["good:1"]}]"#);
        assert_eq!(inspect_archive(&write_tmp(dir.path(), "z.tar", &finish(out))).unwrap().unreadable_names, 0);
    }

    #[test]
    fn a_modern_docker_save_with_repositories_is_proven() {
        let dir = tempfile::tempdir().unwrap();
        let config = br#"{"architecture":"amd64","os":"linux","rootfs":{}}"#;
        let id = sha(config);
        let layer = sha(b"layer");
        let mut out = Vec::new();
        out.extend_from_slice(&header("blobs/", 0, b'5', ""));
        out.extend_from_slice(&header("blobs/sha256/", 0, b'5', ""));
        file(&mut out, &format!("blobs/sha256/{layer}"), &[3u8; 3000]);
        file(&mut out, &format!("blobs/sha256/{id}"), config);
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{id}\",\"RepoTags\":[\"myapp:latest\"],\"Layers\":[\"blobs/sha256/{layer}\"]}}]").as_bytes());
        file(&mut out, "repositories", format!("{{\"myapp\":{{\"latest\":\"{layer}\"}}}}").as_bytes());
        let tar = finish(out);
        let info = inspect_archive(&write_tmp(dir.path(), "modern.tar", &tar)).unwrap();
        assert_eq!(info.tags, vec!["myapp:latest"]);
        assert_eq!(info.tag_ids, vec![ImageTagIds { tag: "myapp:latest".into(), ids: vec![id.clone()] }]);
        // a name only `repositories` has is shown but not proven
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{id}"), config);
        file(&mut out, "manifest.json", format!("[{{\"Config\":\"blobs/sha256/{id}\",\"RepoTags\":[\"myapp:latest\"]}}]").as_bytes());
        file(&mut out, "repositories", br#"{"myapp":{"latest":"x","hidden":"y"}}"#);
        let info = inspect_archive(&write_tmp(dir.path(), "extra.tar", &finish(out))).unwrap();
        assert_eq!(info.tags, vec!["myapp:latest", "myapp:hidden"]);
        assert_eq!(info.tag_ids.iter().map(|t| t.tag.as_str()).collect::<Vec<_>>(), vec!["myapp:latest"]);
        // index.json without manifest.json plus repositories: unknown which one the loader uses, so no proof
        let manifest_blob = format!("{{\"config\":{{\"digest\":\"sha256:{id}\"}}}}");
        let m = sha(manifest_blob.as_bytes());
        let mut out = Vec::new();
        file(&mut out, &format!("blobs/sha256/{m}"), manifest_blob.as_bytes());
        file(&mut out, "index.json", format!("{{\"manifests\":[{{\"digest\":\"sha256:{m}\",\"annotations\":{{\"io.containerd.image.name\":\"docker.io/library/myapp:latest\"}}}}]}}").as_bytes());
        file(&mut out, "repositories", br#"{"myapp":{"latest":"x"}}"#);
        let info = inspect_archive(&write_tmp(dir.path(), "ocirepo.tar", &finish(out))).unwrap();
        assert_eq!(info.tags, vec!["myapp:latest"]);
        assert!(info.tag_ids.is_empty());
    }
}
