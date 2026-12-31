//! Operations on the remote user's default tmux server. Names are for display only.
//! A server restart can recycle $0, so also check the server PID and creation time.
use crate::{model::TmuxSession, new_id, ssh, terminal::shell_quote, Error, Result};
use std::time::Duration;

const ID: &str = "#{pid}-#{session_created}-#{session_id}";
const MISSING: &str = "Session no longer exists. Open a new terminal or select another session.";
const CHECK: &str = "command -v tmux >/dev/null 2>&1 || exit 127; ";

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Request {
    List,
    Create {
        cwd: Option<String>,
        cols: u16,
        rows: u16,
    },
    Rename {
        id: String,
        name: String,
    },
    Terminate {
        id: String,
        confirmed: bool,
    },
}

fn target(id: &str) -> Result<String> {
    let mut parts = id.split('-');
    let valid = |part: Option<&str>| {
        part.is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
    };
    if !valid(parts.next()) || !valid(parts.next()) {
        return Err(Error::Other("Invalid session ID".into()));
    }
    let key = parts.next().unwrap_or_default();
    if !valid(key.strip_prefix('$')) || parts.next().is_some() {
        return Err(Error::Other("Invalid session ID".into()));
    }
    Ok(shell_quote(key))
}

fn guard(id: &str) -> Result<String> {
    Ok(format!(
        "test \"$(tmux display-message -p -t {} '{ID}')\" = {} || exit 44; ",
        target(id)?,
        shell_quote(id)
    ))
}

pub async fn attach(handle: &ssh::SshHandle, id: &str) -> Result<String> {
    let check = guard(id)?;
    run(handle, &format!("{CHECK}{check}exit 0"))
        .await?
        .ok_or_else(|| Error::Other(MISSING.into()))?;
    Ok(format!(
        "{check}exec tmux attach-session -t {}",
        target(id)?
    ))
}

fn command(req: &Request) -> Result<String> {
    let fields = format!("{ID}\t#{{session_attached}}\t#{{session_name}}\t#{{pane_current_path}}");
    let cmd = match req {
        Request::List => format!("LC_ALL=C tmux -u list-sessions -F '{fields}'"),
        Request::Create { cwd, cols, rows } => {
            let dir = cwd
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|s| format!(" -c {}", shell_quote(&s.replace('#', "##"))))
                .unwrap_or_default();
            let name = format!("rookery-{}", &new_id()[..12]);
            format!("tmux -u new-session -d -P -F '{fields}' -s {name} -x {} -y {}{dir} \\; set-option -t '{name}' status off", cols.max(&2), rows.max(&2))
        }
        Request::Rename { id, name } => {
            if name.trim().is_empty()
                || name.len() > 100
                || name.starts_with('-')
                || !name
                    .chars()
                    .all(|c| c.is_alphanumeric() || " _-".contains(c))
            {
                return Err(Error::Other(
                    "Use letters, numbers, spaces, underscores or hyphens for session names."
                        .into(),
                ));
            }
            format!(
                "{}tmux rename-session -t {} {}",
                guard(id)?,
                target(id)?,
                shell_quote(name)
            )
        }
        Request::Terminate {
            id,
            confirmed: true,
        } => format!("{}tmux kill-session -t {}", guard(id)?, target(id)?),
        Request::Terminate { .. } => {
            return Err(Error::Other("Confirm session termination first.".into()))
        }
    };
    Ok(format!("{CHECK}{cmd}"))
}

async fn run(handle: &ssh::SshHandle, cmd: &str) -> Result<Option<String>> {
    let output = ssh::exec(handle, cmd, Duration::from_secs(12)).await?;
    match output.exit {
        Some(0) => Ok(Some(output.stdout)),
        Some(127) => Ok(None),
        Some(44) => Err(Error::Other(MISSING.into())),
        None => Err(Error::Ssh(
            "Connection lost during tmux operation. Check tmux sessions before retrying.".into(),
        )),
        _ => Err(Error::Other(output.stderr.trim().to_owned())),
    }
}

fn parse(line: &str) -> Result<TmuxSession> {
    let mut fields = line.splitn(4, '\t');
    let invalid = || Error::Other("Unexpected tmux session information".into());
    let id = fields.next().ok_or_else(invalid)?;
    target(id)?;
    let created = id
        .split('-')
        .nth(1)
        .ok_or_else(invalid)?
        .parse()
        .map_err(|_| invalid())?;
    let clients: u32 = fields
        .next()
        .ok_or_else(invalid)?
        .parse()
        .map_err(|_| invalid())?;
    Ok(TmuxSession {
        id: id.into(),
        created,
        attached: clients > 0,
        name: fields.next().ok_or_else(invalid)?.into(),
        cwd: fields.next().ok_or_else(invalid)?.into(),
    })
}

/// None means tmux is unavailable. Never fall back on transport or permission errors.
pub async fn execute(
    conns: &ssh::ConnectionManager,
    host: &str,
    req: Request,
) -> Result<Option<Vec<TmuxSession>>> {
    let cmd = command(&req)?;
    let lease = conns.acquire(host).await?;
    let handle = lease.handle().await?;
    let output = match run(&handle, &cmd).await {
        Err(Error::Other(msg))
            if matches!(req, Request::List)
                && (msg.starts_with("no server running")
                    || msg.starts_with("no sessions")
                    || (msg.starts_with("error connecting to ")
                        && msg.ends_with("(No such file or directory)"))) =>
        {
            return Ok(Some(vec![]))
        }
        other => other?,
    };
    output.map(|s| s.lines().map(parse).collect()).transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_identity_and_mutations() {
        let row = parse("123-456-$7\t2\tmy session\t/tmp/a b").unwrap();
        assert!(row.attached);
        assert_eq!(row.cwd, "/tmp/a b");
        assert_eq!(target(&row.id).unwrap(), "'$7'");
        for bad in ["$0", "1-2-$0;id", "1-2-$0-3", "1-2-name"] {
            assert!(guard(bad).is_err());
        }
        assert!(command(&Request::Rename {
            id: row.id.clone(),
            name: "#(id)".into()
        })
        .is_err());
        assert!(command(&Request::Terminate {
            id: row.id,
            confirmed: false
        })
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "requires tmux and Unix sockets"]
    fn private_server_lifecycle() {
        let temp = tempfile::tempdir().unwrap();
        let invoke = |cmd: &str| {
            let out = std::process::Command::new("sh")
                .env("SOCKET", temp.path().join("socket"))
                .env_remove("TMUX")
                .arg("-c")
                .arg(format!(
                    r#"tmux() {{ command tmux -S "$SOCKET" -f /dev/null "$@"; }}
{cmd}"#
                ))
                .output()
                .unwrap();
            (
                out.status.code(),
                String::from_utf8(out.stdout).unwrap(),
                String::from_utf8(out.stderr).unwrap(),
            )
        };
        let execute = |req| {
            let (status, out, err) = invoke(&command(&req).unwrap());
            assert_eq!(status, Some(0), "{err}");
            out
        };
        let created = execute(Request::Create {
            cwd: Some(temp.path().display().to_string()),
            cols: 90,
            rows: 30,
        });
        let row = parse(created.trim_end()).unwrap();
        let id = row.id;
        assert_eq!(invoke(&format!("{}exit 0", guard(&id).unwrap())).0, Some(0));
        execute(Request::Rename {
            id: id.clone(),
            name: "My session".into(),
        });
        let renamed = parse(execute(Request::List).trim_end()).unwrap();
        assert_eq!(renamed.id, id);
        assert_eq!(renamed.name, "My session");
        assert!(!renamed.attached);
        execute(Request::Terminate {
            id: id.clone(),
            confirmed: true,
        });
        assert_eq!(
            invoke(&format!("{}exit 0", guard(&id).unwrap())).0,
            Some(44)
        );
    }
}
