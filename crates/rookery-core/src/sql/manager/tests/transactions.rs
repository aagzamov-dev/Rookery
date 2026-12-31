use super::*;

#[tokio::test]
#[ignore = "requires disposable database servers"]
async fn real_named_savepoint_restores_pending_rows() {
    for var in ["ROOKERY_TEST_PG_URL", "ROOKERY_TEST_MYSQL_URL", "ROOKERY_TEST_MARIADB_URL"] {
        let Ok(url) = std::env::var(var) else { continue };
        let tmp = tempfile::tempdir().unwrap();
        let core = crate::Core::init(tmp.path()).unwrap();
        let opened = core.sql.open(SqlTarget::Url { url, password: None }).await.unwrap();
        let sid = &opened.session_id;
        let session = core.sql.session(sid).unwrap();
        let mut rx = core.subscribe_events();
        raw_exec(&core, sid, "CREATE TEMPORARY TABLE edits (id int PRIMARY KEY)").await.unwrap();
        core.sql.tx(sid, TxAction::Begin).await.unwrap();
        let marker = if opened.engine == DbEngine::Postgres { r#""User point""# } else { "`User point`" };
        let script = format!("INSERT INTO edits VALUES (1); SAVEPOINT {marker}; INSERT INTO edits VALUES (2); SAVEPOINT later; INSERT INTO edits VALUES (3); ROLLBACK TO SAVEPOINT {marker}");
        assert_eq!(first_error(&run_and_collect(&core, &mut rx, sid, &script, None).await), None);
        let count = session.conn.lock().await.as_mut().unwrap().scalar("SELECT COUNT(*) FROM edits").await.unwrap();
        assert_eq!(count.as_deref(), Some("1"));
        assert_eq!(session.st.lock().tx_rows, 1, "{var}");
        let sql = format!("INSERT INTO edits VALUES (4); ROLLBACK TO {marker}; RELEASE SAVEPOINT {marker}");
        assert_eq!(first_error(&run_and_collect(&core, &mut rx, sid, &sql, None).await), None);
        assert_eq!(session.st.lock().tx_rows, 1, "{var}");
        for (sql, open) in [
            ("COMMIT AND CHAIN", true),
            ("INSERT INTO edits VALUES (5); ROLLBACK AND CHAIN", true),
            ("COMMIT AND NO CHAIN", false),
        ] {
            assert_eq!(first_error(&run_and_collect(&core, &mut rx, sid, sql, None).await), None, "{var}: {sql}");
            let state = session.st.lock();
            assert_eq!((state.tx_open, state.tx_rows), (open, 0), "{var}: {sql}");
        }
        let count = session.conn.lock().await.as_mut().unwrap().scalar("SELECT COUNT(*) FROM edits").await.unwrap();
        assert_eq!(count.as_deref(), Some("1"));
        core.sql.close(sid).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires disposable database servers"]
async fn real_cancel_and_disconnect_with_pending_changes() {
    for var in ["ROOKERY_TEST_PG_URL", "ROOKERY_TEST_MYSQL_URL", "ROOKERY_TEST_MARIADB_URL"] {
        let Ok(url) = std::env::var(var) else { continue };
        let tmp = tempfile::tempdir().unwrap();
        let core = crate::Core::init(tmp.path()).unwrap();
        let target = SqlTarget::Url { url, password: None };
        let opened = core.sql.open(target.clone()).await.unwrap();
        let observer = core.sql.open(target).await.unwrap().session_id;
        let sid = &opened.session_id;
        let pg = opened.engine == DbEngine::Postgres;
        let session = core.sql.session(sid).unwrap();
        let mut rx = core.subscribe_events();
        let id_sql = if pg { "SELECT pg_backend_pid()" } else { "SELECT CONNECTION_ID()" };
        let id = session.conn.lock().await.as_mut().unwrap().scalar(id_sql).await.unwrap().unwrap();
        raw_exec(&core, sid, "CREATE TEMPORARY TABLE edits (id int PRIMARY KEY)").await.unwrap();
        core.sql.tx(sid, TxAction::Begin).await.unwrap();
        let events = run_and_collect(&core, &mut rx, sid, "INSERT INTO edits VALUES (1)", None).await;
        assert_eq!(first_error(&events), None);

        let sleep = if pg { "SELECT pg_sleep(30)" } else { "SELECT SLEEP(30)" };
        let query = core.sql.run(sid, sleep.into(), SqlRunOpts::default()).unwrap();
        let active = if pg {
            format!("SELECT count(*) FROM pg_stat_activity WHERE pid = {id} AND state = 'active' AND query = '{sleep}'")
        } else {
            format!("SELECT count(*) FROM information_schema.processlist WHERE id = {id} AND info = '{sleep}'")
        };
        let peer = core.sql.session(&observer).unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while peer.conn.lock().await.as_mut().unwrap().scalar(&active).await.unwrap().as_deref() != Some("1") {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            core.sql.cancel(&query).await;
            loop {
                if let CoreEvent::SqlResult { query_id, finished: true, .. } = rx.recv().await.unwrap() {
                    if query_id == query { break; }
                }
            }
        }).await.expect("the running statement must be cancellable");
        assert!(session.st.lock().tx_open, "{var}");
        assert_eq!(session.st.lock().tx_rows, 1);
        let count = session.conn.lock().await.as_mut().unwrap().scalar("SELECT COUNT(*) FROM edits").await.unwrap();
        assert_eq!(count.as_deref(), Some("1"));

        terminate_connection(&core, &observer, &session, opened.engine, var).await;
        assert!(core.sql.tx(sid, TxAction::Commit).await.is_err());
        assert!(!session.st.lock().tx_open);
        assert_eq!(session.st.lock().tx_rows, 0);
        assert!(core.sql.tx(sid, TxAction::Rollback).await.is_err());
        core.sql.close_all().await;
    }
}

#[tokio::test]
#[ignore = "requires disposable database servers"]
async fn real_read_only_cannot_chain_a_writable_transaction() {
    for var in ["ROOKERY_TEST_PG_URL", "ROOKERY_TEST_MYSQL_URL", "ROOKERY_TEST_MARIADB_URL"] {
        let Ok(url) = std::env::var(var) else { continue };
        let tmp = tempfile::tempdir().unwrap();
        let core = crate::Core::init(tmp.path()).unwrap();
        let opened = core.sql.open(SqlTarget::Url { url, password: None }).await.unwrap();
        let sid = &opened.session_id;
        let session = core.sql.session(sid).unwrap();
        let pg = opened.engine == DbEngine::Postgres;
        let mut rx = core.subscribe_events();
        if !pg {
            raw_exec(&core, sid, "SET SESSION completion_type = 1").await.unwrap();
        }
        raw_exec(&core, sid, "CREATE TEMPORARY TABLE edits (id int PRIMARY KEY)").await.unwrap();
        core.sql.tx(sid, TxAction::Begin).await.unwrap();
        let events = run_and_collect(&core, &mut rx, sid, "INSERT INTO edits VALUES (1)", None).await;
        assert_eq!(first_error(&events), None);
        core.sql.set_edit_mode(sid, false).await.unwrap();
        for sql in ["COMMIT AND CHAIN", "ROLLBACK AND CHAIN", "START TRANSACTION"] {
            if pg && sql == "START TRANSACTION" { continue; }
            let events = run_and_collect(&core, &mut rx, sid, sql, None).await;
            assert!(first_error(&events).is_some_and(|e| e.to_ascii_lowercase().contains("read-only")), "{var}: {sql}");
            assert_eq!(session.st.lock().tx_rows, 1);
        }
        if !pg {
            assert!(core.sql.tx(sid, TxAction::Begin).await.is_err());
        }
        let events = run_and_collect(&core, &mut rx, sid, "ROLLBACK", None).await;
        assert_eq!(first_error(&events), None);
        assert!(!session.st.lock().tx_open, "{var}");
        let (query, expected) = match var {
            "ROOKERY_TEST_PG_URL" => ("SHOW transaction_read_only", "on"),
            "ROOKERY_TEST_MARIADB_URL" => ("SELECT @@tx_read_only", "1"),
            _ => ("SELECT @@transaction_read_only", "1"),
        };
        let mut guard = session.conn.lock().await;
        let conn = guard.as_mut().unwrap();
        assert_eq!(conn.scalar(query).await.unwrap().as_deref(), Some(expected), "{var}");
        assert_eq!(conn.scalar("SELECT COUNT(*) FROM edits").await.unwrap().as_deref(), Some("0"));
        drop(guard);
        core.sql.close(sid).await;
    }
}
