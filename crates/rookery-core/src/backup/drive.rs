use super::*;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::{Client, RequestBuilder};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::time::timeout;
use url::Url;

const TOKEN: &str = "backup:google-refresh";
const AUTO: &str = "backup.drive.auto";
const RECEIPT: &str = "backup.drive.upload";
const SCOPE: &str = "https://www.googleapis.com/auth/drive.appdata";
const API: &str = "https://www.googleapis.com";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";

#[derive(Default)]
pub(super) struct Drive {
    busy: tokio::sync::Mutex<()>,
    cancel: tokio::sync::watch::Sender<()>,
    status: Mutex<DriveStatus>,
    // A copied profile can include a receipt, but never inherits this process's writer.
    writer: Mutex<Option<String>>,
    history_changed: AtomicBool,
    seen: Mutex<HashSet<String>>,
}

impl Drive {
    pub(super) fn status(&self, vault: &Vault, db: &Db) -> Result<DriveStatus> {
        let mut status = self.status.lock().clone();
        status.configured = client_id().is_some();
        status.connected = vault.has(TOKEN);
        status.auto = status.connected && db.get_setting::<bool>(AUTO)?.unwrap_or(false);
        Ok(status)
    }

    pub(super) fn sync_guard(&self) -> Result<tokio::sync::MutexGuard<'_, ()>> {
        self.busy
            .try_lock()
            .map_err(|_| Error::Other("Google Drive is busy. Try again shortly.".into()))
    }

    pub(super) fn invalidate(&self) {
        self.seen.lock().clear();
    }

    pub(super) fn history_changed(&self) {
        self.history_changed.store(true, Ordering::SeqCst);
        self.seen.lock().clear();
    }

    pub(super) fn cancel(&self) {
        self.cancel.send_replace(());
        self.invalidate();
    }
}

fn client_id() -> Option<String> {
    std::env::var("ROOKERY_GOOGLE_CLIENT_ID")
        .ok()
        .or_else(|| option_env!("ROOKERY_GOOGLE_CLIENT_ID").map(String::from))
        .filter(|id| id.ends_with(".apps.googleusercontent.com"))
}

fn client() -> Result<Client> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|_| Error::Other("Could not initialize Google Drive HTTPS.".into()))
}

fn network(_: reqwest::Error) -> Error {
    Error::Other("Google Drive request failed. Check your connection and retry.".into())
}

async fn read(request: RequestBuilder, limit: usize) -> Result<Vec<u8>> {
    let mut response = request.send().await.map_err(network)?;
    let status = response.status();
    if !status.is_success() {
        return Err(Error::Other(match status.as_u16() {
            401 => "Google authorization expired. Disconnect and sign in again.".into(),
            403 => "Google Drive denied access. Check app permissions and storage.".into(),
            429 => "Google Drive rate limit reached. Retry later.".into(),
            _ => format!("Google Drive returned HTTP {}. Retry sync.", status.as_u16()),
        }));
    }
    let mut bytes = vec![];
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if bytes.len() + chunk.len() > limit {
            return Err(Error::Other("Google Drive response exceeded the size limit.".into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    refresh_token: Option<String>,
    scope: Option<String>,
}

async fn exchange(client: &Client, id: &str, params: &[(&str, &str)]) -> Result<Tokens> {
    let req = {
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("client_id", id).extend_pairs(params);
        if let Some(secret) = std::env::var("ROOKERY_GOOGLE_CLIENT_SECRET")
            .ok()
            .or_else(|| option_env!("ROOKERY_GOOGLE_CLIENT_SECRET").map(String::from))
        {
            form.append_pair("client_secret", &secret);
        }
        client
            .post(TOKEN_URL)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(form.finish())
    };
    let body = Zeroizing::new(read(req, 65536).await.map_err(|e| match e {
        Error::Other(s) if s.contains("HTTP 400") => {
            Error::Other("Google rejected authorization. Check the desktop client or reconnect.".into())
        }
        e => e,
    })?);
    let tokens: Tokens =
        serde_json::from_slice(&body).map_err(|_| Error::Other("Invalid Google authorization response.".into()))?;
    if tokens.access_token.is_empty()
        || tokens
            .scope
            .as_ref()
            .is_some_and(|s| !s.split_whitespace().any(|v| v == SCOPE))
    {
        return Err(Error::Other("Google Drive app data permission was not granted.".into()));
    }
    Ok(tokens)
}

fn callback(line: &str, state: &str) -> Option<Result<String>> {
    let path = line.strip_prefix("GET /?")?.split_once(' ')?.0;
    let params: HashMap<_, _> = url::form_urlencoded::parse(path.as_bytes()).collect();
    if params.get("state")?.as_ref() != state {
        return None;
    }
    Some(
        params
            .get("code")
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .ok_or_else(|| Error::Other("Google sign-in was declined.".into())),
    )
}

async fn receive_code(listener: &tokio::net::TcpListener, state: &str) -> Result<String> {
    loop {
        let (mut socket, _) = listener.accept().await?;
        let mut buffer = Vec::new();
        let line = timeout(Duration::from_secs(3), async {
            let mut reader = tokio::io::BufReader::new((&mut socket).take(8192));
            tokio::io::AsyncBufReadExt::read_until(&mut reader, b'\n', &mut buffer).await
        })
        .await;
        if !matches!(line, Ok(Ok(_))) || !buffer.ends_with(b"\n") {
            continue;
        }
        if let Some(result) = callback(&String::from_utf8_lossy(&buffer), state) {
            let response = concat!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                "Return to Rookery to check sign-in. You can close this tab."
            );
            let _ = socket.write_all(response.as_bytes()).await;
            return result;
        }
    }
}

async fn authorize(id: &str, open: impl FnOnce(String) -> Result<()>) -> Result<Tokens> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let redirect = format!("http://{}/", listener.local_addr()?);
    let state = URL_SAFE_NO_PAD.encode(random::<32>());
    let verifier = Zeroizing::new(URL_SAFE_NO_PAD.encode(random::<32>()));
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap();
    url.query_pairs_mut().extend_pairs([
        ("client_id", id),
        ("redirect_uri", &redirect),
        ("scope", SCOPE),
        ("response_type", "code"),
        ("access_type", "offline"),
        ("prompt", "consent select_account"),
        ("state", &state),
        ("code_challenge_method", "S256"),
        ("code_challenge", &challenge),
    ]);
    open(url.into())?;
    let code = timeout(Duration::from_secs(180), receive_code(&listener, &state))
        .await
        .map_err(|_| Error::Other("Google sign-in timed out. Try again.".into()))??;
    drop(listener);
    exchange(
        &client()?,
        id,
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect),
            ("code_verifier", &verifier),
        ],
    )
    .await
}

#[derive(Deserialize, Serialize, Clone)]
struct FileInfo {
    id: String,
    name: String,
    #[serde(rename = "sha256Checksum")]
    checksum: String,
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    file: FileInfo,
    revision: String,
    salt: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    files: Vec<FileInfo>,
    next_page_token: Option<String>,
    #[serde(default)]
    incomplete_search: bool,
}

struct Remote {
    client: Client,
    token: Zeroizing<String>,
    base: String,
}

impl Remote {
    async fn list(&self) -> Result<Vec<FileInfo>> {
        let mut files = vec![];
        let mut next = None::<String>;
        for _ in 0..100 {
            let mut url = Url::parse(&format!("{}/drive/v3/files", self.base)).unwrap();
            url.query_pairs_mut().extend_pairs([
                ("spaces", "appDataFolder"),
                ("q", "trashed = false and name contains 'rookery-'"),
                ("fields", "nextPageToken,incompleteSearch,files(id,name,sha256Checksum)"),
                ("pageSize", "100"),
            ]);
            if let Some(token) = &next {
                url.query_pairs_mut().append_pair("pageToken", token);
            }
            let body = read(self.client.get(url).bearer_auth(self.token.as_str()), 1024 * 1024).await?;
            let page: Page = serde_json::from_slice(&body)?;
            if page.incomplete_search {
                break;
            }
            for file in page.files {
                if !file.name.starts_with("rookery-") || !file.name.ends_with(".rookerybackup") {
                    continue;
                }
                if file.id.is_empty()
                    || !file
                        .id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                    || file.checksum.len() != 64
                    || !file.checksum.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return Err(Error::Other("Invalid Google Drive file metadata.".into()));
                }
                files.push(file);
            }
            next = page.next_page_token;
            if next.is_none() {
                return Ok(files);
            }
        }
        Err(Error::Other(
            "Google Drive listing was incomplete. Sync stopped.".into(),
        ))
    }

    async fn download(&self, file: &FileInfo) -> Result<Vec<u8>> {
        let url = format!("{}/drive/v3/files/{}?alt=media", self.base, file.id);
        let data = read(self.client.get(url).bearer_auth(self.token.as_str()), MAX_FILE as usize).await?;
        if format!("{:x}", Sha256::digest(&data)) != file.checksum {
            return Err(Error::Other("A Drive file changed during download. Sync again.".into()));
        }
        Ok(data)
    }

    async fn publish(&self, name: &str, own: Option<&FileInfo>, data: Vec<u8>) -> Result<FileInfo> {
        check_file_size(data.len() as u64)?;
        let checksum = format!("{:x}", Sha256::digest(&data));
        let url = format!("{}/upload/drive/v3/files", self.base);
        let fields = "fields=id,name,sha256Checksum";
        let req = if let Some(file) = own {
            self.client
                .patch(format!("{url}/{}?uploadType=media&{fields}", file.id))
                .header("Content-Type", "application/octet-stream")
                .body(data)
        } else {
            let boundary = new_id();
            let meta =
                serde_json::json!({"name":name,"parents":["appDataFolder"],"mimeType":"application/octet-stream"});
            let mut body = format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
            body.extend(data);
            body.extend(format!("\r\n--{boundary}--\r\n").as_bytes());
            self.client
                .post(format!("{url}?uploadType=multipart&{fields}"))
                .header("Content-Type", format!("multipart/related; boundary={boundary}"))
                .body(body)
        };
        let response = read(req.bearer_auth(self.token.as_str()), 65536).await?;
        let file: FileInfo = serde_json::from_slice(&response)?;
        if file.name != name || file.checksum != checksum || own.is_some_and(|f| f.id != file.id) {
            return Err(Error::Other(
                "Could not verify the Google Drive upload. Retry sync.".into(),
            ));
        }
        Ok(file)
    }
}

impl Backup {
    pub async fn drive_connect(&self, open: impl FnOnce(String) -> Result<()>) -> Result<BackupStatus> {
        let _guard = self.drive.sync_guard()?;
        let mut cancel = self.drive.cancel.subscribe();
        self.saved_password()?;
        if self.vault.lock().has(TOKEN) {
            return Err(Error::Other("Disconnect Google Drive first.".into()));
        }
        let id = client_id().ok_or_else(missing_client)?;
        let tokens = tokio::select! {
            _ = cancel.changed() => return Err(Error::Other("Google sign-in canceled.".into())),
            result = authorize(&id,open) => result?,
        };
        let refresh = Zeroizing::new(
            tokens
                .refresh_token
                .filter(|v| !v.is_empty())
                .ok_or_else(|| Error::Other("Google did not grant offline access. Connect again.".into()))?,
        );
        self.db.set_setting(AUTO, &false)?;
        self.vault.lock().set(TOKEN, &refresh)?;
        self.drive.invalidate();
        self.emit_status();
        self.status()
    }

    pub fn drive_disconnect(&self) -> Result<BackupStatus> {
        let _guard = self.drive.sync_guard()?;
        self.db.set_setting(AUTO, &false)?;
        self.vault.lock().delete(TOKEN)?;
        self.drive.invalidate();
        *self.drive.status.lock() = DriveStatus::default();
        self.emit_status();
        self.status()
    }

    pub fn drive_auto(&self, enabled: bool) -> Result<BackupStatus> {
        let _guard = self.drive.sync_guard()?;
        self.saved_password()?;
        if !self.vault.lock().has(TOKEN) {
            return Err(disconnected());
        }
        self.db.set_setting(AUTO, &enabled)?;
        self.emit_status();
        self.status()
    }

    pub async fn drive_sync(&self, automatic: bool) -> Result<BackupStatus> {
        let _guard = self.drive.sync_guard()?;
        let mut cancel = self.drive.cancel.subscribe();
        if automatic && !self.db.get_setting::<bool>(AUTO)?.unwrap_or(false) {
            return self.status();
        }
        self.saved_password()?;
        let id = client_id().ok_or_else(missing_client)?;
        let refresh = self.vault.lock().get(TOKEN)?.ok_or_else(disconnected)?;
        self.drive.status.lock().syncing = true;
        self.emit_status();
        let result = tokio::select! {
            _ = cancel.changed() => Err(Error::VaultLocked),
            result = async {
                let client=client()?;
                let tokens=exchange(&client,&id,&[("grant_type","refresh_token"),("refresh_token",&refresh)]).await?;
                if let Some(replacement)=tokens.refresh_token.filter(|v| !v.is_empty()) {
                    self.vault.lock().set(TOKEN,&replacement)?;
                }
                let remote=Remote{client,token:Zeroizing::new(tokens.access_token),base:API.into()};
                self.drive_transfer(&remote).await
            } => result,
        };
        {
            let mut status = self.drive.status.lock();
            status.syncing = false;
            status.last_error = result.as_ref().err().map(|e| e.to_string());
            if let Ok(summary) = &result {
                status.last_sync_at = Some(now_ms());
                status.last_summary = Some(summary.clone());
            }
        }
        self.emit_status();
        result?;
        self.status()
    }

    pub async fn run_drive_scheduler(self: Arc<Self>) {
        let mut timer = tokio::time::interval(Duration::from_secs(300));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            timer.tick().await;
            if self.db.get_setting::<bool>(AUTO).ok().flatten() == Some(true) && self.vault.lock().is_unlocked() {
                let _ = self.drive_sync(true).await;
            }
        }
    }

    async fn drive_transfer(&self, remote: &Remote) -> Result<MergeSummary> {
        let cfg = self.config()?;
        let name = format!("rookery-{}.rookerybackup", cfg.device_id);
        let receipt = self.db.get_setting::<Receipt>(RECEIPT)?;
        let salt = self.own_salt()?;
        let files = remote.list().await?;
        // A receipt only identifies a known upload. A salt change requires
        // authenticating that copy again before publishing anything.
        let own = files.iter().find(|f| {
            f.name == name
                && receipt
                    .as_ref()
                    .is_some_and(|r| r.file.id == f.id && r.file.checksum == f.checksum && r.salt == salt)
        });
        let mut total = MergeSummary::default();
        let mut seen = HashSet::new();
        for file in &files {
            if own.is_some_and(|o| o.id == file.id) {
                continue;
            }
            seen.insert(file.checksum.clone());
            if self.drive.seen.lock().contains(&file.checksum) {
                continue;
            }
            let bytes = remote.download(file).await?;
            let summary = tokio::task::block_in_place(|| {
                let (header, _, _) = split_file(&bytes)?;
                if header.kdf != KDF
                    || header.device_id == RECOVERY_DEVICE
                    || file.name != format!("rookery-{}.rookerybackup", header.device_id)
                {
                    return Err(Error::Other("Unrecognized Drive backup. Upload stopped.".into()));
                }
                let (_, mut payload) = self.decrypt(&bytes, None).map_err(|_| {
                    Error::Other(
                        "Cannot decrypt a Drive backup. Check the sync password and file integrity. Upload stopped."
                            .into(),
                    )
                })?;
                if payload.format != FORMAT || payload.version != 1 {
                    return Err(Error::Other("Unsupported Drive backup version.".into()));
                }
                let source = payload.drive_device_name.take().unwrap_or(header.device_name);
                self.apply(payload, &source, ImportMode::Merge)
            })?;
            total.added += summary.added;
            total.updated += summary.updated;
            total.deleted += summary.deleted;
            total.notes.extend(summary.notes);
        }
        *self.drive.seen.lock() = seen;
        let revision = format!("{}:{}", cfg.device_name, self.db.data_revision()?);
        let dirty = self.drive.history_changed.swap(false, Ordering::SeqCst);
        if own.is_none() || dirty || receipt.as_ref().is_none_or(|r| r.revision != revision) {
            // Never PATCH based on a persisted file ID alone. A restarted
            // or cloned installation starts a new copy on its first edit.
            let target = own.filter(|file| self.drive.writer.lock().as_ref() == Some(&file.id));
            let result = async {
                let data = tokio::task::block_in_place(|| self.encrypt_for(None, true))?;
                let file = remote.publish(&name, target, data).await?;
                *self.drive.writer.lock() = Some(file.id.clone());
                self.db.set_setting(RECEIPT, &Receipt { file, revision, salt })
            }
            .await;
            if result.is_err() {
                self.drive.history_changed.store(true, Ordering::SeqCst);
            }
            result?;
        }
        Ok(total)
    }
}

fn missing_client() -> Error {
    Error::Other("Google Drive requires a desktop OAuth client ID.".into())
}
fn disconnected() -> Error {
    Error::Other("Connect Google Drive first.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, BufReader};

    #[test]
    fn only_accepts_the_expected_oauth_state() {
        assert!(callback("GET /?code=stolen&state=wrong HTTP/1.1", "right").is_none());
        assert!(callback("GET /?code=stolen HTTP/1.1", "right").is_none());
        assert!(callback("GET /?error=access_denied&state=right HTTP/1.1", "right")
            .unwrap()
            .is_err());
        assert_eq!(
            callback("GET /?code=valid%2Bcode&state=right HTTP/1.1", "right")
                .unwrap()
                .unwrap(),
            "valid+code"
        );
    }

    #[tokio::test]
    async fn desktop_sign_in_uses_app_data_scope_pkce_and_rejects_denied_consent() {
        let sign_in = authorize("example.apps.googleusercontent.com", |url| {
            let url = Url::parse(&url).unwrap();
            assert_eq!(url.origin().ascii_serialization(), "https://accounts.google.com");
            let args: HashMap<_, _> = url.query_pairs().collect();
            assert_eq!(args["scope"], SCOPE);
            assert_eq!(args["code_challenge_method"], "S256");
            assert_eq!(args["code_challenge"].len(), 43);
            assert!(!args.contains_key("code_verifier") && !args.contains_key("client_secret"));
            let redirect = Url::parse(&args["redirect_uri"]).unwrap();
            assert_eq!(redirect.host_str(), Some("127.0.0.1"));
            let state = args["state"].to_string();
            tokio::spawn(async move {
                let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", redirect.port().unwrap()))
                    .await
                    .unwrap();
                let request = format!("GET /?state={state}&error=access_denied HTTP/1.1\r\n\r\n");
                socket.write_all(request.as_bytes()).await.unwrap();
            });
            Ok(())
        });
        let result = timeout(Duration::from_secs(5), sign_in).await.unwrap();
        assert!(matches!(result, Err(Error::Other(msg)) if msg.contains("declined")));
    }

    #[derive(Default)]
    struct Storage {
        files: BTreeMap<String, (String, Vec<u8>)>,
        uploads: usize,
        fail: bool,
    }

    fn info(id: &str, name: &str, bytes: &[u8]) -> serde_json::Value {
        json!({"name":name,"id":id,"sha256Checksum":format!("{:x}",Sha256::digest(bytes))})
    }

    impl Storage {
        fn handle(&mut self, path: &str, body: Vec<u8>) -> (u16, Vec<u8>) {
            if path.starts_with("GET /drive/v3/files?") {
                assert!(path.contains("spaces=appDataFolder"));
                let files: Vec<_> = self
                    .files
                    .iter()
                    .map(|(id, (name, bytes))| info(id, name, bytes))
                    .collect();
                return (200, json!({"files":files}).to_string().into_bytes());
            }
            if let Some(rest) = path.strip_prefix("GET /drive/v3/files/") {
                let id = rest.split_once("?alt=media").unwrap().0;
                return (200, self.files[id].1.clone());
            }
            if self.fail {
                return (503, b"server error".to_vec());
            }
            let (id, name, data) = if path.starts_with("POST /upload/drive/v3/files?uploadType=multipart") {
                let pre = body.windows(MAGIC.len()).position(|b| b == MAGIC).unwrap();
                let header = std::str::from_utf8(&body[..pre]).unwrap();
                let meta: serde_json::Value =
                    serde_json::from_str(header.lines().find(|s| s.starts_with('{')).unwrap()).unwrap();
                assert_eq!(meta["parents"], json!(["appDataFolder"]));
                let trailer = format!("\r\n{}--\r\n", header.lines().next().unwrap());
                let data = body[pre..].strip_suffix(trailer.as_bytes()).unwrap().to_vec();
                (new_id(), meta["name"].as_str().unwrap().to_string(), data)
            } else {
                let id = path
                    .strip_prefix("PATCH /upload/drive/v3/files/")
                    .unwrap()
                    .split_once("?uploadType=media")
                    .unwrap()
                    .0;
                (id.to_string(), self.files[id].0.clone(), body)
            };
            assert!(data.starts_with(MAGIC));
            let response = info(&id, &name, &data);
            self.files.insert(id, (name, data));
            self.uploads += 1;
            (200, response.to_string().into_bytes())
        }
    }

    async fn fake_drive() -> (Remote, Arc<Mutex<Storage>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let storage = Arc::new(Mutex::new(Storage::default()));
        let server = storage.clone();
        tokio::spawn(async move {
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                let mut path = String::new();
                socket.read_line(&mut path).await.unwrap();
                let mut length = 0;
                let mut auth = false;
                loop {
                    let mut line = String::new();
                    socket.read_line(&mut line).await.unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some(value) = line.strip_prefix("content-length: ") {
                        length = value.trim().parse().unwrap();
                    }
                    auth |= line.trim() == "authorization: Bearer fake-access";
                }
                assert!(auth);
                let mut body = vec![0; length];
                socket.read_exact(&mut body).await.unwrap();
                let (code, response) = server.lock().handle(&path, body);
                let head = format!(
                    "HTTP/1.1 {code} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    response.len()
                );
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.write_all(&response).await.unwrap();
            }
        });
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        (
            Remote {
                client,
                base,
                token: Zeroizing::new("fake-access".into()),
            },
            storage,
        )
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_saved_receipt_cannot_authorize_overwriting_another_process_upload() {
        let (remote, storage) = fake_drive().await;
        let tmp = tempfile::tempdir().unwrap();
        let a = crate::Core::init(tmp.path()).unwrap();
        a.vault.lock().create("master password").unwrap();
        a.backup.set_password("shared password").unwrap();
        a.db.set_setting("ui.terminal", &"first").unwrap();
        a.backup.drive_transfer(&remote).await.unwrap();
        let original = storage.lock().files.clone();
        // New process with the same profile (or an exact copy of it).
        let b = Backup::new(
            a.db.clone(),
            a.vault.clone(),
            a.backup.events.clone(),
            tmp.path().join("recovery"),
        );
        b.drive_transfer(&remote).await.unwrap();
        assert_eq!(storage.lock().uploads, 1, "no change on restart");
        b.db.set_setting("ui.terminal", &"second").unwrap();
        b.drive_transfer(&remote).await.unwrap();
        assert_eq!(storage.lock().files.len(), 2);
        for (id, file) in original {
            assert_eq!(storage.lock().files[&id], file);
        }
        let before = storage.lock().files.clone();
        b.set_password("different password").unwrap();
        assert!(b.drive_transfer(&remote).await.is_err());
        assert_eq!(storage.lock().files, before);
        b.set_password("shared password").unwrap();
        b.drive_transfer(&remote).await.unwrap();
        assert_eq!(b.db.get_setting::<String>("ui.terminal").unwrap().unwrap(), "second");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn encrypted_drive_round_trip_conflict_retry_and_folder_coexistence() {
        let (remote, storage) = fake_drive().await;
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        let device = |name: &str, password: &str| {
            let core = crate::Core::init(tmp.path().join(name)).unwrap();
            core.vault.lock().create("master password").unwrap();
            core.backup.set_password(password).unwrap();
            core.backup
                .set_config(Some(folder.to_string_lossy().into()), true, name.into())
                .unwrap();
            core
        };
        let a = device("Mac", "shared password");
        let b = device("Office", "shared password");
        let c = device("Wrong", "different password");
        a.vault.lock().set(TOKEN, "private-refresh").unwrap();
        a.backup.drive_auto(true).unwrap();
        let host =
            a.db.save_host(crate::db::tests::host("confidential-server", None))
                .unwrap();
        a.db.trust_host_key(&host.id, "ssh-ed25519", "local-key").unwrap();
        a.db.set_setting("ui.terminal", &"base").unwrap();
        a.backup.drive_transfer(&remote).await.unwrap();
        a.backup.drive_transfer(&remote).await.unwrap();
        assert_eq!(storage.lock().uploads, 1);
        let bytes = storage.lock().files.values().next().unwrap().1.clone();
        assert!(!String::from_utf8_lossy(&bytes).contains("confidential-server"));
        assert!(!String::from_utf8_lossy(&bytes).contains("\"device_name\":\"Mac\""));
        let (_, payload) = a.backup.decrypt(&bytes, None).unwrap();
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("confidential-server"));
        assert_eq!(payload.drive_device_name.as_deref(), Some("Mac"));
        assert!(
            !json.contains("private-refresh") && !json.contains("backup.drive") && !json.contains("shared password")
        );
        assert!(c.backup.drive_transfer(&remote).await.is_err());
        assert!(c.db.list_hosts().unwrap().is_empty());
        assert_eq!(storage.lock().uploads, 1);
        b.backup.drive_transfer(&remote).await.unwrap();
        assert_eq!(b.db.get_host(&host.id).unwrap().name, "confidential-server");
        assert!(b.db.get_known_host(&host.id).unwrap().is_none());
        a.db.set_setting("ui.terminal", &"mac").unwrap();
        b.db.set_setting("ui.terminal", &"office").unwrap();
        storage.lock().fail = true;
        assert!(a.backup.drive_transfer(&remote).await.is_err());
        assert_eq!(storage.lock().uploads, 2);
        storage.lock().fail = false;
        a.backup.drive_transfer(&remote).await.unwrap();
        b.backup.drive_transfer(&remote).await.unwrap();
        assert_eq!(storage.lock().files.len(), 2);
        let conflicts = b.backup.status().unwrap().conflicts;
        assert_eq!(conflicts.len(), 1);
        b.backup.resolve_conflict(&conflicts[0].token, false).unwrap();
        b.backup.drive_transfer(&remote).await.unwrap();
        a.backup.drive_transfer(&remote).await.unwrap();
        assert_eq!(a.db.get_setting::<String>("ui.terminal").unwrap().unwrap(), "office");
        let status = a.backup.drive_disconnect().unwrap();
        assert!(!status.drive.connected && !status.drive.auto && status.config.auto);
        assert!(!a.vault.lock().has(TOKEN));
        assert_eq!(storage.lock().files.len(), 2);
        a.backup.sync_now(false).await.unwrap();
        b.backup.sync_now(false).await.unwrap();
        let file = tmp.path().join("manual.rookerybackup");
        a.backup.export_file(&file, None).unwrap();
        b.backup.import_file(&file, None, ImportMode::Merge).unwrap();
        assert!(b.backup.status().unwrap().conflicts.is_empty());
        assert_eq!(b.db.list_hosts().unwrap().len(), 1);
        let before = storage.lock().uploads;
        storage.lock().files.values_mut().for_each(|(_, bytes)| bytes[0] ^= 1);
        assert!(b.backup.drive_transfer(&remote).await.is_err());
        assert_eq!(storage.lock().uploads, before);
        assert_eq!(b.db.list_hosts().unwrap().len(), 1);
    }
}
