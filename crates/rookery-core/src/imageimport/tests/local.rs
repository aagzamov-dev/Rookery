use super::*;
use std::os::unix::fs::PermissionsExt;

const FIXTURE: &str = "ROOKERY_LOCAL_IMAGE_IMPORT_FIXTURE";

#[tokio::test]
async fn local_import_revalidates_confirmation_and_uses_verified_stdin() {
    // Restrict the fake Docker executable to this test subprocess. Other tests keep their PATH.
    if let Some(dir) = std::env::var_os(FIXTURE) {
        check_local_import(Path::new(&dir)).await;
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let docker = dir.path().join("docker");
    std::fs::write(
        &docker,
        br#"#!/bin/sh
set -eu
dir="$ROOKERY_LOCAL_IMAGE_IMPORT_FIXTURE"
test "$1" = --host
shift 2
printf '%s\n' "$1" >> "$dir/calls"
case "$1" in
    info)
        if [ -f "$dir/wait-for-cancel" ]; then
            exec /bin/sleep 30
        fi
        printf 'ROOKERY-DOCKER-ID:"%s"\n' "$(/bin/cat "$dir/daemon")"
        ;;
    image)
        case "$2" in
            ls)
                /bin/cat "$dir/images"
                if [ -f "$dir/next-daemon" ]; then
                    /bin/mv "$dir/next-daemon" "$dir/daemon"
                fi
                ;;
            inspect) exit 0 ;;
            *) exit 2 ;;
        esac
        ;;
    ps) exit 0 ;;
    load)
        shift
        if [ -f "$dir/replacement" ]; then
            /bin/mv "$dir/replacement" "$dir/archive.tar"
        fi
        if [ "$#" = 0 ]; then
            /bin/cat > "$dir/loaded"
        else
            test "$1" = -i
            /bin/cat "$2" > "$dir/loaded"
        fi
        printf 'Loaded image: a:1\n'
        ;;
    *) exit 2 ;;
esac
"#,
    )
    .unwrap();
    std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o700)).unwrap();
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "imageimport::tests::local::local_import_revalidates_confirmation_and_uses_verified_stdin"])
        .env(FIXTURE, dir.path())
        .env("HOME", dir.path())
        .env("PATH", dir.path())
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
}

async fn check_local_import(dir: &Path) {
    let core = crate::Core::init(dir.join("profile")).unwrap();
    let imports = &core.image_imports;
    let host = crate::computer::ID;
    let approved = docker_tar(&["a:1"]);
    let different = docker_tar(&["b:1"]);
    assert_eq!(approved.len(), different.len());
    let original_id = "a".repeat(64);
    let different_id = "b".repeat(64);
    let image_row = |id: &str, repo: &str, tag: &str| {
        format!("{{\"ID\":\"sha256:{id}\",\"Repository\":\"{repo}\",\"Tag\":\"{tag}\"}}\n")
    };

    for (scenario, expected_state, expected_error, expected_calls) in [
        (
            "tag changed",
            "failed",
            "Docker tags changed",
            "info\nimage\n",
        ),
        (
            "malformed inventory",
            "failed",
            "Could not verify Docker tags",
            "info\nimage\n",
        ),
        (
            "truncated ID",
            "failed",
            "Could not verify Docker tags",
            "info\nimage\n",
        ),
        (
            "daemon changed",
            "failed",
            "Docker daemon changed",
            "info\n",
        ),
        (
            "daemon changed during inventory",
            "failed",
            "Docker daemon changed",
            "info\nimage\ninfo\n",
        ),
        ("archive changed", "failed", CHANGED, ""),
        ("cancelled", "cancelled", "", "info\n"),
        ("path replaced", "done", "", "info\nimage\ninfo\nload\n"),
    ] {
        let path = write_tmp(dir, "archive.tar", &approved);
        write_tmp(dir, "daemon", b"original");
        write_tmp(dir, "images", image_row(&original_id, "a", "1").as_bytes());
        let preview = imports.inspect(host, path.to_str().unwrap()).await.unwrap();
        write_tmp(dir, "calls", b"");
        imports.preflight(host, &preview.id).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("calls")).unwrap(),
            "info\nimage\nimage\nps\ninfo\n"
        );
        write_tmp(dir, "calls", b"");
        match scenario {
            "tag changed" => {
                write_tmp(dir, "images", image_row(&different_id, "a", "1").as_bytes());
            }
            "malformed inventory" => {
                write_tmp(dir, "images", br#"{"ID":"malformed","Repository":"a"}"#);
            }
            "truncated ID" => {
                write_tmp(
                    dir,
                    "images",
                    image_row(&original_id[..12], "a", "1").as_bytes(),
                );
            }
            "daemon changed" => {
                write_tmp(dir, "daemon", b"different");
            }
            "daemon changed during inventory" => {
                write_tmp(dir, "next-daemon", b"different");
            }
            "archive changed" => {
                write_tmp(dir, "archive.tar", &different);
            }
            "cancelled" => {
                write_tmp(dir, "wait-for-cancel", b"");
            }
            "path replaced" => {
                write_tmp(dir, "replacement", &different);
                let valid = image_row(&original_id, "a", "1")
                    + &image_row(&different_id, "<none>", "<none>")
                    + &image_row(&different_id, "[::1]:5000/image", "1")
                    + &image_row(&different_id, &"a".repeat(250), "long-tag");
                write_tmp(dir, "images", valid.as_bytes());
            }
            _ => unreachable!(),
        }

        let mut events = core.subscribe_events();
        let id = imports
            .start(ImageImportRequest {
                host_id: host.into(),
                preview_id: preview.id,
            })
            .unwrap();
        if scenario == "cancelled" {
            tokio::time::timeout(Duration::from_secs(5), async {
                while std::fs::read(dir.join("calls")).unwrap().is_empty() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            imports.cancel(&id);
        }
        let terminal = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let CoreEvent::ImageImport { job } = events.recv().await.unwrap() {
                    if job.id == id && job.state != "running" {
                        break job;
                    }
                }
            }
        })
        .await
        .unwrap();

        assert_eq!(
            terminal.state, expected_state,
            "{scenario}: {:?}",
            terminal.error
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("calls")).unwrap(),
            expected_calls,
            "{scenario}"
        );
        if expected_state != "done" {
            if scenario == "cancelled" {
                assert!(terminal.error.is_none());
                std::fs::remove_file(dir.join("wait-for-cancel")).unwrap();
            } else {
                assert!(
                    terminal.error.unwrap().contains(expected_error),
                    "{scenario}"
                );
            }
            assert!(!dir.join("loaded").exists(), "{scenario}");
        } else {
            assert_eq!(terminal.loaded, ["a:1"]);
            assert_eq!(
                std::fs::read(dir.join("loaded")).unwrap(),
                approved,
                "{scenario}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), different, "{scenario}");
        }
    }
}
