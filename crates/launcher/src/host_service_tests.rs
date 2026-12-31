use super::{ReadyOwner, publish_ready, publish_status, readiness, wait_for_shutdown};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs, thread};

#[test]
fn publishes_complete_private_status_before_readiness() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!("codexhost-ready-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let file = root.join("status.ready");
    let target = file.clone();
    let writer = thread::spawn(move || {
        for index in 0..100 {
            publish_status(
                &target,
                if index % 2 == 0 {
                    "ready\n"
                } else {
                    "startup rejected\n"
                },
            )
            .unwrap();
        }
    });
    while !writer.is_finished() {
        if let Some(Err(error)) = readiness(&file) {
            assert_eq!(error.to_string(), "startup rejected\n");
        }
    }
    writer.join().unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), "startup rejected\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o077, 0);
    }
    publish_ready(&root, std::process::id(), &env::current_exe().unwrap()).unwrap();
    let record: ReadyOwner =
        serde_json::from_slice(&fs::read(root.join("shared-host-ready.json")).unwrap()).unwrap();
    assert_eq!(record.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn ready_identity_ignores_the_image_and_cleanup_preserves_another_owner() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!("codexhost-owner-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let file = root.join("shared-host-ready.json");
    publish_ready(&root, std::process::id(), &env::current_exe().unwrap()).unwrap();
    let mut record: ReadyOwner = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    record.executable = root.join("deleted-package/node");
    fs::write(&file, serde_json::to_vec(&record).unwrap()).unwrap();
    assert!(super::owner_snapshot(&root).is_some());
    assert!(super::current_runtime(&root).is_some());

    let original = fs::read(&file).unwrap();
    super::remove_ready(&root, record.pid + 1);
    assert_eq!(fs::read(&file).unwrap(), original);

    record.started_at_micros += 1;
    fs::write(&file, serde_json::to_vec(&record).unwrap()).unwrap();
    assert!(super::owner_snapshot(&root).is_none());
    assert!(super::current_runtime(&root).is_none());

    super::remove_ready(&root, record.pid);
    assert!(!file.exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn restart_existing_leaves_an_absent_owner_and_other_installation_untouched() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!("codexhost-restart-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let requested = root.join("requested-runtime");
    fs::write(&requested, "").unwrap();
    let args = [
        "restart-existing".into(),
        "--node".into(),
        env::current_exe().unwrap().display().to_string(),
        "--host-runtime".into(),
        requested.display().to_string(),
        "--data".into(),
        root.display().to_string(),
    ];
    super::run(&args).unwrap();
    let other = root.join("other-runtime");
    publish_ready(&root, std::process::id(), &other).unwrap();
    let error = super::run(&args).unwrap_err();
    assert!(error.to_string().contains("another codexhost installation"));
    assert_eq!(super::current_runtime(&root).unwrap().0, other);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn service_clean_drops_only_unchanged_system_proxies() {
    use sha2::{Digest, Sha256};
    const TEST: &str = "host_service::tests::service_clean_drops_only_unchanged_system_proxies";
    const CHILD: &str = "CODEXHOST_TEST_PROXY_CLEAN";
    if env::var_os(CHILD).is_some() {
        let mut command = Command::new("unused");
        super::clean(&mut command);
        let removed = |name: &str| command.get_envs().any(|(k, v)| k == name && v.is_none());
        assert!(removed("HTTP_PROXY"));
        assert!(removed("CODEXHOST_SYSTEM_HTTP_PROXY"));
        assert!(!removed("HTTPS_PROXY"));
        assert!(!removed("ALL_PROXY"));
        return;
    }
    let url = "http://127.0.0.1:3128";
    let marker = format!("{:x}", Sha256::digest(url));
    let status = Command::new(env::current_exe().unwrap())
        .args(["--exact", TEST])
        .env(CHILD, "1")
        .env("HTTP_PROXY", url)
        .env("CODEXHOST_SYSTEM_HTTP_PROXY", &marker)
        .env("HTTPS_PROXY", url)
        .env_remove("CODEXHOST_SYSTEM_HTTPS_PROXY")
        .env("ALL_PROXY", "http://localhost:9000")
        .env("CODEXHOST_SYSTEM_ALL_PROXY", marker)
        .status()
        .unwrap();
    assert!(status.success());
}

#[test]
fn service_clean_drops_an_earlier_saved_proxy_and_restores_the_bypass_list() {
    const TEST: &str = "host_service::tests::service_clean_drops_an_earlier_saved_proxy_and_restores_the_bypass_list";
    const CHILD: &str = "CODEXHOST_TEST_SAVED_PROXY_CLEAN";
    if env::var_os(CHILD).is_some() {
        let mut command = Command::new("unused");
        super::clean(&mut command);
        let changed = |name: &str| {
            command
                .get_envs()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.and_then(|value| value.to_str()))
        };
        assert_eq!(changed("HTTP_PROXY"), Some(None));
        assert_eq!(changed("CODEXHOST_APP_PROXY_URL"), Some(None));
        assert_eq!(changed("NO_PROXY"), Some(Some("mine.example")));
        assert_eq!(changed("HTTPS_PROXY"), None);
        return;
    }
    let status = Command::new(env::current_exe().unwrap())
        .args(["--exact", TEST])
        .env(CHILD, "1")
        .env("HTTP_PROXY", "http://127.0.0.1:7890")
        .env("HTTPS_PROXY", "http://127.0.0.1:12345")
        .env("NO_PROXY", "mine.example,old.example,localhost")
        .env("CODEXHOST_APP_PROXY_URL", "http://127.0.0.1:7890")
        .env("CODEXHOST_APP_PROXY_INHERITED_NO_PROXY", "mine.example")
        .status()
        .unwrap();
    assert!(status.success());
}

#[test]
fn service_environment_preserves_opt_in_settings() {
    const TEST: &str = "host_service::tests::service_environment_preserves_opt_in_settings";
    if env::var_os("CODEXHOST_TRACE_ENV_TEST").is_some() {
        let mut command = Command::new("unused");
        super::clean(&mut command);
        for setting in [
            "CODEXHOST_TRACE_SESSION_LIST",
            "CODEXHOST_EXTERNAL_CLIENT_PORT",
            "CODEXHOST_CLAUDE_CODE_ENTRYPOINT",
            "CODEXHOST_CLIENT_EVENT_RETENTION_DAYS",
        ] {
            assert!(!command.get_envs().any(|(key, _)| key == setting));
        }
        assert!(
            command
                .get_envs()
                .any(|(key, value)| key == "CODEXHOST_TRACE_ENV_TEST" && value.is_none())
        );
        return;
    }
    let status = Command::new(env::current_exe().unwrap())
        .args(["--exact", TEST])
        .env("CODEXHOST_TRACE_ENV_TEST", "1")
        .env("CODEXHOST_TRACE_SESSION_LIST", "1")
        .env("CODEXHOST_EXTERNAL_CLIENT_PORT", "4402")
        .env("CODEXHOST_CLAUDE_CODE_ENTRYPOINT", "cli")
        .env("CODEXHOST_CLIENT_EVENT_RETENTION_DAYS", "30")
        .status()
        .unwrap();
    assert!(status.success());
}

#[test]
fn source_checkout_clean_strips_all_npm_update_runtime_variables() {
    const CHILD: &str = "CODEXHOST_TEST_SOURCE_CLEAN_NPM_ENV";
    let executable = env::current_exe().unwrap();
    if env::var_os(CHILD).is_some() {
        let mut command = Command::new("unused");
        super::clean(&mut command);
        for key in crate::NPM_UPDATE_RUNTIME_ENV {
            assert!(
                command
                    .get_envs()
                    .any(|(name, value)| name == key && value.is_none()),
                "source checkout clean must strip {key}"
            );
        }
        return;
    }

    let root = env::temp_dir().join(format!("codexhost-source-clean-{}", std::process::id()));
    let child = root
        .join("target/debug")
        .join(executable.file_name().unwrap());
    fs::create_dir_all(child.parent().unwrap()).unwrap();
    fs::copy(&executable, &child).unwrap();
    let mut command = Command::new(&child);
    command
        .args([
            "--exact",
            "host_service::tests::source_checkout_clean_strips_all_npm_update_runtime_variables",
        ])
        .env(CHILD, "1")
        .env(crate::NPM_NODE_PATH_ENV, root.join("node"))
        .env(crate::NPM_CLI_PATH_ENV, root.join("npm-cli.js"))
        .env(crate::NPM_LAUNCHER_PATH_ENV, root.join("codexhost.js"))
        .env(crate::NPM_PACKAGE_ROOT_ENV, root.join("package"));
    let status = crate::tests::status_retrying_busy(&mut command);
    fs::remove_dir_all(root).unwrap();
    assert!(status.unwrap().success());
}

#[test]
fn shutdown_without_a_running_owner_returns_immediately() {
    wait_for_shutdown(None, None, Duration::from_millis(1)).unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn shutdown_with_a_reused_owner_identity_waits_for_the_supervisor() {
    use std::sync::mpsc;

    const TEST: &str =
        "host_service::tests::shutdown_with_a_reused_owner_identity_waits_for_the_supervisor";
    if let Some(root) = env::var_os("CODEXHOST_IDENTITY_TEST_ROOT") {
        let root = std::path::PathBuf::from(root);
        let role = env::var("CODEXHOST_IDENTITY_TEST_ROLE").unwrap();
        fs::write(root.join(format!("{role}.ready")), "ready").unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        while !root.join(format!("{role}.exit")).exists() {
            assert!(Instant::now() < deadline, "fixture was not released");
            thread::sleep(Duration::from_millis(10));
        }
        return;
    }

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!("codexhost-identity-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let spawn = |role: &str| {
        Command::new(env::current_exe().unwrap())
            .args(["--exact", TEST])
            .env("CODEXHOST_IDENTITY_TEST_ROOT", &root)
            .env("CODEXHOST_IDENTITY_TEST_ROLE", role)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    };
    let mut replacement = spawn("replacement");
    let mut supervisor = spawn("supervisor");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !root.join("replacement.ready").exists() || !root.join("supervisor.ready").exists() {
        assert!(Instant::now() < deadline, "fixtures did not start");
        thread::sleep(Duration::from_millis(10));
    }
    let mut stale_owner = codexhost_platform::process_identity(replacement.id()).unwrap();
    let supervisor_identity = codexhost_platform::process_identity(supervisor.id()).unwrap();
    assert_eq!(stale_owner.parent_id, std::process::id());
    assert_eq!(supervisor_identity.parent_id, std::process::id());
    // A different captured start time represents PID reuse without recycling an OS PID.
    stale_owner.started_at_micros -= 1;
    let reaper = thread::spawn(move || supervisor.wait().unwrap());
    let (sender, receiver) = mpsc::channel();
    let waiter = thread::spawn(move || {
        let result = wait_for_shutdown(
            Some(&stale_owner),
            Some(&supervisor_identity),
            Duration::from_secs(12),
        )
        .map_err(|error| error.to_string());
        sender.send(result).unwrap();
    });
    let early = receiver.recv_timeout(Duration::from_millis(2500));
    let still_waiting = matches!(early, Err(mpsc::RecvTimeoutError::Timeout));
    let replacement_alive = replacement.try_wait().unwrap().is_none();
    fs::write(root.join("supervisor.exit"), "exit").unwrap();
    let result = early.unwrap_or_else(|_| receiver.recv_timeout(Duration::from_secs(5)).unwrap());
    waiter.join().unwrap();
    let supervisor_status = reaper.join().unwrap();
    fs::write(root.join("replacement.exit"), "exit").unwrap();
    let replacement_status = replacement.wait().unwrap();
    fs::remove_dir_all(root).unwrap();

    assert!(
        still_waiting,
        "shutdown returned before supervisor exit: {result:?}"
    );
    assert!(result.is_ok(), "shutdown failed: {result:?}");
    assert!(
        replacement_alive && replacement_status.success(),
        "replacement was terminated"
    );
    assert!(supervisor_status.success());
}

#[test]
fn stalled_shutdown_terminates_the_captured_fixture_process() {
    const TEST: &str =
        "host_service::tests::stalled_shutdown_terminates_the_captured_fixture_process";
    if let Some(root) = env::var_os("CODEXHOST_STOP_TEST_ROOT") {
        fs::write(std::path::PathBuf::from(root).join("started"), "started").unwrap();
        loop {
            thread::sleep(Duration::from_millis(20));
        }
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!("codexhost-stalled-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let mut child = Command::new(env::current_exe().unwrap())
        .args(["--exact", TEST])
        .env("CODEXHOST_STOP_TEST_ROOT", &root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !root.join("started").exists() {
        assert!(Instant::now() < deadline, "fixture did not start");
        assert!(child.try_wait().unwrap().is_none());
        thread::sleep(Duration::from_millis(20));
    }
    let owner = codexhost_platform::process_identity(child.id()).unwrap();
    assert_eq!(super::SHUTDOWN_ESCALATION_DELAY, Duration::from_secs(8));
    assert!(wait_for_shutdown(Some(&owner), None, Duration::from_millis(1)).is_err());
    wait_for_shutdown(Some(&owner), None, Duration::from_secs(11)).unwrap();
    assert!(!child.wait().unwrap().success());
    fs::remove_dir_all(root).unwrap();
}

#[cfg(target_os = "macos")]
#[test]
fn serve_command_injects_macos_login_shell_path_under_minimal_path() {
    use std::os::unix::fs::PermissionsExt;

    const TEST: &str =
        "host_service::tests::serve_command_injects_macos_login_shell_path_under_minimal_path";
    const MARKER: &str = "CODEXHOST_TEST_HOST_SERVE_MACOS_PATH";
    if let Some(root) = env::var_os(MARKER) {
        let root = std::path::PathBuf::from(root);
        let options = super::Options {
            node: root.join("node"),
            runtime: root.join("host-runtime.mjs"),
            data: root.clone(),
            ready: None,
            reason: None,
            extras: Vec::new(),
        };
        let command = super::serve_command(&options, &root.join("node.ready")).unwrap();
        let path = command
            .get_envs()
            .find_map(|(key, value)| (key == "PATH").then_some(value))
            .flatten()
            .expect("PATH must be injected on macOS");
        assert_eq!(
            path,
            "/opt/homebrew/bin:/Users/example/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        );
        return;
    }

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!(
        "codexhost-host-path-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&root).unwrap();
    let fake_shell = root.join("zsh");
    fs::write(
        &fake_shell,
        "#!/bin/sh\nprintf '\\0CODEXHOST_LOGIN_PATH_V1\\0/opt/homebrew/bin:/Users/example/.local/bin:/usr/bin\\0'\n",
    )
    .unwrap();
    fs::set_permissions(&fake_shell, fs::Permissions::from_mode(0o755)).unwrap();

    let status = Command::new(env::current_exe().unwrap())
        .args(["--exact", TEST])
        .env(MARKER, &root)
        .env("HOME", &root)
        .env("SHELL", &fake_shell)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .status()
        .unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(status.success());
}

#[test]
fn serve_command_passes_node_runtime_flags_before_entrypoint() {
    let root = env::temp_dir().join(format!("codexhost-host-args-{}", std::process::id()));
    let runtime = root.join("host-runtime.mjs");
    let options = super::Options {
        node: root.join("node"),
        runtime: runtime.clone(),
        data: root.clone(),
        ready: None,
        reason: None,
        extras: Vec::new(),
    };
    let command = super::serve_command(&options, &root.join("node.ready")).unwrap();
    let args: Vec<_> = command.get_args().collect();
    let expected_entrypoint = codexhost_platform::node_entrypoint_path(&runtime);
    assert_eq!(
        &args[..3],
        [
            std::ffi::OsStr::new("--disable-warning=UNDICI-EHPA"),
            std::ffi::OsStr::new("--use-system-ca"),
            expected_entrypoint.as_os_str(),
        ]
    );
    #[cfg(target_os = "macos")]
    assert!(command.get_envs().any(|(key, value)| {
        key == crate::LAUNCHER_EXEC_DISCLAIMED_ENV && value == Some(std::ffi::OsStr::new("1"))
    }));
    #[cfg(not(target_os = "macos"))]
    assert!(
        !command
            .get_envs()
            .any(|(key, _)| key == crate::LAUNCHER_EXEC_DISCLAIMED_ENV)
    );
}

#[test]
fn stop_command_passes_optional_reason_only_when_specified() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!(
        "codexhost-stop-reason-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&root).unwrap();
    let node = root.join("node");
    let runtime = root.join("host-runtime.mjs");
    fs::write(&node, b"node").unwrap();
    fs::write(&runtime, b"runtime").unwrap();

    let base_args = vec![
        "--node".to_owned(),
        node.to_string_lossy().into_owned(),
        "--host-runtime".to_owned(),
        runtime.to_string_lossy().into_owned(),
        "--data".to_owned(),
        root.to_string_lossy().into_owned(),
    ];

    let plain_options = super::options(&base_args).unwrap();
    assert_eq!(plain_options.reason, None);
    let plain_cmd = super::stop_command(&plain_options);
    let plain_args: Vec<_> = plain_cmd.get_args().collect();
    assert_eq!(
        plain_args,
        vec![
            codexhost_platform::node_entrypoint_path(&runtime).into_os_string(),
            "--codexhost-shared-host".into(),
            "--data".into(),
            root.clone().into_os_string(),
            "--stop".into(),
        ]
    );

    let mut update_args = base_args.clone();
    update_args.extend(["--reason".to_owned(), "update".to_owned()]);
    let update_options = super::options(&update_args).unwrap();
    assert_eq!(update_options.reason.as_deref(), Some("update"));
    let update_cmd = super::stop_command(&update_options);
    let update_cmd_args: Vec<_> = update_cmd.get_args().collect();
    assert_eq!(
        update_cmd_args,
        vec![
            codexhost_platform::node_entrypoint_path(&runtime).into_os_string(),
            "--codexhost-shared-host".into(),
            "--data".into(),
            root.clone().into_os_string(),
            "--stop".into(),
            "--reason".into(),
            "update".into(),
        ]
    );

    let mut empty_reason_args = base_args;
    empty_reason_args.extend(["--reason".to_owned(), String::new()]);
    assert!(super::options(&empty_reason_args).is_err());

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn shutdown_stop_timeout_covers_escalation_and_tree_cleanup() {
    assert!(
        super::SHUTDOWN_STOP_TIMEOUT
            > super::SHUTDOWN_ESCALATION_DELAY + super::SHUTDOWN_TREE_CLEANUP_TIMEOUT
    );
    assert!(
        super::SHUTDOWN_STOP_TIMEOUT
            >= super::SHUTDOWN_ESCALATION_DELAY + super::SHUTDOWN_TREE_CLEANUP_MAX_WAIT
    );
}

#[test]
fn tree_cleanup_loop_retries_with_force_terminate_and_exits_within_bound() {
    // A real sleep can overrun the entire cleanup budget before the first retry.
    let elapsed = std::cell::Cell::new(Duration::ZERO);
    let advance = |duration| elapsed.set(elapsed.get() + duration);

    let mut forced = 0usize;
    super::wait_for_tree_cleanup_bounded(
        &mut forced,
        Duration::from_millis(500),
        Duration::from_millis(50),
        |_, _| Ok(()),
        |forced| *forced += 1,
        || elapsed.get(),
        advance,
    )
    .unwrap();
    assert_eq!(forced, 0);

    let mut state = (0usize, 0usize);
    super::wait_for_tree_cleanup_bounded(
        &mut state,
        Duration::from_millis(500),
        Duration::from_millis(50),
        |(attempts, _), _| {
            *attempts += 1;
            if *attempts == 1 {
                Err("child still alive".into())
            } else {
                Ok(())
            }
        },
        |(_, forced)| *forced += 1,
        || elapsed.get(),
        advance,
    )
    .unwrap();
    assert_eq!(state, (2, 1));

    let mut forced_stuck = 0usize;
    elapsed.set(Duration::ZERO);
    let max_wait = Duration::from_millis(120);
    let err = super::wait_for_tree_cleanup_bounded(
        &mut forced_stuck,
        max_wait,
        Duration::from_millis(40),
        |_, step| {
            advance(step.min(Duration::from_millis(25)));
            Err("descendant wedged".into())
        },
        |forced| {
            assert!(elapsed.get() < max_wait);
            *forced += 1;
        },
        || elapsed.get(),
        advance,
    )
    .unwrap_err();
    assert_eq!(elapsed.get(), max_wait);
    assert!(forced_stuck >= 1);
    assert!(err.to_string().contains("process-tree cleanup timed out"));
}

#[test]
fn cleanup_error_is_returned_only_for_the_matching_supervisor_identity() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!(
        "codexhost-cleanup-error-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&root).unwrap();
    let identity = codexhost_platform::process_identity(std::process::id()).unwrap();
    let mut wrong_pid = identity;
    wrong_pid.id += 1;
    let mut wrong_start = identity;
    wrong_start.started_at_micros += 1;

    super::publish_cleanup_error(
        &root,
        identity.id,
        identity.started_at_micros,
        "Shared Host process-tree cleanup timed out after 10000ms: wedged",
    );

    assert_eq!(super::take_cleanup_error(&root, None), None);
    assert_eq!(super::take_cleanup_error(&root, Some(&wrong_pid)), None);
    assert_eq!(super::take_cleanup_error(&root, Some(&wrong_start)), None);
    assert!(root.join(super::CLEANUP_ERROR_FILE).exists());

    assert_eq!(
        super::take_cleanup_error(&root, Some(&identity)).as_deref(),
        Some("Shared Host process-tree cleanup timed out after 10000ms: wedged")
    );
    assert!(!root.join(super::CLEANUP_ERROR_FILE).exists());
    assert_eq!(super::take_cleanup_error(&root, Some(&identity)), None);

    fs::remove_dir_all(root).unwrap();
}
