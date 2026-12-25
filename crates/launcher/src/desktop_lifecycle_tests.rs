use super::*;
use crate::runtime_instance::write_descriptor;
use std::net::TcpListener;
use std::process::{Command, Stdio};

const FIXTURE: &str = "CODEXHOST_LIFECYCLE_FIXTURE";

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(random_nonce().unwrap());
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(12)
}
fn listen() -> TcpListener {
    TcpListener::bind(("127.0.0.1", 0)).unwrap()
}
fn snapshot(pid: u32) -> ProcessSnapshot {
    process_snapshot(pid).unwrap()
}
fn descriptor(port: u16) -> RuntimeDescriptor {
    RuntimeDescriptor::new(std::process::id(), port, random_nonce().unwrap()).unwrap()
}

impl Lifecycle {
    fn fixture_record(&self, owner: &Owner) {
        self.store()
            .publish(RECORD, &serde_json::to_vec(owner).unwrap())
            .unwrap();
    }

    fn refuse(&self, root: &Path, reason: &str) {
        let error = self
            .reconcile(root, true, deadline())
            .unwrap_err()
            .to_string();
        assert!(error.contains(reason), "{error}");
    }
}

#[test]
fn refuses_unverified_live_generations_and_cleans_ended_ones() {
    let temp = Temp::new();
    let lifecycle = Lifecycle::open(&temp.0.join("runtime.json"), true).unwrap();
    let _op = lifecycle.lock(deadline()).unwrap();
    let _guard = lifecycle.launcher_guard().unwrap().unwrap();
    let listener = listen();
    let descriptor = descriptor(listener.local_addr().unwrap().port());
    let mut reused = Instance::from(&snapshot(descriptor.launcher_pid));
    reused.started_at_micros -= 1;
    let mut owner = Owner {
        descriptor,
        data: temp.0.clone(),
        launcher: reused.clone(),
        controller: Instance {
            pid: i32::MAX as u32,
            ..reused.clone()
        },
        desktop: Instance {
            pid: i32::MAX as u32 - 1,
            ..reused.clone()
        },
        key: [1; 32],
    };
    for (data, image, reason) in [
        (
            Path::new("/old/data"),
            reused.executable.as_path(),
            "different CODEXHOST_DATA_DIR",
        ),
        (
            &temp.0,
            Path::new("/old/installation"),
            "different installation",
        ),
        (&temp.0, &reused.executable, "identity does not match"),
    ] {
        owner.launcher.executable = image.into();
        lifecycle.fixture_record(&owner);
        lifecycle.refuse(data, reason);
    }
    drop(listener);
    owner.launcher.executable = "/old/installation".into();
    lifecycle.fixture_record(&owner);
    let replacement = RuntimeDescriptor {
        nonce: random_nonce().unwrap(),
        ..owner.descriptor.clone()
    };
    write_descriptor(&lifecycle.descriptor, &replacement).unwrap();
    lifecycle.refuse(&temp.0, "generation do not match");
    assert_eq!(
        read_descriptor(&lifecycle.descriptor).unwrap(),
        Some(replacement)
    );
    write_descriptor(&lifecycle.descriptor, &owner.descriptor).unwrap();
    assert!(lifecycle.reconcile(&temp.0, true, deadline()).unwrap());
    assert!(!lifecycle.reconcile(&temp.0, true, deadline()).unwrap());
}

#[test]
fn launcher_fixture() {
    let Some(root) = std::env::var_os(FIXTURE).map(PathBuf::from) else {
        return;
    };
    let bundle = std::env::var_os("CODEXHOST_TEST_CONTROLLER_BUNDLE").unwrap();
    let legacy = root.join("legacy").exists();
    let managed = root.join("managed").exists();
    let path = root.join("runtime.json");
    let lifecycle = Lifecycle::open(&path, true).unwrap();
    let _guard = lifecycle.launcher_guard().unwrap().unwrap();
    let operation = lifecycle.lock(deadline()).unwrap();
    let port = listen().local_addr().unwrap().port();
    let descriptor = descriptor(port);
    let renderer = root.join("renderer.js");
    fs::write(&renderer, "void 0;").unwrap();
    fs::write(
        root.join("watchdog.mjs"),
        "setTimeout(() => process.exit(0), 20_000).unref();",
    )
    .unwrap();
    let mut command = Command::new("node");
    command
        .current_dir(&root)
        .args(["--import", "./watchdog.mjs"])
        .arg(bundle)
        .arg("--renderer")
        .arg(renderer)
        .args([
            "--renderer-cdp-endpoint",
            &format!("http://127.0.0.1:{port}"),
            "--attachment-port",
            &port.to_string(),
            "--attachment-nonce",
            &descriptor.nonce,
        ])
        .env(
            "CODEXHOST_CONTROLLER_LIFECYCLE",
            if legacy { "0" } else { "1" },
        )
        .env("CODEXHOST_DATA_DIR", &root)
        .env("HOME", &root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let mut child = codexhost_platform::spawn_supervised(&mut command).unwrap();
    // Intentionally no Desktop executable is started. Only the orphaned Node is real.
    if !legacy {
        let controller = snapshot(child.id());
        let absent = ProcessSnapshot {
            id: i32::MAX as u32,
            executable: root.join("desktop"),
            ..controller.clone()
        };
        let published = lifecycle
            .record_start(descriptor.clone(), &root, &absent, &controller)
            .unwrap();
        published.bootstrap(child.take_stdin().unwrap()).unwrap();
        if !managed {
            wait_until(deadline(), || Ok(!port_closed(port)?)).unwrap();
            write_descriptor(&path, &descriptor).unwrap();
            std::process::exit(0);
        }
        use rustix::process::{Pid, Signal, kill_process};
        kill_process(
            Pid::from_raw(child.id().try_into().unwrap()).unwrap(),
            Signal::STOP,
        )
        .unwrap();
        drop(operation);
        assert!(
            !crate::wait_for_controller_ready(&mut child, Duration::from_secs(120), || published
                .stopping())
            .unwrap()
        );
        crate::stop_desktop_controller(&mut child).unwrap();
        return;
    }
    wait_until(deadline(), || {
        Ok(root
            .join("diagnostics/desktop-controller-v1.json")
            .is_file()
            && !port_closed(port)?)
    })
    .unwrap();
    write_descriptor(&path, &descriptor).unwrap();
    drop(operation);
    child.wait().unwrap();
}

#[test]
#[ignore = "requires the release bundle; exercised by Unix recovery CI"]
fn recovers_release_controller() {
    for mode in ["legacy", "orphan", "managed"] {
        let temp = Temp::new();
        let path = temp.0.join("runtime.json");
        fs::write(temp.0.join(mode), b"").unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "desktop_lifecycle::tests::launcher_fixture"])
            .env(FIXTURE, &temp.0)
            .spawn()
            .unwrap();
        let orphan = mode == "orphan";
        if orphan {
            assert!(child.wait().unwrap().success());
        }
        let lifecycle = Lifecycle::open(&path, true).unwrap();
        wait_until(deadline(), || {
            Ok(path.exists() || lifecycle.read()?.is_some())
        })
        .unwrap();
        let _operation = lifecycle.lock(deadline()).unwrap();
        let guard = lifecycle.launcher_guard().unwrap();
        assert_eq!(guard.is_some(), orphan);
        let reaper = (!orphan).then(|| thread::spawn(move || child.wait().unwrap()));
        if orphan {
            let owner = lifecycle.read().unwrap().unwrap();
            lifecycle.store().remove(RECORD).unwrap();
            lifecycle.refuse(&temp.0, "lsof");
            lifecycle.fixture_record(&Owner {
                desktop: (&snapshot(std::process::id())).into(),
                ..owner.clone()
            });
            lifecycle.refuse(&temp.0, "Desktop is still running");
            lifecycle.fixture_record(&Owner {
                key: [0; 32],
                ..owner.clone()
            });
            lifecycle.refuse(&temp.0, "did not prove");
            lifecycle.fixture_record(&owner);
        }
        assert!(lifecycle.reconcile(&temp.0, orphan, deadline()).unwrap());
        assert!(!path.exists() && lifecycle.read().unwrap().is_none());
        if let Some(reaper) = reaper {
            assert!(reaper.join().unwrap().success());
        }
    }
}

#[test]
fn matches_replaced_linux_executable_only_when_unlinked() {
    let temp = Temp::new();
    let expected = temp.0.join("codexhost");
    fs::write(&expected, b"new").unwrap();
    let expected_canonical = expected.canonicalize().unwrap();
    let deleted = PathBuf::from(format!("{} (deleted)", expected.display()));
    assert_eq!(
        stripped_deleted_executable(&deleted).as_deref(),
        Some(expected.as_path())
    );
    assert!(is_current_installation_for(&deleted, &expected_canonical, true).unwrap());
    #[cfg(target_os = "linux")]
    assert!(same_executable(&expected, &deleted));
    let other = temp.0.join("other-codexhost (deleted)");
    assert_ne!(
        stripped_deleted_executable(&other).as_deref(),
        Some(expected.as_path())
    );
    // A dangling symlink named "... (deleted)" must not masquerade as an unlinked binary.
    std::os::unix::fs::symlink(temp.0.join("missing"), &deleted).unwrap();
    assert_eq!(stripped_deleted_executable(&deleted), None);
    assert!(!same_executable(&expected, &deleted));
    assert!(is_current_installation_for(&deleted, &expected_canonical, true).is_err());
    fs::remove_file(&deleted).unwrap();
    // A literal file on disk named "... (deleted)" must not masquerade as an unlinked binary.
    fs::write(&deleted, b"spoof").unwrap();
    assert_eq!(stripped_deleted_executable(&deleted), None);
    assert!(!same_executable(&expected, &deleted));
    assert!(!is_current_installation_for(&deleted, &expected_canonical, true).unwrap());
}

struct ChildGuard(std::process::Child);
impl ChildGuard {
    fn spawn_sleeper() -> Self {
        let child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        Self(child)
    }
}
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn closed_port() -> u16 {
    let listener = listen();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    port
}

fn dead_instance(pid: u32, executable: PathBuf) -> Instance {
    Instance {
        pid,
        started_at_micros: 1,
        executable,
    }
}

fn build_owner(data: &Path, port: u16, launcher_exe: PathBuf, desktop: Instance) -> Owner {
    let launcher_pid = i32::MAX as u32 - 2;
    Owner {
        descriptor: RuntimeDescriptor::new(launcher_pid, port, random_nonce().unwrap()).unwrap(),
        data: data.canonicalize().unwrap(),
        launcher: dead_instance(launcher_pid, launcher_exe),
        controller: dead_instance(i32::MAX as u32 - 1, PathBuf::from("/usr/bin/node")),
        desktop,
        key: [7; 32],
    }
}

#[test]
fn update_ignores_foreign_detached_desktop_with_dead_launcher_and_controller() {
    let runtime = Temp::new();
    let foreign_data = Temp::new();
    let current_data = Temp::new();
    let descriptor_path = runtime.0.join("runtime.json");
    let lifecycle = Lifecycle::open(&descriptor_path, true).unwrap();
    let mut desktop_child = ChildGuard::spawn_sleeper();
    let desktop = Instance::from(&snapshot(desktop_child.0.id()));
    let owner = build_owner(
        &foreign_data.0,
        closed_port(),
        PathBuf::from("/other/worktree/target/debug/codexhost"),
        desktop,
    );
    lifecycle.fixture_record(&owner);
    // Even a mismatched leftover descriptor on disk must not block an unrelated update.
    let mismatched = RuntimeDescriptor {
        nonce: random_nonce().unwrap(),
        ..owner.descriptor.clone()
    };
    write_descriptor(&descriptor_path, &mismatched).unwrap();

    assert!(!running_for_update_at(&descriptor_path, &current_data.0).unwrap());
    assert!(!stop_managed_at(&descriptor_path, &current_data.0).unwrap());
    assert!(lifecycle.read().unwrap().as_ref() == Some(&owner));
    assert!(desktop_child.0.try_wait().unwrap().is_none());
    assert!(owner.desktop.live().unwrap().is_some());
}

#[test]
fn update_ignores_active_foreign_data_from_different_installation() {
    let runtime = Temp::new();
    let foreign_data = Temp::new();
    let current_data = Temp::new();
    let descriptor_path = runtime.0.join("runtime.json");
    let lifecycle = Lifecycle::open(&descriptor_path, true).unwrap();
    let listener = listen();
    let port = listener.local_addr().unwrap().port();
    let _foreign_guard = lifecycle.launcher_guard().unwrap().unwrap();
    let owner = build_owner(
        &foreign_data.0,
        port,
        PathBuf::from("/other/worktree/target/debug/codexhost"),
        dead_instance(i32::MAX as u32, PathBuf::from("/Applications/Codex.app")),
    );
    lifecycle.fixture_record(&owner);
    let mismatched = RuntimeDescriptor {
        nonce: random_nonce().unwrap(),
        ..owner.descriptor.clone()
    };
    write_descriptor(&descriptor_path, &mismatched).unwrap();

    assert!(!running_for_update_at(&descriptor_path, &current_data.0).unwrap());
    assert!(!stop_managed_at(&descriptor_path, &current_data.0).unwrap());
    assert!(lifecycle.read().unwrap().as_ref() == Some(&owner));
    assert!(!port_closed(port).unwrap());
}

#[test]
fn update_rejects_active_foreign_data_from_same_installation() {
    let runtime = Temp::new();
    let foreign_data = Temp::new();
    let current_data = Temp::new();
    let descriptor_path = runtime.0.join("runtime.json");
    let lifecycle = Lifecycle::open(&descriptor_path, true).unwrap();
    let listener = listen();
    let port = listener.local_addr().unwrap().port();
    let current_exe = std::env::current_exe().unwrap().canonicalize().unwrap();
    let owner = build_owner(
        &foreign_data.0,
        port,
        current_exe,
        dead_instance(i32::MAX as u32, PathBuf::from("/Applications/Codex.app")),
    );
    lifecycle.fixture_record(&owner);

    let foreign_display = foreign_data.0.display().to_string();
    for error in [
        running_for_update_at(&descriptor_path, &current_data.0)
            .unwrap_err()
            .to_string(),
        stop_managed_at(&descriptor_path, &current_data.0)
            .unwrap_err()
            .to_string(),
    ] {
        assert!(error.contains("different CODEXHOST_DATA_DIR"), "{error}");
        assert!(error.contains(&foreign_display), "{error}");
        assert!(error.contains(&owner.launcher.pid.to_string()), "{error}");
        assert!(error.contains("no GUI action taken"), "{error}");
    }
}

#[test]
fn update_ignores_same_data_detached_desktop_with_dead_launcher_and_controller() {
    let runtime = Temp::new();
    let data = Temp::new();
    let descriptor_path = runtime.0.join("runtime.json");
    let lifecycle = Lifecycle::open(&descriptor_path, true).unwrap();
    let mut desktop_child = ChildGuard::spawn_sleeper();
    let desktop = Instance::from(&snapshot(desktop_child.0.id()));
    let current_exe = std::env::current_exe().unwrap().canonicalize().unwrap();
    let owner = build_owner(&data.0, closed_port(), current_exe, desktop);
    lifecycle.fixture_record(&owner);

    assert!(!running_for_update_at(&descriptor_path, &data.0).unwrap());
    assert!(!stop_managed_at(&descriptor_path, &data.0).unwrap());
    assert!(lifecycle.read().unwrap().as_ref() == Some(&owner));
    assert!(desktop_child.0.try_wait().unwrap().is_none());
    assert!(owner.desktop.live().unwrap().is_some());
}

#[test]
fn update_rejects_same_data_active_desktop_from_different_installation() {
    let runtime = Temp::new();
    let data = Temp::new();
    let descriptor_path = runtime.0.join("runtime.json");
    let lifecycle = Lifecycle::open(&descriptor_path, true).unwrap();
    let listener = listen();
    let port = listener.local_addr().unwrap().port();
    let owner = build_owner(
        &data.0,
        port,
        PathBuf::from("/other/installation/codexhost"),
        dead_instance(i32::MAX as u32, PathBuf::from("/Applications/Codex.app")),
    );
    lifecycle.fixture_record(&owner);

    for error in [
        running_for_update_at(&descriptor_path, &data.0)
            .unwrap_err()
            .to_string(),
        stop_managed_at(&descriptor_path, &data.0)
            .unwrap_err()
            .to_string(),
    ] {
        assert!(error.contains("different installation"), "{error}");
    }
}

#[cfg(target_os = "macos")]
#[test]
fn verifies_live_launcher_after_in_place_executable_replacement() {
    use std::io::BufRead;

    const TEST: &str =
        "desktop_lifecycle::tests::verifies_live_launcher_after_in_place_executable_replacement";
    const HELPER: &str = "CODEXHOST_TEST_UNLINKED_LAUNCHER";
    const READY: &str = "codexhost-unlinked-launcher-ready";
    if std::env::var_os(HELPER).is_some() {
        println!("{READY}");
        std::io::stdout().flush().unwrap();
        let _ = std::io::stdin().read_to_end(&mut Vec::new());
        return;
    }

    let temp = Temp::new();
    let binary = temp.0.join("codexhost-helper");
    fs::copy(std::env::current_exe().unwrap(), &binary).unwrap();
    let mut child = ChildGuard(
        Command::new(&binary)
            .args(["--exact", TEST, "--nocapture", "--test-threads=1"])
            .env(HELPER, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let ready = std::io::BufReader::new(child.0.stdout.take().unwrap())
        .lines()
        .map_while(std::result::Result::ok)
        .any(|line| line.ends_with(READY));
    assert!(ready, "unlinked launcher fixture never became ready");

    let recorded = Instance::from(&snapshot(child.0.id()));

    // Simulate an in-place npm/app update unlinking the running launcher binary.
    fs::remove_file(&binary).unwrap();

    assert!(matches!(
        process_snapshot(recorded.pid),
        Err(PlatformError::NotFound(_))
    ));
    recorded.verify_recorded_image().unwrap();
}
