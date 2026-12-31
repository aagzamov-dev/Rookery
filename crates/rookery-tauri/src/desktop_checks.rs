//! Run with scripts/test_linux_desktop.py and an isolated loopback OpenSSH server.
use super::*;
use rookery_core::model::{Host, Identity, KnownHost, TransferState};
use std::{fs, path::PathBuf, time::Duration};

fn fixture(count: usize) -> (Core, PathBuf) {
    let root = PathBuf::from(std::env::var_os("ROOKERY_NATIVE_TEST_DIR").unwrap());
    let config = fs::read_to_string(std::env::var_os("ROOKERY_LOOPBACK").unwrap()).unwrap();
    let mut fields = config.lines();
    let port: u16 = fields.next().unwrap().parse().unwrap();
    let password = fields.next().unwrap();
    let fingerprint = fields.next().unwrap();
    let core = Core::init(root.join("profile")).unwrap();
    core.vault.lock().create("test password").unwrap();
    let login: Identity = serde_json::from_value(serde_json::json!({
        "id":"fixture","name":"fixture","username":"fixture","auth":"password"
    }))
    .unwrap();
    core.db.save_identity(login.clone()).unwrap();
    core.vault
        .lock()
        .set(&login.secret_id("password"), password)
        .unwrap();
    for i in 0..count {
        let id = format!("host-{i}");
        let host: Host = serde_json::from_value(serde_json::json!({
            "id":id,"name":id,"address":"127.0.0.1","port":port,"identity_id":"fixture"
        }))
        .unwrap();
        core.db.save_host(host).unwrap();
        core.db
            .put_known_host(&KnownHost {
                host_id: id,
                key_type: "ssh-ed25519".into(),
                fingerprint: fingerprint.into(),
                first_seen: 1,
                last_seen: 1,
            })
            .unwrap();
    }
    (core, root)
}

// The fixture's ln wrapper holds the acknowledgement for three seconds after publication.
async fn start_publication(core: &Core, root: &std::path::Path) -> String {
    let name = format!("rookery-close-{}", rookery_core::new_id());
    let folder = root.join(&name);
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("data"), b"fixture").unwrap();
    let id = core
        .sftp
        .upload_dir("host-0", folder, "/tmp")
        .await
        .unwrap();
    let path = format!("/tmp/{name}/data");
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if core
                .sftp
                .read_small("host-0", &path, 128)
                .await
                .is_ok_and(|v| v == b"fixture")
            {
                break;
            }
            assert!(core.sftp.has_uploads(), "{:?}", core.sftp.transfer_status());
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert!(core.sftp.has_uploads());
    id
}

fn assert_published(core: &Core, id: &str) {
    assert!(!core.sftp.has_uploads());
    let transfer = core
        .sftp
        .transfer_status()
        .into_iter()
        .find(|item| item.id == id)
        .unwrap();
    assert_eq!(transfer.state, TransferState::Done);
}

#[test]
#[ignore = "requires a private desktop and delayed loopback OpenSSH fixture"]
fn close_while_publishing() {
    use tauri::RunEvent;
    let (core, root) = fixture(1);
    let mut context = tauri::generate_context!();
    let window = &mut context.config_mut().app.windows[0];
    window.visible = false;
    window.url = tauri::WebviewUrl::External("about:blank".parse().unwrap());
    let app = tauri::Builder::default()
        .any_thread()
        .manage(AppState {
            core: core.clone(),
            attachments: Mutex::default(),
        })
        .build(context)
        .unwrap();
    let id = tauri::async_runtime::block_on(async {
        let first = start_publication(&core, &root).await;
        core.lock(true).await;
        assert_published(&core, &first);
        core.vault.lock().unlock_master("test password").unwrap();
        start_publication(&core, &root).await
    });
    let mut exit = NativeExit::default();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let observed = requests.clone();
    let code = app.run_return(move |handle, event| match event {
        RunEvent::Ready => handle.get_webview_window("main").unwrap().close().unwrap(),
        RunEvent::ExitRequested { api, code, .. } => {
            observed.lock().push(code);
            exit.handle(handle, code, api);
            if code.is_none() {
                handle.exit(17);
            }
        }
        _ => {}
    });
    assert_eq!(code, 0);
    assert_eq!(*requests.lock(), [None, Some(17), Some(0)]);
    assert_published(&core, &id);
    assert!(tauri::async_runtime::block_on(core.sftp.upload_dir("host-0", root, "/tmp")).is_err());
}

mod performance {
    use super::*;
    use rookery_core::{
        model::{SubParams, TermOpen},
        CoreEvent,
    };
    use std::time::Instant;
    use tokio::sync::broadcast::Receiver;

    fn proc_value(file: &str, field: &str) -> u64 {
        let data = fs::read_to_string(file).unwrap();
        let value = data
            .lines()
            .find_map(|line| line.strip_prefix(field))
            .unwrap();
        value.split_whitespace().next().unwrap().parse().unwrap()
    }

    fn ticks() -> u64 {
        let stat = fs::read_to_string("/proc/self/stat").unwrap();
        // The command name in parentheses may contain whitespace.
        stat.rsplit_once(')')
            .unwrap()
            .1
            .split_whitespace()
            .skip(11)
            .take(2)
            .map(|v| v.parse::<u64>().unwrap())
            .sum()
    }

    fn rss() -> u64 {
        proc_value("/proc/self/status", "VmRSS:")
    }

    async fn open(core: &Core, i: usize) -> String {
        let mut rx = core.subscribe_events();
        let id = core
            .terminals
            .open(TermOpen {
                host_id: format!("host-{i}"),
                cols: 100,
                rows: 30,
                tmux_id: None,
                cwd: None,
                container: None,
                log: false,
            })
            .await
            .unwrap();
        core.terminals.ready(&id).unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match rx.recv().await.unwrap() {
                    CoreEvent::TermData { term_id, .. } if term_id == id => break,
                    CoreEvent::TermExit {
                        term_id, reason, ..
                    } if term_id == id => panic!("early exit: {reason:?}"),
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        id
    }

    async fn sample(rx: &mut Receiver<CoreEvent>, hosts: usize, polling: bool, hz: f64) {
        tokio::time::sleep(Duration::from_secs(1)).await;
        while !rx.is_empty() {
            rx.try_recv().unwrap();
        }
        let start = Instant::now();
        let cpu = ticks();
        let reads = proc_value("/proc/self/io", "rchar:");
        let (mut count, mut bytes, mut depth) = (0, 0, 0);
        let mut reporters = std::collections::HashSet::new();
        let end = tokio::time::Instant::now() + Duration::from_secs(5);
        while let Ok(event) = tokio::time::timeout_at(end, rx.recv()).await {
            let event = event.unwrap();
            depth = depth.max(rx.len() + 1);
            count += 1;
            bytes += serde_json::to_vec(&event).unwrap().len();
            match event {
                CoreEvent::Metrics { host_id, .. } => {
                    reporters.insert(host_id);
                }
                CoreEvent::CollectorError { message, .. } => panic!("{message}"),
                _ => {}
            }
        }
        let read = proc_value("/proc/self/io", "rchar:") - reads;
        let pct = (ticks() - cpu) as f64 * 100.0 / hz / start.elapsed().as_secs_f64();
        println!("hosts={hosts} polling={polling} cpu={pct:.2}% rss_kib={} rchar={read} events={count} json_bytes={bytes} peak_sample={depth}",rss());
        assert_eq!(reporters.len(), if polling { hosts } else { 0 });
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "requires isolated loopback OpenSSH and Linux procfs"]
    async fn baseline() {
        let hz = std::process::Command::new("getconf")
            .arg("CLK_TCK")
            .output()
            .unwrap();
        let hz = std::str::from_utf8(&hz.stdout)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let (core, _) = fixture(4);
        let mut rx = core.subscribe_events();
        for hosts in [1, 4] {
            for i in (if hosts == 1 { 0 } else { 1 })..hosts {
                open(&core, i).await;
            }
            sample(&mut rx, hosts, false, hz).await;
            let mut subs = Vec::new();
            for i in 0..hosts {
                let params = SubParams {
                    interval_ms: Some(1000),
                    ..Default::default()
                };
                subs.push(
                    core.subscriptions
                        .subscribe(&format!("host-{i}"), "metrics", params)
                        .await
                        .unwrap()
                        .0,
                );
            }
            sample(&mut rx, hosts, true, hz).await;
            for id in subs {
                core.subscriptions.unsubscribe(&id).await;
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        println!("before_churn_kib={}", rss());
        for _ in 0..30 {
            let id = open(&core, 0).await;
            core.terminals.close(&id).unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if matches!(rx.recv().await.unwrap(), CoreEvent::TermExit { term_id, .. } if term_id == id) {
                        break;
                    }
                }
            })
            .await
            .unwrap_or_else(|_| panic!("missing exit for terminal {id}"));
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(core.terminals.host_terminals("host-0").len(), 1);
        println!("after_churn_kib={}", rss());
        core.lock(true).await;
    }
}
