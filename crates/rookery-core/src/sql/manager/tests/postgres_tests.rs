use super::*;

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn real_postgres_repeated_begin_preserves_pending_writes_after_savepoint_recovery() {
    let Ok(url) = std::env::var("ROOKERY_TEST_PG_URL") else { return };
    let tmp = tempfile::tempdir().unwrap();
    let core = crate::Core::init(tmp.path()).unwrap();
    core.vault.lock().create("test master").unwrap();
    let mut rx = core.subscribe_events();
    let sid = core.sql.open(SqlTarget::Url { url, password: None }).await.unwrap().session_id;
    core.sql.set_edit_mode(&sid, true).await.unwrap();
    raw_exec(&core, &sid, "CREATE TEMP TABLE pending_writes (id int PRIMARY KEY)").await.unwrap();
    let session = core.sql.session(&sid).unwrap();
    let insert = "INSERT INTO pending_writes VALUES (1)";
    let events = run_and_collect(&core, &mut rx, &sid, insert, None).await;
    assert_eq!(first_error(&events), None);
    let duplicate = run_and_collect(&core, &mut rx, &sid, insert, None).await;
    assert!(first_error(&duplicate).is_some());
    assert_eq!(session.st.lock().tx_rows, 1);

    let begin = run_and_collect(&core, &mut rx, &sid, "BEGIN", None).await;
    assert_eq!(first_error(&begin), None);
    assert_eq!(session.st.lock().tx_rows, 1);
    core.sql.tx(&sid, TxAction::Begin).await.unwrap();
    assert_eq!(session.st.lock().tx_rows, 1);
    let count = "SELECT count(*) FROM pending_writes";
    let events = run_and_collect(&core, &mut rx, &sid, count, None).await;
    assert!(events.iter().any(|event| matches!(event, CoreEvent::SqlResult { rows, .. } if rows.first().and_then(|row| row.first()).and_then(Option::as_deref) == Some("1"))));
    core.sql.tx(&sid, TxAction::Rollback).await.unwrap();
    assert_eq!(session.st.lock().tx_rows, 0);
    let events = run_and_collect(&core, &mut rx, &sid, count, None).await;
    assert!(events.iter().any(|event| matches!(event, CoreEvent::SqlResult { rows, .. } if rows.first().and_then(|row| row.first()).and_then(Option::as_deref) == Some("0"))));
    core.lock(false).await;
}

#[tokio::test]
#[ignore = "requires disposable ROOKERY_TEST_PG_URL"]
async fn real_failed_postgres_commit_clears_pending_changes() {
    let Ok(url) = std::env::var("ROOKERY_TEST_PG_URL") else { return };
    let tmp = tempfile::tempdir().unwrap();
    let core = crate::Core::init(tmp.path()).unwrap();
    let opened = core.sql.open(SqlTarget::Url { url, password: None }).await.unwrap();
    let sid = &opened.session_id;
    let sess = core.sql.session(sid).unwrap();
    let mut rx = core.subscribe_events();
    raw_exec(&core, sid, "CREATE TEMP TABLE deferred_edit (id int UNIQUE DEFERRABLE INITIALLY DEFERRED)").await.unwrap();
    core.sql.tx(sid, TxAction::Begin).await.unwrap();
    let ev = run_and_collect(&core, &mut rx, sid, "INSERT INTO deferred_edit VALUES (1), (1)", None).await;
    assert_eq!(first_error(&ev), None);
    assert_eq!(sess.st.lock().tx_rows, 2);
    let error = core.sql.tx(sid, TxAction::Commit).await.unwrap_err();
    assert!(error.to_string().contains("deferred_edit"), "{error}");
    assert!(!sess.st.lock().tx_open);
    assert_eq!(sess.st.lock().tx_rows, 0);
    core.sql.close(sid).await;
}
