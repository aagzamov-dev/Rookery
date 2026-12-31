//! Native Dashboard timer measurement. Uses a private page with no Rookery core.
use std::{fs, path::PathBuf, thread, time::Duration};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

fn main() {
    let dir = PathBuf::from(std::env::args_os().nth(1).expect("probe asset directory"));
    let js = fs::read(dir.join("dashboard.js")).unwrap();
    let css = fs::read(dir.join("dashboard.css")).unwrap();
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    thread::spawn(|| {
        thread::sleep(Duration::from_secs(110));
        eprintln!("Dashboard probe timed out");
        std::process::exit(1);
    });

    tauri::Builder::default()
        .register_uri_scheme_protocol("probe", move |_, request| {
            let (mime, data) = match request.uri().path() {
                "/dashboard.js" => ("text/javascript", js.as_slice()),
                "/dashboard.css" => ("text/css", css.as_slice()),
                _ => ("text/html", b"<!doctype html><link rel=stylesheet href=/dashboard.css><div id=root></div><script src=/dashboard.js></script>".as_slice()),
            };
            tauri::http::Response::builder()
                .header("Content-Type", mime)
                .body(data.to_vec())
                .unwrap()
        })
        .setup(|app| {
            let url = WebviewUrl::CustomProtocol("probe://localhost/".parse()?);
            let started = std::sync::atomic::AtomicBool::new(false);
            let window = WebviewWindowBuilder::new(app, "dashboard-probe", url)
                .inner_size(1200., 800.)
                .on_document_title_changed(move |window, title| {
                    if title == "dashboard-ready" && !started.swap(true, std::sync::atomic::Ordering::Relaxed) {
                        thread::spawn(move || {
                            // Keep time outside the WebView, which may suspend scripts when hidden.
                            thread::sleep(Duration::from_secs(36));
                            window.hide().unwrap();
                            thread::sleep(Duration::from_secs(36));
                            window.show().unwrap();
                            window.set_focus().unwrap();
                            thread::sleep(Duration::from_secs(4));
                            window.eval("window.finishProbe()").unwrap();
                        });
                    } else if title.starts_with("dashboard-result ") {
                        println!("{title}");
                        window.app_handle().exit(0);
                    }
                })
                .build()?;
            window.set_focus()?;
            Ok(())
        })
        .run(context)
        .expect("run native Dashboard probe");
}
