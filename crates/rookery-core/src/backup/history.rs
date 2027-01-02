//! Track edits per field, independent of wall clock. The current record values
//! are read from the profile; only fingerprints and pending choices need saving.
use super::*;
use serde_json::{Map, Value};

const LEGACY_KEY: &str = "backup.server_history";
const HISTORY_KEY: &str = "backup:merge-history";
type Clock = BTreeMap<String, u64>;
type Fields = Map<String, Value>;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Version {
    edits: Clock,
    fields: BTreeMap<String, Clock>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Record {
    #[serde(alias = "host")]
    data: Option<Fields>,
    time: i64,
    version: Version,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct History {
    current: BTreeMap<String, Record>,
    pending: BTreeMap<String, Alternative>,
    #[serde(default)]
    restored_actor: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Alternative {
    id: String,
    source: String,
    record: Record,
    #[serde(default)]
    links: Vec<DeferredLink>,
}

#[derive(Serialize, Deserialize)]
struct DeferredLink {
    child: String,
    field: String,
    local: Clock,
    incoming: Clock,
    time: i64,
}

fn covers(a: &Clock, b: &Clock) -> bool {
    b.iter().all(|(k, v)| a.get(k).is_some_and(|n| n >= v))
}

fn join(a: &mut Clock, b: &Clock) {
    for (k, v) in b {
        let n = a.entry(k.clone()).or_default();
        *n = (*n).max(*v);
    }
}

// Keep authentication, execution policy and routing changes indivisible.
fn field<'a>(kind: &str, key: &'a str) -> &'a str {
    match (kind, key) {
        ("host", "address" | "port" | "identity_id" | "group_id" | "jump_host_id") => "connection",
        ("group", "parent_id" | "identity_id" | "jump_host_id") => "inheritance",
        ("identity", "username" | "auth" | "key_path" | "secrets") => "authentication",
        ("db_connection", "name" | "sort" | "row_limit" | "timeout_s" | "created_at" | "id") => key,
        ("db_connection", _) => "connection",
        ("snippet", "name" | "sort" | "pack" | "created_at" | "id") => key,
        ("snippet", _) => "execution",
        _ => key,
    }
}

fn split(key: &str) -> (&str, &str) {
    key.split_once(':').unwrap_or(("host", key))
}

fn digest(value: &impl Serialize) -> Result<String> {
    let bytes = Zeroizing::new(serde_json::to_vec(value)?);
    Ok(format!("{:x}", Sha256::digest(&*bytes)))
}

impl Record {
    fn live(item: &impl Serialize, time: i64, version: Version) -> Result<Self> {
        let Value::Object(mut data) = serde_json::to_value(item)? else {
            return Err(Error::Crypto);
        };
        // These are device-local or computed by the vault.
        for key in [
            "updated_at",
            "auto_sync_enabled",
            "has_password",
            "has_key",
            "has_passphrase",
            "has_sudo",
        ] {
            data.remove(key);
        }
        Ok(Self {
            data: Some(data),
            time,
            version,
        })
    }

    fn fingerprints(&self) -> Result<Option<Fields>> {
        self.data
            .as_ref()
            .map(|data| {
                data.iter()
                    .map(|(k, v)| Ok((k.clone(), Value::String(digest(v)?))))
                    .collect()
            })
            .transpose()
    }

    fn bump(&mut self, device: &str) -> Result<()> {
        let counter = self.version.edits.entry(device.into()).or_default();
        *counter = counter
            .checked_add(1)
            .ok_or_else(|| Error::Other("Record version overflow".into()))?;
        Ok(())
    }

    fn advance(&mut self, device: &str, kind: &str, previous: Option<&Fields>) -> Result<()> {
        self.bump(device)?;
        // Removing a preference is an edit too. Keep its clock even when
        // there is no longer a value to serialize.
        if let (Some(old), Some(data)) = (previous, &self.data) {
            for key in old
                .keys()
                .filter(|key| key.starts_with("pref:") && !data.contains_key(*key))
            {
                self.version.fields.insert(key.clone(), self.version.edits.clone());
            }
        }
        if let Some(data) = &self.data {
            for (key, value) in data {
                if let Some(old) = previous.and_then(|p| p.get(key)) {
                    if old == &Value::String(digest(value)?) {
                        continue;
                    }
                }
                self.version
                    .fields
                    .insert(field(kind, key).into(), self.version.edits.clone());
            }
        }
        Ok(())
    }

    fn combine(&self, other: &Self, kind: &str) -> Option<Self> {
        let a = &self.version;
        let b = &other.version;
        if a.edits == b.edits {
            return (self.data == other.data).then(|| self.clone());
        }
        if covers(&a.edits, &b.edits) {
            return Some(self.clone());
        }
        if covers(&b.edits, &a.edits) {
            return Some(other.clone());
        }
        let mut merged = self.clone();
        if self.data != other.data {
            let data = merged.data.as_mut()?;
            let right = other.data.as_ref()?;
            if kind == "setting" && data.contains_key("value") != right.contains_key("value") {
                return None;
            }
            let keys: HashSet<_> = self.data.as_ref()?.keys().chain(right.keys()).collect();
            for key in keys {
                if data.get(key) == right.get(key) {
                    continue;
                }
                let group = field(kind, key);
                let take_remote = match (a.fields.get(group), b.fields.get(group)) {
                    (Some(l), Some(r)) if l != r && covers(l, r) => false,
                    (Some(l), Some(r)) if l != r && covers(r, l) => true,
                    // A field added on one side has no clock on the other.
                    (None, Some(_)) if key.starts_with("pref:") && !data.contains_key(key) => true,
                    (Some(_), None) if key.starts_with("pref:") && !right.contains_key(key) => false,
                    _ => return None,
                };
                if take_remote {
                    match right.get(key) {
                        Some(value) => {
                            data.insert(key.clone(), value.clone());
                        }
                        None => {
                            data.remove(key);
                        }
                    }
                }
            }
        }
        join(&mut merged.version.edits, &b.edits);
        for (key, clock) in &b.fields {
            join(merged.version.fields.entry(key.clone()).or_default(), clock);
        }
        merged.time = self.time.max(other.time);
        Some(merged)
    }

    fn publish(&self, key: &str, payload: &mut Payload) -> Result<()> {
        let (kind, id) = split(key);
        let Some(mut data) = self.data.clone() else {
            payload.tombstones.push(Tombstone {
                kind: kind.into(),
                id: id.into(),
                deleted_at: self.time,
            });
            return Ok(());
        };
        if kind == "setting" && !data.contains_key("value") {
            let prefs = data
                .iter()
                .filter_map(|(k, v)| k.strip_prefix("pref:").map(|name| (name.to_owned(), v.clone())))
                .collect();
            data.insert("value".into(), Value::Object(prefs));
        }
        data.insert("updated_at".into(), self.time.into());
        let value = Value::Object(data);
        match kind {
            "setting" => payload.settings.push(serde_json::from_value(value)?),
            "host" => payload.hosts.push(serde_json::from_value(value)?),
            "group" => payload.groups.push(serde_json::from_value(value)?),
            "identity" => payload.identities.push(serde_json::from_value(value)?),
            "snippet" => payload.snippets.push(serde_json::from_value(value)?),
            "db_connection" => payload.db_connections.push(serde_json::from_value(value)?),
            _ => return Err(Error::Other("Unknown backup record".into())),
        }
        Ok(())
    }
}

fn next_time(time: i64) -> Result<i64> {
    time.checked_add(1)
        .ok_or_else(|| Error::Other("Record timestamp overflow".into()))
}

fn version<'a>(payload: &'a Payload, key: &str) -> Option<&'a Version> {
    match split(key) {
        ("host", id) => payload.server_versions.get(id),
        _ => payload.item_versions.get(key),
    }
}

fn tracked(kind: &str) -> bool {
    matches!(kind, "host" | "group" | "snippet" | "identity" | "db_connection")
}

fn records(payload: &Payload) -> Result<BTreeMap<String, Record>> {
    let mut rows = BTreeMap::new();
    macro_rules! add {
        ($kind:literal,$item:expr,$meta:expr) => {{
            let key = format!("{}:{}", $kind, $meta.id);
            let record = Record::live(
                $item,
                $meta.updated_at,
                version(payload, &key).cloned().unwrap_or_default(),
            )?;
            if rows.insert(key, record).is_some() {
                return Err(Error::Other("Duplicate record in backup".into()));
            }
        }};
    }
    for h in &payload.hosts {
        add!("host", h, h);
    }
    for g in &payload.groups {
        add!("group", g, g);
    }
    for i in &payload.identities {
        add!("identity", i, i.identity);
    }
    for s in &payload.snippets {
        add!("snippet", s, s);
    }
    for c in &payload.db_connections {
        add!("db_connection", c, c.conn);
    }
    // Only split preference documents whose top-level properties are
    // independent. Nested values, ordered lists and unknown schemas stay whole.
    for setting in payload.settings.iter().filter(|s| !crate::db::is_local_setting(&s.key)) {
        let key = format!("setting:{}", setting.key);
        let mut record = Record::live(
            setting,
            setting.updated_at,
            version(payload, &key).cloned().unwrap_or_default(),
        )?;
        if matches!(
            setting.key.as_str(),
            "ui.terminal" | "ui.app" | "ui.editor.prefs" | "ui.dashboard.attention"
        ) {
            if let (Some(data), Value::Object(values)) = (&mut record.data, &setting.value) {
                data.remove("value");
                for (name, value) in values {
                    data.insert(format!("pref:{name}"), value.clone());
                }
            }
        }
        if rows.insert(key, record).is_some() {
            return Err(Error::Other("Duplicate setting in backup".into()));
        }
    }
    for t in payload.tombstones.iter().filter(|t| tracked(&t.kind)) {
        let key = format!("{}:{}", t.kind, t.id);
        if rows.get(&key).is_none_or(|row| row.time <= t.deleted_at) {
            let version = version(payload, &key).cloned().unwrap_or_default();
            rows.insert(
                key,
                Record {
                    data: None,
                    time: t.deleted_at,
                    version,
                },
            );
        }
    }
    Ok(rows)
}

// Two edits to different records can still violate a shared constraint.
#[derive(Default)]
struct Links {
    aliases: HashMap<String, String>,
    parents: HashMap<String, String>,
}

impl Links {
    fn from_rows(rows: &BTreeMap<String, Record>) -> Self {
        let mut links = Self::default();
        for (key, row) in rows {
            links.remember(key, row);
        }
        links
    }

    fn remember(&mut self, key: &str, row: &Record) {
        let (kind, id) = split(key);
        let Some(data) = &row.data else { return };
        if kind == "snippet" {
            if let Some(alias) = data.get("alias").and_then(Value::as_str).filter(|a| !a.is_empty()) {
                self.aliases.insert(alias.into(), id.into());
            }
        } else if kind == "group" {
            if let Some(parent) = data.get("parent_id").and_then(Value::as_str) {
                self.parents.insert(id.into(), parent.into());
            } else {
                self.parents.remove(id);
            }
        }
    }

    fn blocked(&self, key: &str, row: &Record) -> Option<(&'static str, &'static str)> {
        let (kind, id) = split(key);
        let data = row.data.as_ref()?;
        match kind {
            "snippet" => {
                let owner = self.aliases.get(data.get("alias")?.as_str()?)?;
                if owner != id {
                    return Some(("alias", "This alias is in use. Change the other snippet’s alias first."));
                }
            }
            "group" => {
                let mut parent = data.get("parent_id")?.as_str()?;
                let mut seen = HashSet::new();
                loop {
                    if parent == id || !seen.insert(parent) {
                        return Some((
                            "parent_id",
                            "These groups would contain each other. Move the other group first.",
                        ));
                    }
                    parent = self.parents.get(parent)?;
                }
            }
            _ => {}
        }
        None
    }
}

impl History {
    pub(super) fn load(db: &Db, vault: &Vault) -> Result<Self> {
        if let Some(json) = vault.get(HISTORY_KEY)? {
            return Ok(serde_json::from_str(&json)?);
        }
        // Phase 1 stored only server metadata in a local SQLite setting.
        let mut history: Self = db.get_setting(LEGACY_KEY)?.unwrap_or_default();
        let mut migrated = BTreeMap::new();
        for (id, mut record) in history.current {
            if let Some(data) = &mut record.data {
                data.remove("updated_at");
            }
            record.data = record.fingerprints()?;
            migrated.insert(format!("host:{id}"), record);
        }
        history.current = migrated;
        history.upgrade_pending();
        Ok(history)
    }

    fn upgrade_pending(&mut self) {
        for p in self.pending.values_mut() {
            if let Some(data) = &mut p.record.data {
                if data.remove("updated_at").is_some() {
                    p.id = format!("host:{}", p.id);
                }
            }
            if !p.id.contains(':') {
                p.id = format!("host:{}", p.id);
            }
        }
    }

    pub(super) fn versions_changed(&self, before: &Payload) -> bool {
        self.current.len() != before.server_versions.len() + before.item_versions.len()
            || self
                .current
                .iter()
                .any(|(id, row)| version(before, id) != Some(&row.version))
    }

    pub(super) fn save(mut self, db: &Db, vault: &mut Vault) -> Result<()> {
        for row in self.current.values_mut() {
            row.data = row.fingerprints()?;
        }
        // Pending alternatives may include passwords, private keys and snippets.
        // Never write them or their fingerprints to unencrypted settings.
        let json = Zeroizing::new(serde_json::to_string(&self)?);
        if vault.get(HISTORY_KEY)?.as_deref() != Some(&*json) {
            vault.set(HISTORY_KEY, &json)?;
        }
        db.set_setting("backup.has_conflicts", &!self.pending.is_empty())?;
        if db
            .get_setting::<Self>(LEGACY_KEY)?
            .is_some_and(|h| !h.current.is_empty() || !h.pending.is_empty())
        {
            db.set_setting(LEGACY_KEY, &Self::default())?;
        }
        Ok(())
    }

    pub(super) fn observe(&mut self, payload: &mut Payload, device: &str) -> Result<()> {
        let actor = self.restored_actor.as_deref().unwrap_or(device);
        let mut rows = records(payload)?;
        for (key, row) in &mut rows {
            let previous = self.current.get(key);
            let (kind, id) = split(key);
            if let Some(p) = previous {
                row.version = p.version.clone();
            }
            if previous.is_none() || previous.and_then(|p| p.data.as_ref()) != row.fingerprints()?.as_ref() {
                row.advance(actor, kind, previous.and_then(|p| p.data.as_ref()))?;
            }
            if kind == "host" {
                payload.server_versions.insert(id.into(), row.version.clone());
            } else {
                payload.item_versions.insert(key.clone(), row.version.clone());
            }
        }
        self.current = rows;
        Ok(())
    }

    pub(super) fn replace(&mut self, payload: &Payload) -> Result<()> {
        let actor = new_id();
        self.current = records(payload)?;
        for (key, row) in &mut self.current {
            row.advance(&actor, split(key).0, None)?;
        }
        self.restored_actor = Some(actor);
        self.pending.clear();
        Ok(())
    }

    pub(super) fn status(db: &Db, vault: &Vault, device: &str) -> Result<Vec<BackupConflict>> {
        if db.get_setting::<bool>("backup.has_conflicts")? == Some(false) {
            return Ok(vec![]);
        }
        let mut history = Self::load(db, vault)?;
        if history.pending.is_empty() {
            return Ok(vec![]);
        }
        let mut payload = collect(db, vault)?;
        history.observe(&mut payload, device)?;
        history.conflicts()
    }

    pub(super) fn pending(&self) -> Result<Option<Value>> {
        if self.pending.is_empty() {
            return Ok(None);
        }
        Ok(Some(serde_json::to_value(&self.pending)?))
    }

    pub(super) fn restore_pending(&mut self, value: Value) -> Result<()> {
        self.pending = serde_json::from_value(value)?;
        self.upgrade_pending();
        Ok(())
    }

    // SQLite clears child references on delete. When the deletion itself
    // conflicts, keep that unlink with its parent until the user decides.
    fn defer_unlinks(
        &self,
        rows: &mut BTreeMap<String, Record>,
        review: &mut HashSet<String>,
    ) -> BTreeMap<String, Vec<DeferredLink>> {
        let disputed: HashSet<String> = rows
            .iter()
            .filter_map(|(key, incoming)| {
                let (kind, _) = split(key);
                if !matches!(kind, "host" | "group") {
                    return None;
                }
                let local = self.current.get(key)?;
                (local.data.is_some() != incoming.data.is_some() && local.combine(incoming, kind).is_none())
                    .then(|| key.clone())
            })
            .collect();
        let mut deferred = BTreeMap::<String, Vec<DeferredLink>>::new();
        if disputed.is_empty() {
            return deferred;
        }
        rows.retain(|key, incoming| {
            let Some(local) = self.current.get(key) else {
                return true;
            };
            let (Some(a), Some(b)) = (&local.data, &incoming.data) else {
                return true;
            };
            for (field, parent_kind) in [("host_id", "host"), ("group_id", "group"), ("parent_id", "group")] {
                let (Some(left), Some(right)) = (a.get(field), b.get(field)) else {
                    continue;
                };
                if left.is_null() == right.is_null() {
                    continue;
                }
                let Some(id) = left.as_str().or(right.as_str()) else {
                    continue;
                };
                let parent = format!("{parent_kind}:{id}");
                if !disputed.contains(&parent) {
                    continue;
                }
                if a.iter().any(|(k, v)| k != field && b.get(k) != Some(v)) {
                    // Other edits to this child need their own decision.
                    review.insert(key.clone());
                    return true;
                }
                deferred.entry(parent).or_default().push(DeferredLink {
                    child: key.clone(),
                    field: field.into(),
                    local: local.version.edits.clone(),
                    incoming: incoming.version.edits.clone(),
                    time: incoming.time,
                });
                return false;
            }
            true
        });
        deferred
    }

    pub(super) fn prepare(&mut self, remote: &mut Payload, source: &str, summary: &mut MergeSummary) -> Result<()> {
        let mut rows = records(remote)?;
        for (key, incoming) in &mut rows {
            if incoming.version.edits.is_empty() {
                incoming.advance(&format!("legacy-{}", digest(&incoming)?), split(key).0, None)?;
            }
        }
        let mut review = HashSet::new();
        let mut deferred = self.defer_unlinks(&mut rows, &mut review);
        remote.hosts.clear();
        remote.settings.clear();
        remote.groups.clear();
        remote.snippets.clear();
        remote.identities.clear();
        remote.db_connections.clear();
        remote.tombstones.retain(|t| !tracked(&t.kind));
        let mut links = Links::from_rows(&self.current);
        for (key, incoming) in rows {
            let (kind, _) = split(&key);
            let local = self.current.get(&key);
            let candidate = match local {
                Some(_) if review.contains(&key) => None,
                Some(row) => row.combine(&incoming, kind),
                None => Some(incoming.clone()),
            };
            if let Some(mut result) = candidate {
                if let Some((field, reason)) = links.blocked(&key, &result) {
                    if local.is_none() {
                        // Preserve a new item without the contested link, and
                        // keep the original as an independent, selectable version.
                        if let Some(data) = &mut result.data {
                            data.insert(field.into(), Value::Null);
                        }
                        result.version = Version::default();
                        result.advance(&new_id(), kind, None)?;
                        result.publish(&key, remote)?;
                        self.current.insert(key.clone(), result);
                    }
                    if !summary.notes.iter().any(|note| note == reason) {
                        summary.notes.push(reason.into());
                    }
                } else {
                    if let Some(row) = local {
                        if result.data == row.data {
                            result.time = row.time;
                            self.current.insert(key, result);
                            continue;
                        }
                        if result.time <= row.time {
                            result.time = next_time(row.time)?;
                        }
                    }
                    result.publish(&key, remote)?;
                    links.remember(&key, &result);
                    self.current.insert(key, result);
                    continue;
                }
            }
            if !self
                .pending
                .values()
                .any(|p| p.id == key && p.record.version == incoming.version && p.record.data == incoming.data)
            {
                self.pending.insert(
                    new_id(),
                    Alternative {
                        links: deferred.remove(&key).unwrap_or_default(),
                        id: key,
                        source: source.into(),
                        record: incoming,
                    },
                );
            }
            if summary.notes.is_empty() {
                summary.notes.push("Review sync conflicts in Backup.".into());
            }
        }
        self.prune();
        Ok(())
    }

    fn prune(&mut self) {
        self.pending.retain(|_, p| {
            !self.current.get(&p.id).is_some_and(|row| {
                (row.version.edits != p.record.version.edits || row.data == p.record.data)
                    && covers(&row.version.edits, &p.record.version.edits)
            })
        });
    }

    // Only opaque IDs and revision metadata reach the webview. In particular
    // never expose a password digest as a stale-choice token.
    fn token(key: &str, row: &Record) -> Result<String> {
        Ok(format!("{key}.{}", digest(&(row.time, &row.version.edits))?))
    }

    fn conflicts(&self) -> Result<Vec<BackupConflict>> {
        let mut out = vec![];
        let mut choices: Vec<_> = self.pending.iter().collect();
        // Descendants have strictly higher total counters. Device clocks may disagree.
        let rank = |p: &Alternative| p.record.version.edits.values().map(|v| u128::from(*v)).sum::<u128>();
        choices.sort_by_key(|(_, p)| (&p.id, &p.source, std::cmp::Reverse(rank(p))));
        for revisions in choices.chunk_by(|(_, a), (_, b)| a.id == b.id && a.source == b.source) {
            for (position, &(key, p)) in revisions.iter().enumerate() {
                let Some(local) = self.current.get(&p.id) else { continue };
                let (kind, _) = split(&p.id);
                let label = match kind {
                    "setting" => "Setting",
                    "identity" => "Login",
                    "group" => "Group",
                    "snippet" => "Snippet",
                    "db_connection" => "Database",
                    _ => "Server",
                };
                let name = local
                    .data
                    .as_ref()
                    .or(p.record.data.as_ref())
                    .and_then(|d| d.get(if kind == "setting" { "key" } else { "name" }))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let describe = |row: &Record, other: &Record| {
                    let Some(fields) = &row.data else {
                        return "Deleted".to_owned();
                    };
                    let mut changes = vec![];
                    if let Some(other) = &other.data {
                        for key in other.keys().filter(|k| !fields.contains_key(*k)) {
                            if let Some(name) = key.strip_prefix("pref:") {
                                changes.push(format!("{name} reset"));
                            }
                        }
                    }
                    for (k, v) in fields {
                        if k == "id" || other.data.as_ref().and_then(|d| d.get(k)) == Some(v) {
                            continue;
                        }
                        let text = match k.as_str() {
                            key if key.starts_with("pref:") => format!("{} = {v}", &key[5..]),
                            "value" if kind == "setting" => {
                                let key = split(&p.id).1;
                                if matches!(
                                    key,
                                    "ui.terminal"
                                        | "ui.app"
                                        | "ui.keybindings"
                                        | "ui.dashboard.attention"
                                        | "ui.appearance"
                                ) {
                                    v.to_string()
                                } else {
                                    format!("Saved value (revision {})", row.time)
                                }
                            }
                            "secrets" | "password" => {
                                if v.is_null() || v.as_object().is_some_and(Map::is_empty) {
                                    "Credentials cleared".into()
                                } else {
                                    "Credentials saved (hidden)".into()
                                }
                            }
                            "command" | "steps" | "vars" => "Snippet contents (hidden)".into(),
                            _ => format!("{} = {v}", k.replace('_', " ")),
                        };
                        if !changes.contains(&text) {
                            changes.push(text);
                        }
                    }
                    changes.join(", ")
                };
                let mut source = p.source.clone();
                if revisions.len() > 1 {
                    let newest = &revisions[0].1.record.version.edits;
                    let label = if position == 0
                        && revisions
                            .iter()
                            .all(|(_, other)| covers(newest, &other.record.version.edits))
                    {
                        "Latest revision"
                    } else if *newest != p.record.version.edits && covers(newest, &p.record.version.edits) {
                        "Earlier revision"
                    } else {
                        "Alternative"
                    };
                    source = format!(
                        "{source} · {label} {} of {}",
                        revisions.len() - position,
                        revisions.len()
                    );
                }
                out.push(BackupConflict {
                    token: Self::token(key, local)?,
                    name: format!("{label} · {name}"),
                    source,
                    local: describe(local, &p.record),
                    incoming: describe(&p.record, local),
                });
            }
        }
        Ok(out)
    }

    pub(super) fn resolve(
        &mut self,
        db: &Db,
        vault: &mut Vault,
        device: &str,
        token: &str,
        use_incoming: bool,
    ) -> Result<MergeSummary> {
        let stale = || Error::Other("Item changed. Refresh Backup and review again.".into());
        let (key, _) = token.split_once('.').ok_or_else(stale)?;
        let p = self.pending.remove(key).ok_or_else(stale)?;
        if use_incoming {
            if let Some((_, reason)) = Links::from_rows(&self.current).blocked(&p.id, &p.record) {
                return Err(Error::Other(reason.into()));
            }
        }
        let local = self.current.get_mut(&p.id).ok_or_else(stale)?;
        if Self::token(key, local)? != token {
            return Err(stale());
        }
        let (kind, id) = split(&p.id);
        join(&mut local.version.edits, &p.record.version.edits);
        let actor = self.restored_actor.as_deref().unwrap_or(device);
        if kind == "setting" {
            // A choice settles the differing fields, including intentional
            // resets. It must not count as an edit of every unchanged option.
            let other = if use_incoming {
                local.fingerprints()?
            } else {
                p.record.fingerprints()?
            };
            for (key, clock) in &p.record.version.fields {
                join(local.version.fields.entry(key.clone()).or_default(), clock);
            }
            if use_incoming {
                local.data = p.record.data;
            }
            local.advance(actor, kind, other.as_ref())?;
        } else {
            if use_incoming {
                local.data = p.record.data;
            }
            local.advance(actor, kind, None)?;
        }
        local.time = next_time(local.time.max(p.record.time).max(now_ms()))?;
        let mut chosen = Payload {
            format: FORMAT.into(),
            version: 1,
            ..Default::default()
        };
        local.publish(&p.id, &mut chosen)?;
        let keep = local.data.is_some();
        for link in p.links {
            let Some(child) = self.current.get_mut(&link.child) else {
                continue;
            };
            if child.version.edits != link.local {
                continue;
            }
            let Some(data) = &mut child.data else { continue };
            data.insert(
                link.field.clone(),
                if keep { Value::String(id.into()) } else { Value::Null },
            );
            join(&mut child.version.edits, &link.incoming);
            child.time = next_time(child.time.max(link.time))?;
            child.bump(actor)?;
            child.version.fields.insert(
                field(split(&link.child).0, &link.field).into(),
                child.version.edits.clone(),
            );
            child.publish(&link.child, &mut chosen)?;
        }
        let (summary, ops) = merge(db, &chosen)?;
        apply_secret_ops(vault, ops)?;
        self.prune();
        Ok(summary)
    }
}
