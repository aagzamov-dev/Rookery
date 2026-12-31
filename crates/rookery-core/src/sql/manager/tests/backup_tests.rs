use super::*;
use crate::sql::backup::{DatabaseFile, DatabaseJob, DatabaseOperation, DumpFormat, TableMode, TableSelection};

async fn run_job(core: &crate::Core, sid: &str, operation: DatabaseOperation, expected: &str) -> DatabaseJob {
    let id = core.database_files.start(sid.to_owned(), operation, true).await.unwrap();
    wait_for_job(core, &id, expected).await
}

async fn wait_for_job(core: &crate::Core, id: &str, expected: &str) -> DatabaseJob {
    let job = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let Some(job) = core.database_files.status().into_iter().find(|j| j.id == id && j.state != "running") {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("database file job timed out");
    assert_eq!(job.state, expected, "{}: {:?}", job.stage, job.error);
    job
}

// Run serially with matching native clients and a dedicated, empty rookery_backup_test database.
// This test drops only the generated table it creates.
async fn round_trip(core: &crate::Core, target: SqlTarget, server: bool) {
    let opened = core.sql.open(target).await.unwrap();
    let sid = &opened.session_id;
    let info = core.database_files.info(sid, true).await.unwrap();
    assert_eq!(info.database, "rookery_backup_test");
    assert!(info.tables.is_empty(), "use an empty disposable database");
    core.sql.set_edit_mode(sid, true).await.unwrap();
    let name = format!("roundtrip_{}", crate::new_id().replace('-', ""));
    let tmp = tempfile::tempdir().unwrap();
    let formats = match opened.engine {
        DbEngine::Postgres => vec![("dump", DumpFormat::PostgresArchive)],
        DbEngine::Mysql => vec![("sql", DumpFormat::Sql), ("sql.gz", DumpFormat::SqlGzip)],
    };
    for (suffix, format) in formats {
        let drop_table = format!("DROP TABLE {name}");
        raw_exec(core, sid, &format!("CREATE TABLE {name} (id int PRIMARY KEY, value_text varchar(64))")).await.unwrap();
        raw_exec(core, sid, &format!("INSERT INTO {name} VALUES (1, 'before backup'), (2, NULL)")).await.unwrap();
        let tables = core.database_files.info(sid, true).await.unwrap().tables;
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].name, name);
        let file = if server {
            DatabaseFile::Server { path: format!("/tmp/{name}.{suffix}") }
        } else {
            DatabaseFile::Local { path: tmp.path().join(format!("export.{suffix}")).display().to_string() }
        };
        let export = DatabaseOperation::Export {
            file, format: Some(format),
            tables: vec![TableSelection { schema: tables[0].schema.clone(), name: name.clone(), mode: TableMode::Data }],
        };
        let backup_id = run_job(core, sid, export.clone(), "done").await.id;
        run_job(core, sid, export, "failed").await;
        let records = core.database_files.list(sid).await.unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, backup_id);
        let path = tmp.path().join(format!("copy.{suffix}"));
        run_job(core, sid, DatabaseOperation::Download {
            backup_id: backup_id.clone(), path: path.display().to_string(),
        }, "done").await;
        assert_eq!(std::fs::metadata(path).unwrap().len(), records[0].bytes);
        raw_exec(core, sid, &drop_table).await.unwrap();
        run_job(core, sid, DatabaseOperation::Restore { backup_id: backup_id.clone() }, "done").await;
        let session = core.sql.session(sid).unwrap();
        let query = format!("SELECT COUNT(*) FROM {name} WHERE (id=1 AND value_text='before backup') OR (id=2 AND value_text IS NULL)");
        let count = session.conn.lock().await.as_mut().unwrap().scalar(&query).await.unwrap();
        assert_eq!(count.as_deref(), Some("2"));
        run_job(core, sid, DatabaseOperation::Delete { backup_id }, "done").await;
        assert!(core.database_files.list(sid).await.unwrap().is_empty());
        raw_exec(core, sid, &drop_table).await.unwrap();
    }
    core.sql.close(sid).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires native database clients and ROOKERY_TEST_BACKUP_URL"]
async fn native_backup_round_trip() {
    let url = std::env::var("ROOKERY_TEST_BACKUP_URL").unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let core = crate::Core::init(tmp.path()).unwrap();
    core.vault.lock().create("test master").unwrap();
    round_trip(&core, SqlTarget::Url { url, password: None }, false).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires psql and a disposable PostgreSQL ROOKERY_TEST_BACKUP_URL"]
async fn postgres_partial_import_cancellation() {
    let url = std::env::var("ROOKERY_TEST_BACKUP_URL").unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let core = crate::Core::init(tmp.path()).unwrap();
    core.vault.lock().create("test master").unwrap();
    let opened = core.sql.open(SqlTarget::Url { url, password: None }).await.unwrap();
    let sid = &opened.session_id;
    assert_eq!(opened.engine, DbEngine::Postgres);
    assert_eq!(opened.database.as_deref(), Some("rookery_backup_test"));
    let name = format!("partial_{}", crate::new_id().replace('-', ""));
    raw_exec(&core, sid, &format!("CREATE TABLE {name} (id int PRIMARY KEY)")).await.unwrap();
    let path = tmp.path().join("partial.sql");
    let pause = format!("SELECT pg_sleep(45) /* {name} */;");
    std::fs::write(&path, format!("INSERT INTO {name} VALUES (1);\n{pause}\nINSERT INTO {name} VALUES (2);\n")).unwrap();
    let import = DatabaseOperation::Import {
        file: DatabaseFile::Local { path: path.display().to_string() }, format: DumpFormat::Sql,
    };
    let id = core.database_files.start(sid.clone(), import, true).await.unwrap();
    let session = core.sql.session(sid).unwrap();
    let running = format!("SELECT count(*) FROM pg_stat_activity WHERE state='active' AND query='{pause}'");
    tokio::time::timeout(Duration::from_secs(10), async {
        while session.conn.lock().await.as_mut().unwrap().scalar(&running).await.unwrap().as_deref() != Some("1") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("the native client must have committed its first statement");
    core.database_files.cancel(&id);
    let job = wait_for_job(&core, &id, "cancelled").await;
    assert!(job.error.unwrap().contains("partial import"));
    let query = format!("SELECT sum(id) FROM {name}");
    let sum = session.conn.lock().await.as_mut().unwrap().scalar(&query).await.unwrap();
    assert_eq!(sum.as_deref(), Some("1"));
    raw_exec(&core, sid, &format!("DROP TABLE {name}")).await.unwrap();
    core.sql.close(sid).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires disposable OpenSSH with pg_dump, local pg_restore and ROOKERY_TEST_BACKUP_URL"]
async fn server_backup_round_trip() {
    let (_tmp, core, host) = ssh_fixture(&std::env::var("ROOKERY_TEST_SSH").unwrap()).await;
    let p = parse_url(&std::env::var("ROOKERY_TEST_BACKUP_URL").unwrap()).unwrap().params;
    let target = SqlTarget::Server {
        host_id: host.id, engine: p.engine, address: p.host, port: p.port, user: p.user,
        database: p.database, password: p.password.as_ref().map(|s| s.to_string()),
    };
    round_trip(&core, target, true).await;
}
