use super::*;
use crate::computer::{self, ID as HOST};
use crate::model::SubParams;
use std::io;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::process::Command;

fn checked_output(command: &mut Command) -> String {
    let output = command.output().unwrap();
    assert!(
        output.status.success(),
        "{command:?} exited with {}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn docker(endpoint: &str, args: &[&str]) -> String {
    checked_output(
        Command::new(computer::executable("docker"))
            .env_remove("DOCKER_CONTEXT")
            .env_remove("DOCKER_HOST")
            .env_remove("DOCKER_TLS_VERIFY")
            .env_remove("DOCKER_CERT_PATH")
            .args(["--host", endpoint])
            .args(args),
    )
}

fn isolated_daemon_dir() -> PathBuf {
    let dir = PathBuf::from(
        std::env::var_os("ROOKERY_TEST_DOCKER_DIR").expect("set the disposable daemon directory"),
    );
    assert!(dir.starts_with("/tmp"));
    let dir = dir.canonicalize().unwrap();
    assert!(dir.starts_with("/tmp") && dir != Path::new("/tmp"));
    dir
}

fn isolated_endpoint(dir: &Path) -> String {
    let home = dir.join("client");
    assert_eq!(std::env::var_os("HOME").as_deref(), Some(home.as_os_str()));
    assert_eq!(
        std::env::var_os("DOCKER_CONFIG").as_deref(),
        Some(home.join(".docker").as_os_str())
    );
    let socket = dir.join("docker.sock").canonicalize().unwrap();
    assert_eq!(socket, dir.join("docker.sock"));
    assert!(socket.metadata().unwrap().file_type().is_socket());
    let endpoint = computer::docker_endpoint();
    let endpoint_socket = endpoint.strip_prefix("unix://").unwrap();
    assert_eq!(Path::new(endpoint_socket).canonicalize().unwrap(), socket);
    assert_eq!(
        Path::new(docker(&endpoint, &["info", "--format", "{{.DockerRootDir}}"]).trim()),
        dir.join("data")
    );
    endpoint
}

fn fixture_rootfs(dir: &Path) -> PathBuf {
    let source = dir.join("sleeper.c");
    let sleeper = dir.join("sleeper");
    let rootfs = dir.join("rootfs.tar");
    std::fs::write(
        &source,
        "#include <unistd.h>\nint main(void) { sleep(60); return 0; }\n",
    )
    .unwrap();
    checked_output(
        Command::new("cc")
            .arg("-static")
            .arg("-o")
            .arg(&sleeper)
            .arg(&source),
    );
    std::fs::set_permissions(&sleeper, std::fs::Permissions::from_mode(0o755)).unwrap();
    checked_output(
        Command::new("tar")
            .arg("-cf")
            .arg(&rootfs)
            .arg("-C")
            .arg(dir)
            .arg("sleeper"),
    );
    rootfs
}

fn image_id(endpoint: &str, tag: &str) -> String {
    docker(endpoint, &["image", "inspect", "--format", "{{.Id}}", tag])
        .trim()
        .to_owned()
}

async fn confirm(core: &crate::Core, archive: &Path, tag: &str) -> (String, ImageImportPreflight) {
    let started = Instant::now();
    let preview = core
        .image_imports
        .inspect(HOST, archive.to_str().unwrap())
        .await
        .unwrap();
    let inspected = started.elapsed();
    assert_eq!(preview.info.tags, [tag]);
    assert_eq!(preview.info.tag_ids.len(), 1);
    assert_eq!(preview.info.tag_ids[0].tag, tag);
    assert!(!preview.info.tag_ids[0].ids.is_empty());
    let preflight = core
        .image_imports
        .preflight(HOST, &preview.id)
        .await
        .unwrap();
    assert!(preflight.space.problem.is_none());
    eprintln!(
        "Inspect: {inspected:?}, preflight: {:?}, archive: {} bytes",
        started.elapsed() - inspected,
        preview.info.file_bytes
    );
    (preview.id, preflight)
}

async fn import(core: &crate::Core, preview_id: String) -> ImageImportJob {
    let started = Instant::now();
    let mut events = core.subscribe_events();
    let id = core
        .image_imports
        .start(ImageImportRequest {
            host_id: HOST.into(),
            preview_id,
        })
        .unwrap();
    let job = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let CoreEvent::ImageImport { job } = events.recv().await.unwrap() {
                if job.id == id && job.state != "running" {
                    break job;
                }
            }
        }
    })
    .await
    .expect("Docker import did not reach a terminal state");
    eprintln!("Import {}: {:?}", job.state, started.elapsed());
    job
}

async fn verify_stats(core: &crate::Core, name: &str) {
    let mut events = core.subscribe_events();
    let started = Instant::now();
    let (list, _) = core
        .subscriptions
        .subscribe(HOST, "docker", SubParams::default())
        .await
        .unwrap();
    let (stats, _) = core
        .subscriptions
        .subscribe(HOST, "docker.stats", SubParams::default())
        .await
        .unwrap();
    let (container, sample, arrival) = tokio::time::timeout(Duration::from_secs(15), async {
        let mut container = None;
        let mut sample = None;
        loop {
            match events.recv().await.unwrap() {
                CoreEvent::DockerList {
                    host_id,
                    containers,
                    error,
                } if host_id == HOST => {
                    assert!(error.is_none(), "{error:?}");
                    container = containers.into_iter().find(|c| c.name == name);
                }
                CoreEvent::DockerStats { host_id, stats }
                    if host_id == HOST && sample.is_none() =>
                {
                    sample = stats
                        .into_iter()
                        .find(|s| s.name == name)
                        .map(|s| (s, started.elapsed()));
                }
                _ => {}
            }
            if let (Some(container), Some((sample, arrival))) = (&container, &sample) {
                break (container.clone(), sample.clone(), *arrival);
            }
        }
    })
    .await
    .expect("Rookery did not publish container inventory and stats");
    core.subscriptions.unsubscribe(&stats).await;
    core.subscriptions.unsubscribe(&list).await;
    assert_eq!(container.state, "running");
    assert_eq!(container.id.len(), 64);
    assert_eq!(sample.id.len(), 12);
    assert!(container.id.starts_with(&sample.id));
    assert!(sample.cpu_pct.is_finite() && sample.cpu_pct >= 0.0);
    assert!(sample.mem_pct.is_finite() && sample.mem_pct >= 0.0);
    assert!(sample.mem_usage.contains(" / "), "{}", sample.mem_usage);
    eprintln!(
        "First stats: {arrival:?}, {} -> {} ID characters, memory {}",
        container.id.len(),
        sample.id.len(),
        sample.mem_usage
    );
}

#[tokio::test]
#[ignore = "requires a disposable Linux Docker daemon, private client HOME, cc and tar"]
async fn local_docker_import_and_stats() {
    let dir = isolated_daemon_dir();
    let endpoint = isolated_endpoint(&dir);
    let fixture = tempfile::tempdir_in(&dir).unwrap();
    let core = crate::Core::init(fixture.path().join("profile")).unwrap();
    let rootfs = fixture_rootfs(fixture.path());
    let archive = fixture.path().join("image.tar");
    let repo = format!("rookery-live-{}", new_id());
    let target = format!("{repo}:target");
    let retained = format!("{repo}:retained");
    let replacement = format!("{repo}:replacement");
    docker(&endpoint, &["import", rootfs.to_str().unwrap(), &target]);
    let saved_id = image_id(&endpoint, &target);
    docker(
        &endpoint,
        &["save", "-o", archive.to_str().unwrap(), &target],
    );
    // Unset only the archive tag, keeping the image available under the retained tag.
    docker(&endpoint, &["tag", &target, &retained]);
    let untag = docker(&endpoint, &["image", "rm", "--no-prune", &target]);
    assert!(!untag.lines().any(|line| line.starts_with("Deleted:")));

    let (preview, preflight) = confirm(&core, &archive, &target).await;
    assert!(preflight
        .images
        .iter()
        .all(|image| image.reference != target));
    let fresh = import(&core, preview).await;
    assert_eq!(fresh.state, "done", "{:?}", fresh.error);
    assert_eq!(fresh.loaded, [target.as_str()]);
    assert_eq!(image_id(&endpoint, &target), saved_id);

    let (stale, _) = confirm(&core, &archive, &target).await;
    docker(
        &endpoint,
        &[
            "import",
            "--change",
            "LABEL org.rookery.fixture=alternate",
            rootfs.to_str().unwrap(),
            &replacement,
        ],
    );
    docker(&endpoint, &["tag", &replacement, &target]);
    let replacement_id = image_id(&endpoint, &target);
    assert_ne!(replacement_id, saved_id);
    let refused = import(&core, stale).await;
    assert_eq!(refused.state, "failed");
    assert!(refused.error.unwrap().contains("Docker tags changed"));
    assert_eq!(image_id(&endpoint, &target), replacement_id);

    let (preview, preflight) = confirm(&core, &archive, &target).await;
    assert!(preflight
        .images
        .iter()
        .any(|image| image.reference == target));
    let replaced = import(&core, preview).await;
    assert_eq!(replaced.state, "done", "{:?}", replaced.error);
    assert_eq!(image_id(&endpoint, &target), saved_id);

    // The sleeper's time limit and --rm also stop the fixture after an assertion failure.
    let id = docker(
        &endpoint,
        &[
            "run",
            "--rm",
            "--pull=never",
            "--network=none",
            "--cap-drop=ALL",
            "--detach",
            "--name",
            &repo,
            &target,
            "/sleeper",
        ],
    );
    let id = id.trim();
    assert!(id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    verify_stats(&core, &repo).await;
    docker(&endpoint, &["container", "rm", "--force", id]);
}

fn large_archive(dir: &Path, tag: &str, arch: &str) -> (PathBuf, String, String) {
    const PAYLOAD_BYTES: u64 = 128 * 1024 * 1024;
    let mut random = File::open("/dev/urandom").unwrap().take(PAYLOAD_BYTES);
    let mut payload = File::create(dir.join("payload")).unwrap();
    assert_eq!(io::copy(&mut random, &mut payload).unwrap(), PAYLOAD_BYTES);
    checked_output(
        Command::new("tar")
            .current_dir(dir)
            .args(["-cf", "layer.tar", "payload"]),
    );
    let mut hash = Sha256::new();
    io::copy(&mut File::open(dir.join("layer.tar")).unwrap(), &mut hash).unwrap();
    let diff_id = format!("sha256:{:x}", hash.finalize());
    let config = serde_json::json!({
        "architecture": arch,
        "os": "linux",
        "config": {},
        "rootfs": {"type": "layers", "diff_ids": [&diff_id]}
    })
    .to_string();
    let config_hash = sha(config.as_bytes());
    let config_name = format!("{config_hash}.json");
    std::fs::write(dir.join(&config_name), config).unwrap();
    let manifest = serde_json::json!([{
        "Config": config_name,
        "RepoTags": [tag],
        "Layers": ["layer.tar"]
    }]);
    std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
    checked_output(Command::new("tar").current_dir(dir).args([
        "-cf",
        "image.tar",
        "manifest.json",
        &config_name,
        "layer.tar",
    ]));
    (
        dir.join("image.tar"),
        format!("sha256:{config_hash}"),
        diff_id,
    )
}

#[tokio::test]
#[ignore = "requires a fresh disposable Linux Docker daemon on tmpfs, private client HOME and tar"]
async fn local_docker_large_cold_and_warm_import() {
    let dir = isolated_daemon_dir();
    let endpoint = isolated_endpoint(&dir);
    assert!(docker(&endpoint, &["image", "ls", "--all", "--quiet"])
        .trim()
        .is_empty());
    let arch = docker(&endpoint, &["version", "--format", "{{.Server.Arch}}"]);
    let fixture = tempfile::tempdir_in(&dir).unwrap();
    let core = crate::Core::init(fixture.path().join("profile")).unwrap();
    let repo = format!("rookery-large-{}", new_id());
    let target = format!("{repo}:target");
    let retained = format!("{repo}:retained");
    let (archive, expected_id, diff_id) = large_archive(fixture.path(), &target, arch.trim());

    for condition in ["cold", "warm"] {
        eprintln!("{condition} layer: {diff_id}");
        let (preview, preflight) = confirm(&core, &archive, &target).await;
        assert!(preflight
            .images
            .iter()
            .all(|image| image.reference != target));
        let loaded = import(&core, preview).await;
        assert_eq!(loaded.state, "done", "{:?}", loaded.error);
        assert_eq!(loaded.loaded, [target.as_str()]);
        assert_eq!(image_id(&endpoint, &target), expected_id);
        if condition == "cold" {
            docker(&endpoint, &["tag", &target, &retained]);
            let untag = docker(&endpoint, &["image", "rm", "--no-prune", &target]);
            assert!(!untag.lines().any(|line| line.starts_with("Deleted:")));
            assert_eq!(image_id(&endpoint, &retained), expected_id);
        }
    }
}
