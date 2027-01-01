//! Provision a system key using fresh, host-key-pinned connections, never a pooled session.
use super::*;
use crate::model::Identity;
use russh::keys::{
    agent::{client::{AgentClient, AgentStream}, AgentIdentity},
    ssh_key::LineEnding,
    Algorithm, PrivateKey, PublicKey, PublicKeyBase64,
};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

const AGENT_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(5);
const AGENT_SIGNATURE_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) enum FileKey {
    Local(Arc<PrivateKey>),
    Agent(PublicKey),
}

impl FileKey {
    pub(super) fn load(path: &Path, pass: Option<&str>) -> Result<Self> {
        match russh::keys::load_secret_key(path, pass) {
            Ok(key) => Ok(Self::Local(Arc::new(key))),
            Err(russh::keys::Error::KeyIsEncrypted) if pass.is_none() => {
                // Take the identity from the private file itself, never a possibly stale .pub.
                let encrypted = PrivateKey::read_openssh_file(path).map_err(|_| agent_required())?;
                Ok(Self::Agent(encrypted.public_key().clone()))
            }
            Err(e) => Err(e.into()),
        }
    }

    fn public(&self) -> &PublicKey {
        match self {
            Self::Local(k) => k.public_key(),
            Self::Agent(k) => k,
        }
    }

    pub(super) async fn authenticate(
        &self, handle: &mut SshHandle, user: &str, deadline: tokio::time::Instant,
    ) -> Result<bool> {
        let hash = handle.best_supported_rsa_hash().await?.flatten();
        let result = match self {
            Self::Local(key) => {
                handle.authenticate_publickey(user, PrivateKeyWithHashAlg::new(key.clone(), hash)).await?
            }
            Self::Agent(key) => {
                #[cfg(unix)]
                let connect = AgentClient::connect_env();
                #[cfg(windows)]
                let connect = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent");
                // A busy Windows pipe or an unresponsive agent must not consume the SSH deadline.
                let (agent, keys) = tokio::time::timeout_at(agent_deadline(deadline, AGENT_DISCOVERY_TIMEOUT), async {
                    let mut agent = connect.await?;
                    let keys = agent.request_identities().await?;
                    Ok::<_, russh::keys::Error>((agent, keys))
                })
                .await
                .map_err(|_| agent_required())?
                .map_err(|_| agent_required())?;
                if !keys.iter().any(|k| k.public_key().key_data() == key.key_data()) {
                    return Err(agent_required());
                }
                handle
                    .authenticate_publickey_with(user, key.clone(), hash, &mut TimedAgentSigner { agent, deadline })
                    .await
                    .map_err(agent_auth_error)?
            }
        };
        auth_succeeded(handle, result).await
    }
}

// Reserve time to report a local credential failure before the outer transport timeout.
fn agent_deadline(login: tokio::time::Instant, limit: Duration) -> tokio::time::Instant {
    (tokio::time::Instant::now() + limit).min(login - Duration::from_millis(100))
}

struct TimedAgentSigner<R: AgentStream> {
    agent: AgentClient<R>,
    deadline: tokio::time::Instant,
}

impl<R: AgentStream + Unpin + Send> russh::Signer for TimedAgentSigner<R> {
    type Error = russh::AgentAuthError;

    async fn auth_sign(
        &mut self,
        key: &AgentIdentity,
        hash: Option<HashAlg>,
        data: Vec<u8>,
    ) -> std::result::Result<Vec<u8>, Self::Error> {
        // Time only the local signature request so a remote SSH delay remains a transport error.
        let deadline = agent_deadline(self.deadline, AGENT_SIGNATURE_TIMEOUT);
        tokio::time::timeout_at(deadline, self.agent.sign_request(key, hash, data))
            .await
            .unwrap_or(Err(russh::keys::Error::AgentFailure))
            .map_err(Into::into)
    }
}

fn agent_auth_error(error: russh::AgentAuthError) -> Error {
    match error {
        russh::AgentAuthError::Send(_) => Error::Ssh("SSH connection lost during agent authentication".into()),
        russh::AgentAuthError::Key(_) => Error::SecretRequired(
            "The SSH agent could not sign the login request. Check the agent or enter the key passphrase.".into(),
        ),
    }
}

fn agent_required() -> Error {
    Error::SecretRequired("Enter the key passphrase or load this key into your SSH agent.".into())
}

fn ssh_dir() -> Result<PathBuf> {
    dirs::home_dir().map(|p| p.join(".ssh")).ok_or_else(|| Error::Other("Home directory unavailable".into()))
}

fn is_key(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else { return false };
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return false;
    }
    let mut header = [0; 64];
    let Ok(n) = fs::File::open(path).and_then(|mut f| f.read(&mut header)) else { return false };
    let line = String::from_utf8_lossy(&header[..n]);
    line.starts_with("-----BEGIN ") && line.lines().next().is_some_and(|l| l.ends_with("PRIVATE KEY-----"))
}

pub fn system_keys() -> Result<Vec<String>> {
    let dir = ssh_dir()?;
    if !dir.try_exists()? {
        return Ok(vec![]);
    }
    let mut names = Vec::new();
    for file in fs::read_dir(dir)? {
        let file = file?;
        if let Ok(name) = file.file_name().into_string() {
            if !name.contains(['\n', '\r', '\\']) && is_key(&file.path()) {
                names.push(name);
            }
        }
    }
    names.sort_by_key(|n| (n != "id_ed25519", !n.starts_with("id_"), n.clone()));
    Ok(names)
}

fn generate_key(path: &Path, pass: Option<&str>) -> Result<()> {
    let public = path.with_extension("pub");
    if public.symlink_metadata().is_ok() || path.symlink_metadata().is_ok() {
        return Err(Error::Other("Key already exists. Select it from the list.".into()));
    }
    let mut rng = ssh_rand::rng();
    let key = PrivateKey::random(&mut rng, Algorithm::Ed25519).map_err(|_| Error::Crypto)?;
    let line = key.public_key().to_openssh().map_err(|_| Error::Crypto)?;
    let key = match pass {
        Some(p) => key.encrypt(&mut rng, p).map_err(|_| Error::Crypto)?,
        None => key,
    };
    let pem = key.to_openssh(LineEnding::LF).map_err(|_| Error::Crypto)?;
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(pem.as_bytes())?;
    writeln!(options.open(public)?, "{line}")?;
    Ok(())
}

fn prepare_key(name: Option<String>, pass: Option<&str>) -> Result<(String, FileKey)> {
    let dir = ssh_dir()?;
    let name = match name {
        Some(name) if system_keys()?.contains(&name) => name,
        Some(_) => return Err(Error::Other("Select an existing private key in ~/.ssh.".into())),
        None => {
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.recursive(true).create(&dir)?;
            let name = if dir.join("id_ed25519").symlink_metadata().is_ok()
                || dir.join("id_ed25519.pub").symlink_metadata().is_ok()
            {
                format!("id_ed25519_{}", crate::new_id())
            } else {
                "id_ed25519".into()
            };
            generate_key(&dir.join(&name), pass)?;
            name
        }
    };
    let path = dir.join(&name);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.symlink_metadata()?.permissions().mode() & 0o077 != 0 {
            return Err(Error::Other(
                "Private key permissions are too open. Choose a different key or restrict access with chmod 600 before retrying.".into(),
            ));
        }
    }
    Ok((format!("~/.ssh/{name}"), FileKey::load(&path, pass)?))
}

// Only the algorithm and base64 blob enter the command. Never append a second,
// unrestricted copy of a key that already has options in authorized_keys.
fn install_command(algorithm: &str, blob: &str) -> String {
    format!(
        r#"set -eu
umask 077
cd "$HOME"
test ! -L .ssh
mkdir -p .ssh
cd .ssh
test ! -L authorized_keys
if test -e authorized_keys; then
    test -f authorized_keys
    if grep -Fq '{blob}' authorized_keys; then exit 0; else test "$?" = 1; fi
    if test -s authorized_keys && test -n "$(tail -c 1 authorized_keys)"; then printf '\n' >> authorized_keys; fi
fi
printf '%s\n' '{algorithm} {blob}' >> authorized_keys"#
    )
}

impl ConnectionManager {
    pub async fn setup_passwordless(
        &self,
        host_id: &str,
        updated_at: i64,
        identity_id: &str,
        username: &str,
        name: Option<String>,
        passphrase: String,
        password: String,
    ) -> Result<String> {
        let c = &self.connector;
        let host = c.db.get_host(host_id)?;
        let old = c.db.get_identity(identity_id)?;
        let known =
            c.db.get_known_host(host_id)?
                .ok_or_else(|| Error::Other("Open this server and verify its host fingerprint first.".into()))?;
        let check = || -> Result<Host> {
            let current = c.db.get_host(host_id)?;
            super::Connector::check_route(&c.db, &current)?;
            let login = c.db.get_identity(identity_id)?;
            if host.updated_at != updated_at
                || current.updated_at != updated_at
                || current.address != host.address
                || current.port != host.port
                || c.db.resolve_identity_id(&current)?.as_deref() != Some(identity_id)
                || login.auth != AuthKind::Password
                || login.username != username
                || c.db.get_known_host(host_id)?.map(|k| k.fingerprint) != Some(known.fingerprint.clone())
            {
                return Err(Error::Other("Server or login changed. Reopen the server editor.".into()));
            }
            Ok(current)
        };
        if !c.vault.lock().is_unlocked() {
            return Err(Error::VaultLocked);
        }
        check()?;
        let pass = Zeroizing::new(passphrase);
        let password = Zeroizing::new(password);
        let (path, key, pass) = tokio::task::spawn_blocking(move || {
            let (path, key) = prepare_key(name, (!pass.is_empty()).then_some(pass.as_str()))?;
            Ok::<_, Error>((path, key, pass))
        })
        .await
        .map_err(|e| Error::Other(e.to_string()))??;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(75);
        let verify = || async {
            check()?;
            if !c.vault.lock().is_unlocked() {
                return Err(Error::VaultLocked);
            }
            let (mut handle, _) = c.open(&host, Some(known.clone())).await?;
            key.authenticate(&mut handle, username, deadline).await
        };
        tokio::time::timeout_at(deadline, async {
            if !verify().await? {
                let saved = {
                    let vault = c.vault.lock();
                    let _profile = vault.lock_current_file()?;
                    check()?;
                    vault.get(&old.secret_id("password"))?
                };
                let pw = if password.is_empty() {
                    saved
                        .as_deref()
                        .ok_or_else(|| Error::SecretRequired("Enter the server password to install the key.".into()))?
                } else {
                    &password
                };
                let (mut handle, _) = c.open(&host, Some(known.clone())).await?;
                if !authenticate_password(&mut handle, username, pw.as_str()).await? {
                    return Err(Error::AuthFailed);
                }
                check()?;
                if !c.vault.lock().is_unlocked() {
                    return Err(Error::VaultLocked);
                }
                let algorithm = key.public().algorithm().to_string();
                if !algorithm.bytes().all(|b| b.is_ascii_alphanumeric() || b"-@._+".contains(&b)) {
                    return Err(Error::Crypto);
                }
                let cmd = install_command(&algorithm, &key.public().public_key_base64());
                if exec(&handle, &cmd, CONNECT_TIMEOUT).await?.exit != Some(0) {
                    return Err(Error::Ssh(
                        "Could not update ~/.ssh/authorized_keys. Check server permissions.".into(),
                    ));
                }
                if !verify().await? {
                    return Err(Error::Ssh(
                        "Key login failed after installation. The original login is unchanged.".into(),
                    ));
                }
            }
            Ok(())
        })
        .await
        .map_err(|_| Error::Ssh("Key setup timed out. Check the server and retry.".into()))??;
        crate::update_credentials(&c.db, &c.vault, |vault| {
            let mut current = check()?;
            let login = c.db.save_identity(Identity {
                id: if Identity::is_private_id(&old.id) { Identity::new_private_id() } else { String::new() },
                name: format!("{username}@{} (SSH key)", host.name),
                auth: AuthKind::KeyFile,
                key_path: Some(path),
                ..old.clone()
            })?;
            if !pass.is_empty() {
                vault.set(&login.secret_id("passphrase"), &pass)?;
            }
            if let Some(sudo) = vault.get(&old.secret_id("sudo"))?.or(vault.get(&old.secret_id("password"))?) {
                vault.set(&login.secret_id("sudo"), &sudo)?;
            }
            current.identity_id = Some(login.id.clone());
            c.db.save_host(current)?;
            Ok(login.id)
        })
    }
}
#[cfg(test)]
mod passwordless_tests {
    use super::*;
    use std::fs;

    #[test]
    fn agent_auth_refusal_requires_action_but_transport_loss_can_reconnect() {
        let refusal = agent_auth_error(russh::keys::Error::AgentFailure.into());
        assert!(!refusal.is_ssh(), "the reconnect watcher would retry a refused signature");
        assert!(matches!(refusal, Error::SecretRequired(_)));
        assert!(agent_auth_error(russh::SendError {}.into()).is_ssh());
    }

    #[test]
    fn passwordless_generation_preserves_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("id_ed25519");
        let public = dir.path().join("id_ed25519.pub");
        fs::write(&public, "keep").unwrap();
        assert!(generate_key(&path, None).is_err());
        assert_eq!(fs::read_to_string(&public).unwrap(), "keep");
        assert!(!path.exists());
        fs::remove_file(&public).unwrap();
        generate_key(&path, Some("test pass")).unwrap();
        let original = fs::read(&path).unwrap();
        assert!(generate_key(&path, None).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert!(russh::keys::load_secret_key(&path, None).is_err());
        let key = russh::keys::load_secret_key(&path, Some("test pass")).unwrap();
        assert_eq!(key.public_key(), &russh::keys::load_public_key(public).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[cfg(unix)]
    #[test]
    fn passwordless_install_preserves_restrictions_and_is_repeatable() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join(".ssh")).unwrap();
        let file = dir.path().join(".ssh/authorized_keys");
        let run = |blob| {
            std::process::Command::new("sh")
                .env("HOME", dir.path())
                .args(["-c", &install_command("ssh-ed25519", blob)])
                .status()
                .unwrap()
                .success()
        };
        fs::write(&file, "restrict ssh-ed25519 AAAA existing").unwrap();
        assert!(run("AAAA"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "restrict ssh-ed25519 AAAA existing");
        assert!(run("BBBB"));
        assert!(run("BBBB"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "restrict ssh-ed25519 AAAA existing\nssh-ed25519 BBBB\n");
    }
}
