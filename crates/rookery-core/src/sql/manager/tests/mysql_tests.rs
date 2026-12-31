use super::*;

#[tokio::test]
#[ignore = "requires disposable MySQL or MariaDB"]
async fn real_mysql_chained_transactions_and_temporary_tables() {
    for var in ["ROOKERY_TEST_MYSQL_URL", "ROOKERY_TEST_MARIADB_URL"] {
        let Ok(url) = std::env::var(var) else { continue };
        let tmp = tempfile::tempdir().unwrap();
        let core = crate::Core::init(tmp.path()).unwrap();
        let opened = core.sql.open(SqlTarget::Url { url, password: None }).await.unwrap();
        let sid = &opened.session_id;
        let session = core.sql.session(sid).unwrap();
        let mut rx = core.subscribe_events();
        raw_exec(&core, sid, "CREATE TEMPORARY TABLE pending (id int PRIMARY KEY) ENGINE=InnoDB").await.unwrap();
        core.sql.tx(sid, TxAction::Begin).await.unwrap();
        for sql in ["INSERT INTO pending VALUES (1)", "COMMIT AND CHAIN", "INSERT INTO pending VALUES (2)"] {
            let events = run_and_collect(&core, &mut rx, sid, sql, None).await;
            assert_eq!(first_error(&events), None, "{sql}");
            let state = session.st.lock();
            assert!(state.tx_open, "{var}: {sql}");
            assert_eq!(state.tx_rows, u64::from(sql.starts_with("INSERT")), "{sql}");
        }
        if var == "ROOKERY_TEST_MARIADB_URL" {
            let sql = "CREATE OR REPLACE TEMPORARY TABLE scratch (id int)";
            assert_eq!(first_error(&run_and_collect(&core, &mut rx, sid, sql, None).await), None);
            assert_eq!(session.st.lock().tx_rows, 1);
        }
        core.sql.tx(sid, TxAction::Rollback).await.unwrap();
        let count = session.conn.lock().await.as_mut().unwrap().scalar("SELECT COUNT(*) FROM pending").await.unwrap();
        assert_eq!(count.as_deref(), Some("1"));
        raw_exec(&core, sid, "SET SESSION completion_type = 1").await.unwrap();
        for action in [TxAction::Commit, TxAction::Rollback] {
            core.sql.tx(sid, TxAction::Begin).await.unwrap();
            core.sql.tx(sid, action).await.unwrap();
            assert!(!session.st.lock().tx_open, "toolbar must finish the transaction on {var}");
        }
        let script = "SET autocommit=0; INSERT INTO pending VALUES (3)";
        let events = run_and_collect(&core, &mut rx, sid, script, None).await;
        assert_eq!(first_error(&events), None);
        assert!(session.st.lock().tx_open, "{var}");
        assert_eq!(session.st.lock().tx_rows, 1);
        core.sql.tx(sid, TxAction::Rollback).await.unwrap();
        assert!(!session.st.lock().tx_open);
        // An initial duplicate-key error can still start an InnoDB transaction.
        let failed = run_and_collect(&core, &mut rx, sid, "INSERT INTO pending VALUES (1)", None).await;
        assert!(first_error(&failed).is_some());
        let server_open = {
            let mut guard = session.conn.lock().await;
            let Conn::My(mysql, _) = guard.as_mut().unwrap() else { unreachable!() };
            mysql.transaction_open_after_error().await.unwrap()
        };
        assert_eq!(session.st.lock().tx_open, server_open, "{var}: initial error");
        if server_open {
            core.sql.tx(sid, TxAction::Rollback).await.unwrap();
        }
        core.sql.close(sid).await;
    }
}
