use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use super::*;

fn temp_test_dir(prefix: &str) -> PathBuf {
    let dir = env::temp_dir().join(format!(
        "{prefix}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn replace_outdated_blocks_downgrade_when_live_host_has_higher_version() {
    let root = temp_test_dir("codexhost-replace-downgrade");
    let current = codexhost_platform::process_snapshot(std::process::id()).unwrap();
    let running_runtime = root.join("newer/app/host-runtime.mjs");
    fs::write(
        root.join("shared-host-ready.json"),
        serde_json::json!({
            "pid": current.id,
            "started_at_micros": current.started_at_micros,
            "executable": current.executable,
            "runtime": running_runtime,
            "version": "99.0.0",
        })
        .to_string(),
    )
    .unwrap();
    let options = Options {
        node: root.join("node"),
        host_node: root.join("node"),
        runtime: root.join("older/app/web-server.mjs"),
        host_runtime: root.join("older/app/host-runtime.mjs"),
        data: root.clone(),
        ready: None,
        dev_web_ui: None,
    };
    let error = replace_outdated_with_policy(&options, false, None, false)
        .expect_err("installed older launcher must refuse to downgrade live higher host");
    assert!(error.is::<crate::service_version::ServiceDowngradeBlocked>());
    assert!(error.to_string().contains("v99.0.0"));
    assert!(
        error
            .to_string()
            .contains(&running_runtime.display().to_string())
    );
    assert!(!root.join("web-service.stop").exists());
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn restart_web_only_for_pair_blocks_downgrade_of_higher_running_web() {
    let root = temp_test_dir("codexhost-pair-web-downgrade");
    let current = codexhost_platform::process_snapshot(std::process::id()).unwrap();
    let running_runtime = root.join("newer/app/web-server.mjs");
    fs::write(
        root.join("web-service-ready.json"),
        serde_json::json!({
            "pid": current.id,
            "started_at_micros": current.started_at_micros,
            "executable": current.executable,
            "web_pid": current.id,
            "web_started_at_micros": current.started_at_micros,
            "version": "99.0.0",
            "runtime": running_runtime,
            "address": "http://127.0.0.1:1",
            "loginUrl": "http://127.0.0.1:1/?token=fixture",
        })
        .to_string(),
    )
    .unwrap();
    let options = Options {
        node: root.join("node"),
        host_node: root.join("node"),
        runtime: root.join("older/app/web-server.mjs"),
        host_runtime: root.join("older/app/host-runtime.mjs"),
        data: root.clone(),
        ready: None,
        dev_web_ui: None,
    };

    let error = restart_web_only_for_pair(&options, false)
        .expect_err("older installed launcher must not stop a higher running Web during pairing");
    assert!(error.is::<crate::service_version::ServiceDowngradeBlocked>());
    assert!(error.to_string().contains("Web service"));
    assert!(error.to_string().contains("v99.0.0"));
    assert!(!root.join("web-service.stop").exists());

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn ensure_current_checks_downgrade_before_saving_service_options() {
    let root = temp_test_dir("codexhost-ensure-precheck-downgrade");
    let current = codexhost_platform::process_snapshot(std::process::id()).unwrap();
    let running_runtime = root.join("newer/app/host-runtime.mjs");
    fs::write(
        root.join("shared-host-ready.json"),
        serde_json::json!({
            "pid": current.id,
            "started_at_micros": current.started_at_micros,
            "executable": current.executable,
            "runtime": running_runtime,
            "version": "99.0.0",
        })
        .to_string(),
    )
    .unwrap();
    let options = Options {
        node: root.join("missing-node"),
        host_node: root.join("missing-node"),
        runtime: root.join("older/app/web-server.mjs"),
        host_runtime: root.join("older/app/host-runtime.mjs"),
        data: root.clone(),
        ready: None,
        dev_web_ui: None,
    };
    let settings = vec!["--port".to_owned(), "4321".to_owned()];

    // Because downgrade is checked before spawning `--save-service-options`, this returns
    // ServiceDowngradeBlocked rather than failing to spawn `missing-node`.
    let error = ensure_current_with_policy(&options, &settings, false, false)
        .expect_err("downgrade precheck must reject before saving service options");
    assert!(error.is::<crate::service_version::ServiceDowngradeBlocked>());
    assert!(error.to_string().contains("Shared Host"));
    assert!(!root.join("service.json").exists());

    fs::remove_dir_all(&root).unwrap();
}
