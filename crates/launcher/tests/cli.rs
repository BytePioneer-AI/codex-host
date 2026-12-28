use std::fs;
use std::io::{self, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn launcher_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_codexhost"))
}

/// Runs a binary this test just copied. On Linux a child forked by a parallel test can
/// briefly inherit the copy's write descriptor, so exec fails with ETXTBSY until it exits.
fn output_of_copied_binary(command: &mut Command) -> io::Result<Output> {
    let mut attempt = 0;
    loop {
        match command.output() {
            Err(error) if error.kind() == io::ErrorKind::ExecutableFileBusy && attempt < 50 => {
                attempt += 1;
                thread::sleep(Duration::from_millis(20));
            }
            result => return result,
        }
    }
}

#[cfg(target_os = "windows")]
#[test]
fn windows_taskbar_shortcut_tracks_portable_desktop_updates() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root =
        std::env::temp_dir().join(format!("codexhost taskbar {} {unique}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let resources = root.join("portable/resources");
    fs::create_dir_all(&resources).unwrap();
    let launcher = root.join("codexhost.exe");
    fs::copy(launcher_path(), &launcher).unwrap();
    fs::write(root.join("portable/ChatGPT.exe"), b"desktop").unwrap();
    fs::write(resources.join("codex.exe"), b"cli").unwrap();
    fs::write(resources.join("app.asar"), b"asar").unwrap();
    let menu = root.join("menu");
    let link = menu.join("ChatGPT (codexhost).lnk");
    let icon = root.join("codexhost/desktop-taskbar/desktop.ico");
    let run = |action| {
        let output = Command::new(&launcher)
            .args(["shortcut", action, "--windows-taskbar"])
            .env("LOCALAPPDATA", &root)
            .env("CODEXHOST_DATA_DIR", root.join("data"))
            .env("CODEXHOST_INSTALL_ROOT", root.join("portable"))
            .env("CODEXHOST_SHORTCUT_START_MENU_DIR", &menu)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    for version in [1, 2] {
        let bytes = [0, 0, 1, 0, version];
        fs::write(resources.join("chatgpt-app-light.ico"), bytes).unwrap();
        run("install");
        assert_eq!(fs::read(&icon).unwrap(), bytes);
    }
    let modified = |path: &PathBuf| fs::metadata(path).unwrap().modified().unwrap();
    let unchanged = (modified(&link), modified(&icon));
    run("install");
    assert_eq!(unchanged, (modified(&link), modified(&icon)));
    let helper = root.join("codexhost-start.exe");
    fs::write(&helper, b"helper").unwrap();
    run("install");
    fs::remove_file(&helper).unwrap();
    run("install");
    run("remove");
    assert!(!link.exists() && !icon.exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn production_launcher_uses_the_three_state_running_desktop_flow() {
    let source = fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/main.rs"))
        .expect("read Launcher source");
    assert!(source.contains("StartupState::RecoverStale"));
    assert!(source.contains("StartupState::CleanLaunch"));
    assert!(source.contains("StartupState::Attach"));
    assert!(source.contains("acquire_launcher_ownership"));
    assert!(source.contains("completely quit it before starting codexhost"));
    assert!(!source.contains("attach_unmanaged_desktop"));
    assert!(source.contains("RunningDesktopChoice::Cancel => return Ok(())"));
    assert!(source.contains(
        "let result = launch_gui(options, installation, interactive);\n    services::finish_launch(false);\n    result"
    ), "every GUI outcome, including cancellation, must join Web before returning");
}

#[test]
fn ssh_desktop_launch_records_startup_in_the_local_host_directory() {
    let root = std::env::temp_dir().join(format!("codexhost-ssh-launch-{}", std::process::id()));
    let remote = root.join("remote");
    let custom = root.join("local host");
    for (index, shared) in [custom.clone(), PathBuf::from("relative")]
        .iter()
        .enumerate()
    {
        let home = root.join(index.to_string());
        let local = if index == 0 {
            custom.clone()
        } else {
            home.join(".codexhost")
        };
        // Stop at argument parsing, before starting Desktop or any services.
        let output = Command::new(launcher_path())
            .args(["launch", "--invalid-launch-option"])
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .env("CODEXHOST_DATA_DIR", &remote)
            .env("CODEXHOST_SHARED_DATA_DIR", shared)
            .env("CODEXHOST_REMOTE_SSH_MANAGED", "1")
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(local.join("diagnostics/launcher-startup-v1.json").is_file());
        assert!(!remote.exists());
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn production_launcher_rejects_the_gate_probe_command() {
    let output = Command::new(launcher_path())
        .arg("probe")
        .output()
        .expect("run launcher");
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("codexhost inspect"));
    assert!(stderr.contains("codexhost launch"));
    assert!(!stderr.contains("codexhost probe"));
}

#[test]
fn production_launcher_rejects_the_removed_process_stop_command() {
    let output = Command::new(launcher_path())
        .args([
            "process-stop",
            "--name",
            "codexhost-nonexistent-test-process",
        ])
        .output()
        .expect("run launcher");
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("codexhost inspect"));
    assert!(!stderr.contains("native process stop"));
}

#[test]
fn production_launcher_resolves_resources_beside_its_installed_location() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time")
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codexhost release layout {} {unique}",
        std::process::id()
    ));
    let bin = root.join("bin");
    fs::create_dir_all(&bin).expect("create release bin directory");
    let source = launcher_path();
    let installed = bin.join(source.file_name().expect("launcher file name"));
    fs::copy(&source, &installed).expect("copy installed launcher");

    let output = output_of_copied_binary(
        Command::new(&installed)
            .args(["launch"])
            .env("HOME", &root)
            .env("USERPROFILE", &root)
            .env("LOCALAPPDATA", &root)
            .env("CODEXHOST_WEB_SERVICE", "0")
            .env("CODEXHOST_DATA_DIR", root.join("data"))
            .env("CODEXHOST_CONSOLE", "0")
            .env("CODEXHOST_INSTALL_ROOT", root.join("missing-desktop")),
    )
    .expect("run installed launcher");
    fs::remove_dir_all(&root).expect("remove release layout");

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("bundled Shim"), "{stderr}");
    assert!(stderr.contains("libexec"));
    assert!(stderr.contains("codexhost-shim"));
    assert!(!stderr.contains("--shim is required"));
}

#[cfg(target_os = "macos")]
#[test]
fn finder_launch_resolves_standard_app_resources_for_installed_codex_without_a_shell() {
    use std::os::unix::fs::PermissionsExt;

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time")
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codexhost installed app {} {unique}",
        std::process::id()
    ));
    let macos = root.join("codexhost.app/Contents/MacOS");
    fs::create_dir_all(&macos).expect("create app executable directory");
    let installed = macos.join("codexhost");
    fs::copy(launcher_path(), &installed).expect("copy app launcher");
    let codex = root.join("Codex.app");
    fs::create_dir_all(codex.join("Contents/MacOS")).unwrap();
    fs::create_dir_all(codex.join("Contents/Resources")).unwrap();
    fs::write(codex.join("Contents/Info.plist"), r#"<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string><key>CFBundleExecutable</key><string>Codex</string><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundleVersion</key><string>1</string></dict></plist>"#).unwrap();
    fs::write(codex.join("Contents/Resources/app.asar"), "fixture").unwrap();
    for file in ["Contents/MacOS/Codex", "Contents/Resources/codex"] {
        let executable = codex.join(file);
        fs::write(&executable, [0xcf, 0xfa, 0xed, 0xfe]).unwrap();
        fs::set_permissions(executable, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let output = output_of_copied_binary(
        Command::new(&installed)
            .env_remove("SSH_CONNECTION")
            .env_remove("SSH_TTY")
            .env_remove("CODEXHOST_DESKTOP_SHELL_PATH")
            .env("HOME", &root)
            .env("CODEXHOST_WEB_SERVICE", "0")
            .env("CODEXHOST_DATA_DIR", root.join("data"))
            .env("CODEXHOST_CONSOLE", "0")
            .env("CODEXHOST_INSTALL_ROOT", &codex),
    )
    .expect("run Finder-style launcher");
    fs::remove_dir_all(&root).expect("remove app layout");

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("bundled Shim"), "{stderr}");
    assert!(stderr.contains("Contents/Resources/libexec/codexhost-shim"));
    assert!(!stderr.contains("invalid launcher arguments"));
}

#[cfg(target_os = "macos")]
#[test]
fn npm_launch_starts_recovery_console_without_desktop_or_bundled_node() {
    use std::os::unix::fs::PermissionsExt;

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codexhost npm console {} {unique}",
        std::process::id()
    ));
    let bin = root.join("bin");
    fs::create_dir_all(&bin).unwrap();
    let installed = bin.join("codexhost");
    fs::copy(launcher_path(), &installed).unwrap();
    let host_runtime = root.join("host-runtime.mjs");
    fs::write(&host_runtime, "fixture").unwrap();
    fs::write(root.join("console-server.mjs"), "fixture").unwrap();
    let node = root.join("npm-node");
    let calls = root.join("calls");
    fs::write(&node, "#!/bin/sh\nprintf '%s\n' \"$4\" >> \"$TEST_CONSOLE_CALLS\"\necho 'codexhost console: http://127.0.0.1:4399/'\n").unwrap();
    fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();

    let output = output_of_copied_binary(
        Command::new(&installed)
            .args(["launch", "--host-runtime"])
            .arg(&host_runtime)
            .env("HOME", &root)
            .env("CODEXHOST_WEB_SERVICE", "0")
            .env("CODEXHOST_DATA_DIR", root.join("data"))
            .env("CODEXHOST_INSTALL_ROOT", root.join("missing-desktop"))
            .env("CODEXHOST_CONSOLE", "1")
            .env("CODEXHOST_NPM_NODE_PATH", &node)
            .env("TEST_CONSOLE_CALLS", &calls),
    )
    .unwrap();
    let calls = fs::read_to_string(calls).unwrap_or_default();
    fs::remove_dir_all(&root).unwrap();

    assert!(!output.status.success());
    assert!(calls.lines().any(|action| action == "ensure"), "{calls}");
    assert!(String::from_utf8_lossy(&output.stderr).contains("bundled Shim"));
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains("codexhost console: http://127.0.0.1:4399/")
    );
}

#[test]
fn npm_diagnostic_console_can_open_without_an_inherited_node_path() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codexhost diagnostic console {} {unique}",
        std::process::id()
    ));
    let bin = root.join("bin");
    let app = root.join("app");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&app).unwrap();
    let source = launcher_path();
    let installed = bin.join(source.file_name().unwrap());
    fs::copy(source, &installed).unwrap();
    fs::write(
        app.join("console-server.mjs"),
        "console.log(process.argv[2]);",
    )
    .unwrap();
    let metadata = app.join("codexhost-distribution.json");
    fs::write(&metadata, r#"{"schemaVersion":1,"distribution":"npm"}"#).unwrap();

    let output = |node| {
        let mut command = Command::new(&installed);
        command
            .arg("console")
            .env("CODEXHOST_DATA_DIR", root.join("data"))
            .env_remove("CODEXHOST_NPM_NODE_PATH");
        if let Some(node) = node {
            command.env("CODEXHOST_NPM_NODE_PATH", node);
        }
        output_of_copied_binary(&mut command).expect("run installed diagnostic console")
    };
    let without_override = output(None);
    let with_stale_override = output(Some(root.join("removed-node").join("node")));
    fs::write(
        &metadata,
        r#"{"schemaVersion":1,"distribution":"installer"}"#,
    )
    .unwrap();
    let native_without_runtime = output(None);
    fs::remove_dir_all(&root).unwrap();

    for result in [without_override, with_stale_override] {
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&result.stdout).trim(), "open");
    }
    assert!(!native_without_runtime.status.success());
}

#[test]
fn help_prints_usage_to_stdout_and_succeeds() {
    for argument in ["--help", "-h", "help"] {
        let output = Command::new(launcher_path())
            .arg(argument)
            .output()
            .expect("run launcher");
        assert!(output.status.success(), "{argument}");
        assert!(output.stderr.is_empty(), "{argument}");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.starts_with("usage:\n"), "{argument}");
        for command in [
            "codexhost --version",
            "codexhost app [--onboarding | --install-runtime [--force]]",
            "codexhost launch-prefs get --json",
            "codexhost desktop-screenshot",
            "codexhost host info|list ...",
            "codexhost project list ...",
            "codexhost harness list|inspect ...",
            "codexhost thread send|cancel|read|wait|answer|watch|watches|list|file ...",
            "codexhost client add|list|set|remove ...",
            "codexhost events ...",
            "codexhost broker install|status|stop|uninstall",
        ] {
            assert!(stdout.contains(command), "{argument}: {command}");
        }
    }
}

#[test]
fn native_subcommand_help_succeeds_without_starting_services() {
    let root = std::env::temp_dir().join(format!("codexhost-help-{}", std::process::id()));
    let runtime = root.join("missing-runtime");
    let runtime = runtime.to_str().unwrap();
    for (arguments, synopsis) in [
        (&["web"][..], "codexhost web [--background]"),
        (&["launch"], "codexhost launch ["),
        (&["inspect"], "codexhost inspect [--json]"),
        (&["status"], "codexhost status"),
        (&["stop"], "codexhost stop ["),
        (
            &["app"],
            "codexhost app [--onboarding | --install-runtime [--force]]",
        ),
        (&["launch-prefs"], "codexhost launch-prefs get --json"),
        (&["autostart"], "codexhost autostart on|off|status"),
        (
            &["shortcut"],
            "codexhost shortcut install|remove|status [--json]\n  codexhost shortcut install|remove --windows-taskbar",
        ),
        (&["console"], "codexhost console"),
        (&["update"], "codexhost update"),
        (&["desktop-screenshot"], "codexhost desktop-screenshot"),
        (&["stop-for-update"], "codexhost stop-for-update ["),
        (&["open-file"], "codexhost open-file <file>"),
        (&["reveal-file"], "codexhost reveal-file <absolute-path>"),
        (&["open-loopback-url"], "codexhost open-loopback-url"),
        (&["proxy-environment"], "codexhost proxy-environment"),
        (
            &["web-service"],
            "codexhost web-service <ensure|stop|serve>",
        ),
        // npm puts its runtime options ahead of the user's arguments.
        (
            &[
                "web",
                "--node",
                runtime,
                "--host-runtime",
                runtime,
                "--web-runtime",
                runtime,
                "--background",
            ],
            "codexhost web [--background]",
        ),
        (
            &[
                "launch",
                "--shim",
                runtime,
                "--host-runtime",
                runtime,
                "--desktop-controller",
                runtime,
                "--renderer",
                runtime,
            ],
            "codexhost launch [",
        ),
    ] {
        for flag in ["--help", "-h"] {
            let output = Command::new(launcher_path())
                .args(arguments)
                .arg(flag)
                .env("HOME", &root)
                .env("USERPROFILE", &root)
                .env("CODEXHOST_DATA_DIR", &root)
                .env("CODEXHOST_CONSOLE", "0")
                .output()
                .expect("run launcher");
            let wrote_data = root.exists();
            if wrote_data {
                fs::remove_dir_all(&root).expect("remove test data");
            }
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert_eq!(
                output.status.code(),
                Some(0),
                "{arguments:?} {flag}: {stderr}"
            );
            assert!(stderr.is_empty(), "{arguments:?} {flag}: {stderr}");
            assert!(
                stdout.starts_with(&format!("usage: {synopsis}")),
                "{stdout}"
            );
            assert!(!wrote_data, "{arguments:?} {flag} wrote startup data");
        }
    }
}

#[test]
fn desktop_screenshot_rejects_invalid_arguments_before_capturing() {
    for arguments in [
        &["desktop-screenshot", "--output", "untrusted.png"][..],
        &["desktop-screenshot", "--display", "not-a-number"],
        &["desktop-screenshot", "--display"],
        &["desktop-screenshot", "--list-displays", "--display", "1"],
    ] {
        let output = Command::new(launcher_path())
            .args(arguments)
            .output()
            .expect("run launcher");
        assert!(!output.status.success(), "{arguments:?}");
        assert!(output.stdout.is_empty(), "{arguments:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("desktop-screenshot"),
            "{arguments:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn version_prints_the_plain_release_version() {
    for argument in ["--version", "-V", "-v"] {
        let output = Command::new(launcher_path())
            .arg(argument)
            .output()
            .expect("run launcher");
        assert!(output.status.success(), "{argument}");
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            format!("{}\n", env!("CARGO_PKG_VERSION")),
            "{argument}"
        );
    }
    let output = Command::new(launcher_path())
        .args(["--version", "extra"])
        .output()
        .expect("run launcher");
    assert_eq!(output.status.code(), Some(1));
}

#[cfg(unix)]
#[test]
fn onboarding_shell_launch_records_that_the_host_chain_was_not_started() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time")
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codexhost onboarding diagnostics {} {unique}",
        std::process::id()
    ));
    fs::create_dir_all(&root).expect("create fixture directory");
    let shell = PathBuf::from("/usr/bin/true");
    assert!(
        shell.is_file(),
        "expected the harmless Unix fixture executable"
    );
    let data = root.join("data");

    let output = Command::new(launcher_path())
        .args(["app", "--onboarding"])
        .env("HOME", &root)
        .env("CODEXHOST_DATA_DIR", &data)
        .env("CODEXHOST_DESKTOP_SHELL_PATH", &shell)
        .env("CODEXHOST_CONSOLE", "0")
        .env("CODEXHOST_WEB_SERVICE", "0")
        .env("DISPLAY", ":codexhost-test")
        .env_remove("SSH_CONNECTION")
        .env_remove("SSH_TTY")
        .output()
        .expect("run isolated onboarding launch");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    let record_path = data.join("diagnostics/launcher-startup-v1.json");
    let document: serde_json::Value =
        serde_json::from_slice(&fs::read(record_path).expect("read startup diagnostic"))
            .expect("parse startup diagnostic");
    let record = &document["records"][0];
    assert_eq!(record["outcome"], "ready");
    let stages = record["stages"].as_array().expect("startup stages");
    assert_eq!(
        stages.last().expect("onboarding stage")["name"],
        "Desktop Shell onboarding launched"
    );
    assert!(record["desktop"].is_null());

    fs::remove_dir_all(&root).expect("remove fixture directory");
}

#[test]
fn broker_without_a_subcommand_prints_broker_usage() {
    // The npm wrapper appends its runtime options after the user's broker arguments.
    let injected = ["--node", "/usr/bin/node", "--host-runtime", "/opt/host.mjs"];
    for user in [&[][..], &["--help"], &["-h"], &["help"]] {
        for with_injected in [false, true] {
            let mut command = Command::new(launcher_path());
            command.arg("broker").args(user);
            if with_injected {
                command.args(injected);
            }
            let output = command.output().expect("run launcher");
            assert!(output.status.success(), "{user:?} {with_injected}");
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                stdout.starts_with("usage: codexhost broker install|status|stop|uninstall"),
                "{user:?} {with_injected}"
            );
        }
    }
}

#[test]
fn unknown_commands_remain_errors() {
    let injected = ["--node", "/usr/bin/node", "--host-runtime", "/opt/host.mjs"];
    let bogus_option_with_injected: Vec<&str> =
        ["broker", "--bogus"].into_iter().chain(injected).collect();
    for arguments in [
        &["bogus"][..],
        &["broker", "bogus"],
        &["broker", "nonexistent", "--help"],
        &["broker", "nonexistent", "-h"],
        &["broker", "--bogus"],
        bogus_option_with_injected.as_slice(),
    ] {
        let output = Command::new(launcher_path())
            .args(arguments)
            .output()
            .expect("run launcher");
        assert_eq!(output.status.code(), Some(1), "{arguments:?}");
        assert!(output.stdout.is_empty(), "{arguments:?}");
    }
}

#[test]
fn internal_ssh_askpass_handles_success_cancellation_and_ssrf_rejection() {
    // 1. Success path (even when HTTP_PROXY is set and prompt looks like "--help").
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
    let addr = listener.local_addr().expect("local addr");
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept askpass");
        let mut req = [0_u8; 4096];
        let count = stream.read(&mut req).expect("read request");
        let text = String::from_utf8_lossy(&req[..count]);
        assert!(text.contains("Authorization: Bearer askpass-secret-token\r\n"));
        assert!(text.ends_with(r#"{"prompt":"--help"}"#));
        let body = r#"{"ok":true,"response":"yes"}"#;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        stream
            .write_all(response.as_bytes())
            .expect("write response");
    });

    let output = Command::new(launcher_path())
        .args(["internal", "ssh-askpass", "--help"])
        .env(
            "CODEXHOST_SSH_ASKPASS_URL",
            format!("http://{addr}/askpass"),
        )
        .env("CODEXHOST_SSH_ASKPASS_TOKEN", "askpass-secret-token")
        .env("HTTP_PROXY", "http://127.0.0.1:1")
        .env("ALL_PROXY", "http://127.0.0.1:1")
        .output()
        .expect("run ssh-askpass");
    server.join().expect("join server");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"yes\n");
    assert!(output.stderr.is_empty());

    // 2. Cancellation path: empty stdout, non-zero exit, no secret in stderr.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind cancel listener");
    let addr = listener.local_addr().expect("local addr");
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept cancel");
        let mut req = [0_u8; 4096];
        let _ = stream.read(&mut req);
        let body = r#"{"ok":false}"#;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(response.as_bytes());
    });

    let cancelled = Command::new(launcher_path())
        .args(["internal", "ssh-askpass", "Password: "])
        .env(
            "CODEXHOST_SSH_ASKPASS_URL",
            format!("http://{addr}/askpass"),
        )
        .env("CODEXHOST_SSH_ASKPASS_TOKEN", "cancel-secret-token")
        .output()
        .expect("run cancelled ssh-askpass");
    server.join().expect("join cancel server");
    assert!(!cancelled.status.success());
    assert!(cancelled.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&cancelled.stderr).contains("cancel-secret-token"));

    // 3. Non-loopback URL rejected (SSRF guard).
    let rejected = Command::new(launcher_path())
        .args(["internal", "ssh-askpass", "Password: "])
        .env(
            "CODEXHOST_SSH_ASKPASS_URL",
            "http://example.com:4400/askpass",
        )
        .env("CODEXHOST_SSH_ASKPASS_TOKEN", "ssrf-secret-token")
        .output()
        .expect("run rejected ssh-askpass");
    assert!(!rejected.status.success());
    assert!(rejected.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&rejected.stderr).contains("ssrf-secret-token"));
}

#[test]
fn web_ssh_handshake_help_supports_direct_and_npm_injected_options() {
    for args in [
        &["web", "ssh-handshake", "--help"][..],
        &[
            "web",
            "--node",
            "/usr/bin/node",
            "--host-runtime",
            "/opt/host.mjs",
            "--web-runtime",
            "/opt/web.mjs",
            "ssh-handshake",
            "--help",
        ],
    ] {
        let output = Command::new(launcher_path())
            .args(args)
            .output()
            .expect("run ssh-handshake help");
        assert!(output.status.success(), "{args:?}");
        assert!(output.stderr.is_empty(), "{args:?}");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.starts_with("usage: codexhost web ssh-handshake [--data <dir>] [--json]"),
            "{stdout}"
        );
    }
}

#[cfg(unix)]
#[test]
fn internal_exec_disclaimed_validates_arguments_and_replaces_process_in_place() {
    use std::process::Stdio;

    for invalid in [
        &["internal", "exec-disclaimed"][..],
        &["internal", "exec-disclaimed", "/bin/echo"][..],
        &["internal", "exec-disclaimed", "--"][..],
        &["internal", "exec-disclaimed", "--", "relative/echo"][..],
    ] {
        let output = Command::new(launcher_path())
            .args(invalid)
            .output()
            .expect("run invalid exec-disclaimed");
        assert!(!output.status.success(), "{invalid:?}");
    }

    let mut child = Command::new(launcher_path())
        .args([
            "internal",
            "exec-disclaimed",
            "--",
            "/bin/sh",
            "-c",
            "body=$(cat); printf 'PID:%s ARG:%s BODY:%s' \"$$\" \"$1\" \"$body\"; exit 17",
            "--",
            "--help",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn exec-disclaimed");
    let spawned_pid = child.id();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"payload")
        .expect("write stdin");
    let output = child.wait_with_output().expect("wait exec-disclaimed");
    assert_eq!(output.status.code(), Some(17));
    assert!(
        output.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        format!("PID:{spawned_pid} ARG:--help BODY:payload")
    );
}
