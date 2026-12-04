use crate::{
    configure_detached_service_command, process_snapshot, register_independent_service,
    spawn_supervised,
};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs, thread};

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn stale_registrations_do_not_hide_a_live_service() {
    const TEST: &str = "independent_service::tests::stale_registrations_do_not_hide_a_live_service";
    if env::var_os("CODEXHOST_STALE_REGISTRY_TEST").is_some() {
        use std::os::unix::fs::PermissionsExt;
        let directory = super::directory().unwrap();
        fs::create_dir_all(&directory).unwrap();
        let live = process_snapshot(std::process::id()).unwrap();
        let mut exited = Command::new("/bin/sleep").arg("0").spawn().unwrap();
        let dead_pid = exited.id();
        exited.wait().unwrap();
        let write = |name: &str, pid, started_at_micros| {
            let file = directory.join(name);
            let record = super::Record {
                pid,
                started_at_micros,
                executable: directory.join("deleted-launcher"),
                #[cfg(target_os = "linux")]
                stat_inode: None,
            };
            fs::write(&file, serde_json::to_vec(&record).unwrap()).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        };
        for index in 0..300 {
            write(&format!("dead-{index}.json"), dead_pid, 1);
        }
        write("reused.json", live.id, live.started_at_micros + 1);
        write("live.json", live.id, live.started_at_micros);
        #[cfg(target_os = "linux")]
        {
            use super::LinuxRegistrationScan;
            use std::os::unix::fs::MetadataExt;
            let stat_inode = fs::metadata("/proc/self/stat").unwrap().ino();
            let reused = directory.join("same-tick.json");
            let data = super::Record {
                pid: live.id,
                started_at_micros: live.started_at_micros,
                executable: live.executable.clone(),
                stat_inode: Some(stat_inode + 1),
            };
            fs::write(&reused, serde_json::to_vec(&data).unwrap()).unwrap();
            fs::set_permissions(&reused, fs::Permissions::from_mode(0o600)).unwrap();
            let leaders = begin_locking_registry_scan()
                .finish(|pid, start, inode| {
                    pid == live.id && start == live.started_at_micros && inode == stat_inode
                })
                .unwrap();
            assert_eq!(leaders, [live.id]);
            assert!(!reused.exists());
            fs::set_permissions(&directory, fs::Permissions::from_mode(0o555)).unwrap();
            assert_eq!(
                LinuxRegistrationScan::begin()
                    .unwrap()
                    .finish(|_, _, _| true)
                    .unwrap(),
                [live.id]
            );
            assert_eq!(fs::metadata(&directory).unwrap().mode() & 0o777, 0o555);
            fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(target_os = "macos")]
        {
            let mut root = live.clone();
            root.id = u32::MAX;
            let mut owned = live.clone();
            owned.process_group_id = owned.id;
            assert_eq!(super::transferred_processes(&root, &[owned]), [live.id]);
            assert!(super::transferred_processes(&root, &[]).is_empty());
        }
        let entries: std::collections::BTreeSet<_> = fs::read_dir(&directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        #[cfg(target_os = "linux")]
        let expected = [
            "live.json".to_owned(),
            format!(".v1-exit.{dead_pid}-1"),
            format!(".v1-exit.{}-{}", live.id, live.started_at_micros + 1),
            format!(".v1-exit.{}-{}", live.id, live.started_at_micros),
        ];
        #[cfg(target_os = "macos")]
        let expected = ["live.json"];
        assert_eq!(
            entries,
            expected.into_iter().map(std::ffi::OsString::from).collect()
        );
        return;
    }
    #[cfg(target_os = "linux")]
    run_linux_registry_test(TEST, "CODEXHOST_STALE_REGISTRY_TEST", Some("1"));
    #[cfg(target_os = "macos")]
    run_macos_stale_registry_test(TEST);
}

#[cfg(target_os = "macos")]
fn run_macos_stale_registry_test(test: &str) {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!("codexhost-registry-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let output = Command::new(env::current_exe().unwrap())
        .args(["--exact", test])
        .env("CODEXHOST_STALE_REGISTRY_TEST", "1")
        .env("HOME", &root)
        .output()
        .unwrap();
    fs::remove_dir_all(root).unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(target_os = "linux")]
#[test]
fn registration_survives_exit_and_overlapping_scans() {
    use super::LinuxRegistrationScan;
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};

    const TEST: &str =
        "independent_service::tests::registration_survives_exit_and_overlapping_scans";
    const ROLE: &str = "CODEXHOST_SCANNING_REGISTRY_TEST";
    match env::var(ROLE).as_deref() {
        Ok("service") => {
            let registration = register_independent_service().unwrap();
            fs::write(super::directory().unwrap().join("ready"), "").unwrap();
            assert_eq!(std::io::stdin().read(&mut [0]).unwrap(), 0);
            drop(registration);
        }
        Ok("scan") => {
            let directory = super::directory().unwrap();
            assert!(!directory.exists());
            let scan = begin_locking_registry_scan();
            let mut command = Command::new(env::current_exe().unwrap());
            command
                .args(["--exact", TEST, "--nocapture"])
                .env(ROLE, "service")
                .stdin(Stdio::piped());
            configure_detached_service_command(&mut command).unwrap();
            let mut child = command.spawn().unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while !directory.join("ready").exists() {
                assert!(
                    child.try_wait().unwrap().is_none(),
                    "service exited before registering"
                );
                assert!(Instant::now() < deadline, "service did not register");
                thread::sleep(Duration::from_millis(10));
            }
            let pid = child.id();
            let live = process_snapshot(pid).unwrap();
            assert_eq!(live.process_group_id, pid);
            let inode = fs::metadata(format!("/proc/{pid}/stat")).unwrap().ino();
            let authoritative = directory.with_file_name("service-registry");
            let registered = fs::read_dir(&authoritative)
                .unwrap()
                .map(Result::unwrap)
                .find(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
                .unwrap()
                .path();
            let competing_scan = LinuxRegistrationScan::begin().unwrap();
            assert!(child.wait().unwrap().success());
            assert!(
                registered.exists(),
                "service Drop removed active scan evidence"
            );
            assert!(competing_scan.finish(|_, _, _| false).unwrap().is_empty());
            assert!(
                registered.exists(),
                "competing cleanup removed active scan evidence"
            );

            let template: serde_json::Value =
                serde_json::from_slice(&fs::read(&registered).unwrap()).unwrap();
            let write_fixture = |id: &str, path: &std::path::Path, mode| {
                let mut record = template.clone();
                record["service_instance_id"] = id.into();
                fs::write(path, serde_json::to_vec(&record).unwrap()).unwrap();
                fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
            };
            write_fixture("public", &authoritative.join("public.json"), 0o644);
            let target = directory.with_file_name("symlink-target");
            write_fixture("symlink", &target, 0o600);
            symlink(&target, authoritative.join("symlink.json")).unwrap();
            if nix::unistd::getuid().is_root() {
                use nix::unistd::{Uid, chown};
                let foreign = authoritative.join("foreign.json");
                write_fixture("foreign", &foreign, 0o600);
                chown(&foreign, Some(Uid::from_raw(1)), None).unwrap();
            }
            let (evidence, gc) = scan.collect_evidence().unwrap();
            for record in &evidence.registrations {
                assert_eq!(
                    format!("{}.json", record.service_instance_id),
                    registered.file_name().unwrap().to_str().unwrap(),
                    "scanner accepted an unexpected registration"
                );
            }
            let [record] = evidence.registrations.as_slice() else {
                panic!("expected exactly one authoritative registration");
            };
            assert_eq!(
                (
                    record.supervisor.pid,
                    record.supervisor.start_time,
                    record.supervisor.stat_inode
                ),
                (pid, live.started_at_micros, inode)
            );
            gc.unwrap().run();
            assert!(!registered.exists(), "stale registration was not collected");

            let mut command = Command::new("/bin/sleep");
            command
                .arg("30")
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            configure_detached_service_command(&mut command).unwrap();
            let mut legacy = command.spawn().unwrap();
            let pid = legacy.id();
            let live = process_snapshot(pid).unwrap();
            let inode = fs::metadata(format!("/proc/{pid}/stat")).unwrap().ino();
            let path = directory.join(format!("{pid}-{}.json", live.started_at_micros));
            let record = super::Record {
                pid,
                started_at_micros: live.started_at_micros,
                executable: live.executable,
                stat_inode: None,
            };
            let data = serde_json::to_vec(&record).unwrap();
            fs::write(&path, &data).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            let scan = LinuxRegistrationScan::begin().unwrap();
            // A legacy guard unlinks directly even while a reader holds the lock.
            fs::remove_file(&path).unwrap();
            legacy.kill().unwrap();
            legacy.wait().unwrap();
            assert_eq!(
                scan.finish(|id, start, stat_inode| {
                    (id, start, stat_inode) == (pid, live.started_at_micros, inode)
                })
                .unwrap(),
                [pid]
            );

            let scan = LinuxRegistrationScan::begin().unwrap();
            let mirror = directory.join(format!(
                "v1-svc-{pid}-{}-0123456789abcdef0123456789abcdef-0.json",
                live.started_at_micros
            ));
            fs::write(&path, &data).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            fs::write(&mirror, &data).unwrap();
            fs::set_permissions(&mirror, fs::Permissions::from_mode(0o600)).unwrap();
            assert!(
                scan.finish(|_, _, _| panic!("unwitnessed stale legacy registration"))
                    .unwrap()
                    .is_empty()
            );
            // Unique v2 mirrors are removed immediately once stale; fixed legacy
            // files publish their exit witness immediately and are collected once
            // boot birth grace elapses (covered deterministically in registry tests).
            assert!(!mirror.exists());
            assert!(
                directory
                    .join(format!(".v1-exit.{pid}-{}", live.started_at_micros))
                    .is_file()
            );
        }
        _ => run_linux_registry_test(TEST, ROLE, Some("scan")),
    }
}

#[cfg(target_os = "linux")]
#[test]
fn registration_scan_reports_fd_exhaustion() {
    use super::LinuxRegistrationScan;
    use nix::libc::EMFILE;
    use rustix::process::{Resource, getrlimit, setrlimit};

    const TEST: &str = "independent_service::tests::registration_scan_reports_fd_exhaustion";
    const ROLE: &str = "CODEXHOST_REGISTRY_FD_TEST";
    if env::var_os(ROLE).is_none() {
        run_linux_registry_test(TEST, ROLE, Some("scan"));
        return;
    }
    // The descriptor limit applies only to this fixture subprocess.
    let mut limit = getrlimit(Resource::Nofile);
    limit.current = Some(limit.maximum.unwrap_or(64).min(64));
    setrlimit(Resource::Nofile, limit).unwrap();
    drop(begin_locking_registry_scan());
    let _registration = register_independent_service().unwrap();
    let live = process_snapshot(std::process::id()).unwrap();
    let legacy = super::directory()
        .unwrap()
        .join(format!("{}-{}.json", live.id, live.started_at_micros));
    fs::write(
        &legacy,
        serde_json::to_vec(&super::Record {
            pid: live.id,
            started_at_micros: live.started_at_micros,
            executable: live.executable,
            stat_inode: None,
        })
        .unwrap(),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&legacy, fs::Permissions::from_mode(0o600)).unwrap();
    let scan = LinuxRegistrationScan::begin().unwrap();
    assert!(scan.uses_directory_lock());
    let mut files = Vec::new();
    loop {
        match fs::File::open("/dev/null") {
            Ok(file) => files.push(file),
            Err(error) if error.raw_os_error() == Some(EMFILE) => break,
            Err(error) => panic!("failed to open /dev/null: {error}"),
        }
    }
    assert!(files.len() >= 2, "FD fixture needs two releasable slots");
    let is_exhausted = |error| matches!(error, crate::PlatformError::Io(error) if error.raw_os_error() == Some(EMFILE));
    assert!(
        LinuxRegistrationScan::begin()
            .err()
            .is_some_and(is_exhausted)
    );
    drop(files.pop()); // Allow read_dir, while exhausting the per-entry open.
    assert!(scan.finish(|_, _, _| true).err().is_some_and(is_exhausted));
    // Dropping the failed scan released its directory. With one additional
    // slot a full scan must now fit both legacy and current registrations.
    drop(files.pop());
    let leaders = LinuxRegistrationScan::begin()
        .unwrap()
        .finish(|_, _, _| true)
        .unwrap();
    assert_eq!(leaders, [live.id]);
}

#[cfg(target_os = "linux")]
#[test]
fn binding_failure_reaps_the_supervised_child() {
    use nix::sys::wait::{WaitPidFlag, waitpid};
    use nix::unistd::Pid;
    const TEST: &str = "independent_service::tests::binding_failure_reaps_the_supervised_child";
    const ROLE: &str = "CODEXHOST_FAILED_BINDING_TEST";
    if env::var_os(ROLE).is_none() {
        run_linux_registry_test(TEST, ROLE, Some("service"));
        return;
    }
    let registration = register_independent_service().unwrap();
    let mut command = Command::new("/bin/sleep");
    command.arg("30");
    registration.configure_managed_child_command(&mut command);
    let mut child = spawn_supervised(&mut command).unwrap();
    let id = child.id();
    let records = super::directory()
        .unwrap()
        .with_file_name("service-registry");
    let record = records.join(format!(
        "{}.json",
        registration.service_instance_id().unwrap()
    ));
    fs::remove_file(record).unwrap();
    let error = child.bind_to_service(&registration).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("direct child reaped, descendant cleanup unconfirmed")
    );
    assert_eq!(
        waitpid(
            Pid::from_raw(id.try_into().unwrap()),
            Some(WaitPidFlag::WNOHANG)
        ),
        Err(nix::errno::Errno::ECHILD)
    );
}

#[cfg(target_os = "linux")]
#[test]
fn registration_scan_without_home_is_empty() {
    use super::LinuxRegistrationScan;

    const TEST: &str = "independent_service::tests::registration_scan_without_home_is_empty";
    const ROLE: &str = "CODEXHOST_REGISTRY_NO_HOME_TEST";
    if env::var_os(ROLE).is_none() {
        run_linux_registry_test(TEST, ROLE, None);
        return;
    }
    assert!(
        LinuxRegistrationScan::begin()
            .unwrap()
            .finish(|_, _, _| panic!("unexpected registration"))
            .unwrap()
            .is_empty()
    );
}

#[cfg(target_os = "linux")]
const REGISTRY_LOCK_UNAVAILABLE: i32 = 77;

#[cfg(target_os = "linux")]
fn begin_locking_registry_scan() -> super::LinuxRegistrationScan {
    let scan = super::LinuxRegistrationScan::begin().unwrap();
    if !scan.uses_directory_lock() {
        std::process::exit(REGISTRY_LOCK_UNAVAILABLE);
    }
    scan
}

#[cfg(target_os = "linux")]
fn run_linux_registry_test(test: &str, role: &str, home_role: Option<&str>) {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let fixture_name = format!("codexhost-scan-{}-{nonce}", std::process::id());
    let roots = match home_role {
        Some(value) => vec![
            Some((env::temp_dir(), value)),
            Some((std::path::PathBuf::from("/dev/shm"), value)),
        ],
        None => vec![None],
    };
    let mut command = Command::new(env::current_exe().unwrap());
    use std::os::unix::process::CommandExt;
    command
        .args(["--exact", test, "--nocapture"])
        .process_group(0);
    for root in roots {
        let home = if let Some((root, value)) = root {
            let home = root.join(&fixture_name);
            match fs::create_dir(&home) {
                Ok(()) => {}
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::PermissionDenied
                            | std::io::ErrorKind::ReadOnlyFilesystem
                            | std::io::ErrorKind::NotFound
                    ) =>
                {
                    eprintln!(
                        "{test}: cannot create fixture in {}: {error}",
                        root.display()
                    );
                    continue;
                }
                Err(error) => panic!(
                    "{test}: cannot create fixture in {}: {error}",
                    root.display()
                ),
            }
            command.env("HOME", &home).env(role, value);
            Some(home)
        } else {
            command.env_remove("HOME").env(role, "scan");
            None
        };
        let output = command.output();
        if let Some(home) = &home {
            fs::remove_dir_all(home).unwrap();
        }
        let output = output.unwrap();
        if output.status.code() == Some(REGISTRY_LOCK_UNAVAILABLE) {
            eprintln!(
                "{test}: directory locking unavailable in {}",
                home.unwrap().display()
            );
            continue;
        }
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    panic!("{test} requires a fixture directory with Linux directory locking");
}

#[test]
fn service_survives_supervised_parent_cleanup() {
    const TEST: &str = "independent_service::tests::service_survives_supervised_parent_cleanup";
    let executable = env::current_exe().unwrap();
    let role = env::var("CODEXHOST_INDEPENDENT_TEST_ROLE").unwrap_or_default();
    let root = env::var_os("CODEXHOST_INDEPENDENT_TEST_ROOT").map(std::path::PathBuf::from);
    if role == "service" {
        let root = root.unwrap();
        let _registration = register_independent_service().unwrap();
        fs::write(root.join("ready"), std::process::id().to_string()).unwrap();
        while !root.join("stop").exists() {
            thread::sleep(Duration::from_millis(20));
        }
        return;
    }
    if role == "foreground" {
        let mut command = Command::new(&executable);
        command
            .args(["--exact", TEST])
            .env("CODEXHOST_INDEPENDENT_TEST_ROLE", "service")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_detached_service_command(&mut command).unwrap();
        let mut service = command.spawn().unwrap();
        // The outer fixture kills this foreground while it waits, proving that
        // its cleanup does not own the detached service's lifetime.
        service.wait().unwrap();
        return;
    }
    if role == "outer" {
        let root = root.unwrap();
        let mut command = Command::new(&executable);
        command
            .args(["--exact", TEST])
            .env("CODEXHOST_INDEPENDENT_TEST_ROLE", "foreground")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut foreground = spawn_supervised(&mut command).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !root.join("ready").exists() {
            assert!(Instant::now() < deadline, "service did not start");
            thread::sleep(Duration::from_millis(20));
        }
        let pid = fs::read_to_string(root.join("ready"))
            .unwrap()
            .parse()
            .unwrap();
        let service = process_snapshot(pid).unwrap();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            foreground.has_live_processes().unwrap();
            foreground.terminate().unwrap();
            foreground
                .wait_for_tree_exit(Duration::from_secs(5))
                .unwrap();
            assert_eq!(
                process_snapshot(pid).unwrap().started_at_micros,
                service.started_at_micros
            );
        }));
        fs::write(root.join("stop"), "stop").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while process_snapshot(pid)
            .is_ok_and(|live| live.started_at_micros == service.started_at_micros)
        {
            assert!(Instant::now() < deadline, "service did not stop");
            thread::sleep(Duration::from_millis(20));
        }
        result.unwrap();
        return;
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = env::temp_dir().join(format!(
        "codexhost-independent-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&root).unwrap();
    let output = Command::new(&executable)
        .args(["--exact", TEST, "--nocapture"])
        .env("CODEXHOST_INDEPENDENT_TEST_ROLE", "outer")
        .env("CODEXHOST_INDEPENDENT_TEST_ROOT", &root)
        .env("CODEXHOST_LAUNCHER_EXECUTABLE", &executable)
        .env("HOME", &root)
        .env("USERPROFILE", &root)
        .output()
        .unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(target_os = "linux")]
#[test]
fn inaccessible_tmpdir_falls_back_but_child_failure_is_reported() {
    const MODE: &str = "CODEXHOST_TEST_REGISTRY_TMPDIR";
    const TEST: &str =
        "independent_service::tests::inaccessible_tmpdir_falls_back_but_child_failure_is_reported";
    match env::var(MODE).as_deref() {
        Ok("pass") => {
            assert!(super::directory().unwrap().starts_with("/dev/shm"));
            drop(begin_locking_registry_scan());
        }
        Ok("fail") => panic!("real fixture assertion sentinel"),
        Ok("run-pass") => run_linux_registry_test(TEST, MODE, Some("pass")),
        Ok("run-fail") => run_linux_registry_test(TEST, MODE, Some("fail")),
        _ => {
            // procfs rejects mkdir even when the test runs as root.
            let output = |role| {
                Command::new(env::current_exe().unwrap())
                    .args(["--exact", TEST, "--nocapture"])
                    .env("TMPDIR", "/sys")
                    .env(MODE, role)
                    .output()
                    .unwrap()
            };
            let pass = output("run-pass");
            let fail = output("run-fail");
            assert!(
                pass.status.success(),
                "{}",
                String::from_utf8_lossy(&pass.stdout)
            );
            assert!(!fail.status.success());
            assert!(
                String::from_utf8_lossy(&fail.stderr).contains("real fixture assertion sentinel")
            );
        }
    }
}
