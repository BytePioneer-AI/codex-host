use super::*;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::Barrier;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        for root in [std::env::temp_dir(), PathBuf::from("/dev/shm")] {
            if let Ok(path) = nix::unistd::mkdtemp(&root.join("codexhost-registry-XXXXXX")) {
                let fixture = Self(path);
                if local_locks(&open_directory(&fixture.0, false).unwrap()).unwrap() {
                    return fixture;
                }
            }
        }
        panic!("registry tests require a writable local filesystem");
    }

    fn legacy(&self) -> PathBuf {
        self.0.join("independent-processes")
    }
    fn authoritative(&self) -> PathBuf {
        self.0.join("service-registry")
    }
    fn scan(&self) -> LinuxRegistrationScan {
        let scan = LinuxRegistrationScan::begin_at(&self.legacy()).unwrap();
        assert!(scan.uses_directory_lock());
        scan
    }

    fn register(&self) -> LinuxRegistrationHandle {
        LinuxRegistrationHandle::register(
            crate::process_snapshot(std::process::id()).unwrap(),
            &self.legacy(),
        )
        .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn worker() -> ChildGuard {
    ChildGuard(
        Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    )
}

fn isolated(test: &str) -> bool {
    const ROLE: &str = "CODEXHOST_REGISTRY_TEST_ISOLATED";
    if std::env::var(ROLE).as_deref() == Ok(test) {
        return true;
    }
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("independent_service::linux_service_registry::tests::{test}"),
            "--nocapture",
        ])
        .env(ROLE, test)
        .process_group(0)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    false
}

fn record(handle: &LinuxRegistrationHandle) -> ServiceRecord {
    match parse_authoritative(
        &handle.directory,
        OsStr::new(&format!("{}.json", handle.id())),
    )
    .unwrap()
    {
        Some((ParsedRecord::Known(record), _)) => record,
        _ => panic!("expected complete authoritative record"),
    }
}

#[test]
fn dual_write_failure_rolls_back_both_paths() {
    if !isolated("dual_write_failure_rolls_back_both_paths") {
        return;
    }
    for legacy_failure in [false, true] {
        let fixture = Fixture::new();
        fs::write(
            if legacy_failure {
                fixture.legacy()
            } else {
                fixture.authoritative()
            },
            b"not a directory",
        )
        .unwrap();
        let live = crate::process_snapshot(std::process::id()).unwrap();
        assert!(LinuxRegistrationHandle::register(live, &fixture.legacy()).is_err());
        let published = fs::read_dir(fixture.authoritative())
            .into_iter()
            .flatten()
            .map(Result::unwrap)
            .filter(|entry| entry.file_name() != ".lock")
            .count();
        assert_eq!(published, 0);
    }
}

#[test]
fn publish_preserves_owner_access_under_restrictive_umask() {
    if !isolated("publish_preserves_owner_access_under_restrictive_umask") {
        return;
    }
    let fixture = Fixture::new();
    drop(fixture.scan());
    open_directory(&fixture.legacy(), true).unwrap();
    nix::sys::stat::umask(Mode::S_IRUSR);
    let handle = fixture.register();
    let authoritative = fixture
        .authoritative()
        .join(format!("{}.json", handle.id()));
    let mirror = fixture.legacy().join(&handle.legacy_name);
    for path in [&authoritative, &mirror] {
        assert_eq!(fs::metadata(path).unwrap().mode() & 0o7777, 0o600);
    }
    let child = worker();
    handle.register_child_pid(child.0.id()).unwrap().unwrap();
    assert_eq!(fs::metadata(authoritative).unwrap().mode() & 0o7777, 0o600);
    assert_eq!(record(&handle).state, RecordState::Committed);
}

#[test]
fn duplicate_registration_preserves_the_winner_and_older_records() {
    if !isolated("duplicate_registration_preserves_the_winner_and_older_records") {
        return;
    }
    let fixture = Fixture::new();
    let root = crate::process_snapshot(std::process::id()).unwrap();
    let register = || LinuxRegistrationHandle::register(root.clone(), &fixture.legacy());
    let (a, b) = std::thread::scope(|scope| {
        let (go, ready) = std::sync::mpsc::sync_channel(0);
        let peer = scope.spawn(move || {
            ready.recv().unwrap();
            register()
        });
        go.send(()).unwrap();
        (register(), peer.join().unwrap())
    });
    let winner = match (a, b) {
        (Ok(handle), Err(PlatformError::Io(error)))
        | (Err(PlatformError::Io(error)), Ok(handle))
            if error.kind() == ErrorKind::AlreadyExists =>
        {
            handle
        }
        _ => panic!("exactly one registration must win"),
    };
    let evidence = fixture.scan().collect_evidence().unwrap().0;
    assert_eq!(evidence.registrations.len(), 1);
    assert_eq!(evidence.registrations[0].service_instance_id, winner.id());
    let mirror = fixture.legacy().join(&winner.legacy_name);
    let inode = fs::metadata(&mirror).unwrap().ino();
    let bytes = fs::read(&mirror).unwrap();
    let assert_duplicate = || {
        assert!(
            matches!(register(), Err(PlatformError::Io(error)) if error.kind() == ErrorKind::AlreadyExists)
        );
    };
    assert_duplicate();
    assert_eq!(fs::metadata(&mirror).unwrap().ino(), inode);
    fs::remove_file(&mirror).unwrap();
    assert_duplicate();
    assert!(!mirror.exists());
    assert_eq!(winner.unregister().unwrap(), UnregisterOutcome::Removed);

    let legacy = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&mirror)
        .unwrap();
    (&legacy).write_all(&bytes).unwrap();
    assert_duplicate();
    assert_eq!(
        fs::metadata(&mirror).unwrap().ino(),
        legacy.metadata().unwrap().ino()
    );
    assert_eq!(fs::read(mirror).unwrap(), bytes);
    let evidence = fixture.scan().collect_evidence().unwrap().0;
    assert_eq!(evidence.registrations.len(), 1);
    assert!(evidence.registrations[0].is_legacy_v1);
}

#[test]
fn replayed_publication_errors_require_the_staged_inode() {
    use nix::errno::Errno;
    let fixture = Fixture::new();
    let dir = open_directory(&fixture.0, false).unwrap();
    let tmp = fixture.0.join("staged");
    fs::write(&tmp, b"same bytes").unwrap();
    let pin = File::open(&tmp).unwrap();
    for (name, error) in [
        ("mirror.json", Errno::EEXIST),
        ("record.json", Errno::ENOENT),
    ] {
        let target = fixture.0.join(name);
        fs::write(&target, b"same bytes").unwrap();
        assert_eq!(
            confirm_install(&dir, name, &pin, Err(error))
                .unwrap_err()
                .raw_os_error(),
            Some(error as i32)
        );
        if error == Errno::EEXIST {
            fs::remove_file(&target).unwrap();
            fs::hard_link(&tmp, &target).unwrap();
        } else {
            fs::rename(&tmp, &target).unwrap();
        }
        confirm_install(&dir, name, &pin, Err(error)).unwrap();
    }
}

#[test]
fn failed_mirror_removal_retries_only_the_owned_file() {
    if !isolated("failed_mirror_removal_retries_only_the_owned_file") {
        return;
    }
    if getuid().is_root() {
        // Enforce the directory's write bits even in a single-UID namespace.
        use rustix::thread::{CapabilitySet, capabilities, set_capabilities};
        let mut caps = capabilities(None).expect("permission fixture requires capget");
        caps.effective.remove(CapabilitySet::DAC_OVERRIDE);
        set_capabilities(None, caps).expect("permission fixture could not drop DAC override");
    }
    for replace in [false, true] {
        let fixture = Fixture::new();
        let handle = fixture.register();
        let mirror = fixture.legacy().join(&handle.legacy_name);
        let authoritative = fixture
            .authoritative()
            .join(format!("{}.json", handle.id()));
        fs::set_permissions(fixture.legacy(), fs::Permissions::from_mode(0o500)).unwrap();
        assert!(
            matches!(handle.unregister(), Err(PlatformError::Io(error)) if error.kind() == ErrorKind::PermissionDenied)
        );
        assert!(!authoritative.exists());
        assert!(mirror.exists());
        let child = worker();
        assert!(handle.register_child_pid(child.0.id()).is_err());
        fs::set_permissions(fixture.legacy(), fs::Permissions::from_mode(0o700)).unwrap();
        let successor = replace.then(|| {
            fs::remove_file(&mirror).unwrap();
            fixture.register()
        });
        assert_eq!(handle.unregister().unwrap(), UnregisterOutcome::Removed);
        drop(handle);
        assert_eq!(mirror.exists(), replace);
        if let Some(successor) = successor {
            assert_eq!(record(&successor).state, RecordState::Prepared);
            assert_eq!(read_legacy(&fixture.legacy()).unwrap().witnesses.len(), 1);
        }
    }
}

#[test]
fn compatibility_mirror_is_not_authoritative_and_lock_inode_stays_put() {
    if !isolated("compatibility_mirror_is_not_authoritative_and_lock_inode_stays_put") {
        return;
    }
    let fixture = Fixture::new();
    drop(fixture.scan());
    let lock = fixture.authoritative().join(".lock");
    let inode = fs::metadata(&lock).unwrap().ino();
    let handle = fixture.register();
    let mirror = fixture.legacy().join(&handle.legacy_name);
    let legacy: Record = serde_json::from_slice(&fs::read(&mirror).unwrap()).unwrap();
    assert_eq!(legacy.pid, handle.supervisor.pid);
    assert!(legacy.stat_inode.is_none());
    let evidence = fixture.scan().collect_evidence().unwrap().0;
    assert_eq!(evidence.registrations[0].schema_version, 2);
    assert!(!evidence.v1_ambiguity_present);
    let (legacy_evidence, _) = read_legacy(&fixture.legacy())
        .map(|e| (e.witnesses, e.unreadable))
        .unwrap();
    assert_eq!(legacy_evidence[0].schema_version, 1);
    fs::remove_file(mirror).unwrap();
    let mut child = worker();
    assert!(handle.register_child_pid(child.0.id()).unwrap().is_some());
    assert_eq!(record(&handle).children.len(), 1);
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    assert_eq!(handle.unregister().unwrap(), UnregisterOutcome::Removed);
    assert_eq!(fs::metadata(lock).unwrap().ino(), inode);
}

#[test]
fn overlapping_scan_keeps_complete_evidence_until_unregister_can_proceed() {
    if !isolated("overlapping_scan_keeps_complete_evidence_until_unregister_can_proceed") {
        return;
    }
    for point in 0..3 {
        let fixture = Fixture::new();
        let mut handle = fixture.register();
        handle.unregister_lock_timeout = Duration::ZERO;
        if point == 0 {
            assert_eq!(handle.unregister().unwrap(), UnregisterOutcome::Removed);
        }
        let scan = fixture.scan();
        if point == 1 {
            let barrier = Barrier::new(2);
            std::thread::scope(|scope| {
                let caller = scope.spawn(|| {
                    barrier.wait();
                    handle.unregister().unwrap()
                });
                barrier.wait();
                assert_eq!(caller.join().unwrap(), UnregisterOutcome::DeferredToGc);
            });
        }
        let (evidence, gc) = scan
            .collect_with_snapshot_hook(|| {
                if point == 2 {
                    let barrier = Barrier::new(2);
                    std::thread::scope(|scope| {
                        let caller = scope.spawn(|| {
                            barrier.wait();
                            handle.unregister().unwrap()
                        });
                        barrier.wait();
                        assert_eq!(caller.join().unwrap(), UnregisterOutcome::DeferredToGc);
                    });
                }
            })
            .unwrap();
        assert_eq!(evidence.registrations.len(), usize::from(point != 0));
        assert!(gc.unwrap().run().errors.is_empty());
        assert_eq!(
            fixture
                .scan()
                .collect_evidence()
                .unwrap()
                .0
                .registrations
                .len(),
            usize::from(point != 0)
        );
    }
}

#[test]
fn concurrent_writers_merge_children_and_reader_observes_complete_generations() {
    if !isolated("concurrent_writers_merge_children_and_reader_observes_complete_generations") {
        return;
    }
    let fixture = Fixture::new();
    let scan = fixture.scan();
    let handle = fixture.register();
    let a = worker();
    let b = worker();
    let ids = [a.0.id(), b.0.id()];
    let barrier = Barrier::new(3);
    std::thread::scope(|scope| {
        for pid in ids {
            let (barrier, handle) = (&barrier, &handle);
            scope.spawn(move || {
                barrier.wait();
                assert!(handle.register_child_pid(pid).unwrap().is_some());
            });
        }
        barrier.wait();
        let (observed, _) = scan.collect_evidence().unwrap();
        let record = &observed.registrations[0];
        assert_eq!(record.generation as usize, record.children.len() + 1);
    });
    let final_record = record(&handle);
    assert_eq!(final_record.generation, 3);
    assert!(
        ids.into_iter()
            .all(|pid| final_record.children.iter().any(|child| child.pid == pid))
    );
    handle.handoff_on_exit().unwrap();
    assert_eq!(record(&handle).state, RecordState::HandoffOnly);
    assert!(handle.register_child_pid(a.0.id()).is_err());
}

#[test]
fn child_removal_preserves_baseline_read_errors_for_retry() {
    if !isolated("child_removal_preserves_baseline_read_errors_for_retry") {
        return;
    }
    let fixture = Fixture::new();
    let handle = fixture.register();
    let mut child = worker();
    let pid = child.0.id();
    handle.register_child_pid(pid).unwrap().unwrap();
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    let path = fixture
        .authoritative()
        .join(format!("{}.json", handle.id()));
    let saved = path.with_extension("saved");
    fs::rename(&path, &saved).unwrap();
    assert!(matches!(
        handle.remove_child_pid(pid),
        Err(PlatformError::Invalid(_))
    ));
    if !getuid().is_root() {
        fs::set_permissions(&saved, fs::Permissions::from_mode(0o000)).unwrap();
        fs::rename(&saved, &path).unwrap();
        assert!(
            matches!(handle.remove_child_pid(pid), Err(PlatformError::Io(e)) if e.kind() == ErrorKind::PermissionDenied)
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    } else {
        // Opening a Unix socket as a record fails even with DAC override.
        let socket = std::os::unix::net::UnixListener::bind(&path).unwrap();
        assert!(
            matches!(handle.remove_child_pid(pid), Err(PlatformError::Io(e)) if e.raw_os_error() == Some(nix::libc::ENXIO))
        );
        drop(socket);
        fs::rename(&saved, &path).unwrap();
    }
    handle.remove_child_pid(pid).unwrap();
    assert!(record(&handle).children.is_empty());
}

#[test]
fn cleanup_error_does_not_revoke_evidence() {
    if !isolated("cleanup_error_does_not_revoke_evidence") {
        return;
    }
    let fixture = Fixture::new();
    let handle = fixture.register();
    let (evidence, gc) = fixture.scan().collect_evidence().unwrap();
    let mut gc = gc.unwrap();
    gc.unlock_error = Some(ErrorKind::PermissionDenied.into());
    let result = gc.run();
    assert_eq!(evidence.registrations[0].supervisor, handle.supervisor);
    assert_eq!(result.errors[0].error.kind(), ErrorKind::PermissionDenied);
    assert_eq!(record(&handle).state, RecordState::Prepared);
}

#[test]
fn scan_preserves_future_schema_and_ignores_staging_files() {
    if !isolated("scan_preserves_future_schema_and_ignores_staging_files") {
        return;
    }
    let fixture = Fixture::new();
    let handle = fixture.register();
    let future = fixture.authoritative().join("future.json");
    let staged = fixture
        .authoritative()
        .join(format!(".tmp.{}.fixture", std::process::id()));
    for path in [&future, &staged] {
        fs::write(path, br#"{"schema_version":99}"#).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let (evidence, gc) = fixture.scan().collect_evidence().unwrap();
    assert_eq!(evidence.unknown_schemas, [(future.clone(), 99)]);
    assert_eq!(evidence.registrations[0].supervisor, handle.supervisor);
    assert_eq!(gc.unwrap().run().removed, 0);
    assert!(future.exists() && staged.exists());
}

#[test]
fn gc_collects_only_stale_private_staging_files_of_exited_writers() {
    use std::os::unix::fs::symlink;
    if !isolated("gc_collects_only_stale_private_staging_files_of_exited_writers") {
        return;
    }
    let fixture = Fixture::new();
    let handle = fixture.register();
    let mut exited = worker();
    let dead = exited.0.id();
    exited.0.kill().unwrap();
    exited.0.wait().unwrap();
    let old = SystemTime::now() - TMP_FILE_GC_GRACE - Duration::from_secs(1);
    let mut preserved = Vec::new();
    let mut removed = Vec::new();
    for dir in [fixture.authoritative(), fixture.legacy()] {
        let stage = |pid, label, mode, time| {
            let path = dir.join(format!(".tmp.{pid}.{label}"));
            let file = File::options()
                .write(true)
                .create_new(true)
                .mode(mode)
                .open(&path)
                .unwrap();
            file.set_len(MAX_RECORD_BYTES + 1).unwrap();
            file.set_modified(time).unwrap();
            path
        };
        removed.push(stage(dead, "exited", 0, old));
        preserved.push(stage(dead, "recent", 0, SystemTime::now()));
        preserved.push(stage(handle.supervisor.pid, "active", 0, old));
        let target = dir.join("target");
        let file = File::create(&target).unwrap();
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .unwrap();
        file.set_modified(old).unwrap();
        let link = dir.join(format!(".tmp.{dead}.link"));
        symlink(&target, &link).unwrap();
        preserved.push(link);
        if getuid().is_root() {
            let foreign = stage(dead, "foreign", 0, old);
            nix::unistd::chown(&foreign, Some(nix::unistd::Uid::from_raw(1)), None).unwrap();
            preserved.push(foreign);
        }
    }
    let gc = fixture.scan().collect_evidence().unwrap().1.unwrap().run();
    assert!(gc.errors.is_empty());
    assert_eq!(gc.removed, removed.len());
    assert!(removed.iter().all(|p| !p.exists()));
    assert!(preserved.iter().all(|p| fs::symlink_metadata(p).is_ok()));
}

#[test]
fn committed_crash_and_normal_handoff_are_distinct_on_disk() {
    use std::io::{BufRead, BufReader};
    const TEST: &str = "independent_service::linux_service_registry::tests::committed_crash_and_normal_handoff_are_distinct_on_disk";
    const ROOT: &str = "CODEXHOST_TEST_REGISTRY_CRASH_ROOT";
    const MODE: &str = "CODEXHOST_TEST_REGISTRY_CRASH_MODE";
    if let Some(path) = std::env::var_os(ROOT) {
        let legacy = PathBuf::from(path).join("independent-processes");
        let handle = LinuxRegistrationHandle::register(
            crate::process_snapshot(std::process::id()).unwrap(),
            &legacy,
        )
        .unwrap();
        if std::env::var(MODE).as_deref() == Ok("empty") {
            let mut child = worker();
            handle.register_child_pid(child.0.id()).unwrap().unwrap();
            child.0.kill().unwrap();
            child.0.wait().unwrap();
        } else {
            let child = ChildGuard(
                Command::new("/bin/sleep")
                    .arg("15")
                    .stdout(Stdio::null())
                    .spawn()
                    .unwrap(),
            );
            handle.register_child_pid(child.0.id()).unwrap().unwrap();
            println!("child {}", child.0.id());
            std::mem::forget(child); // The outer isolated subreaper reaps this worker.
        }
        println!("record {}", handle.id());
        let mut release = String::new();
        std::io::stdin().read_line(&mut release).unwrap();
        if release.trim() == "handoff" {
            handle.handoff_on_exit().unwrap();
        }
        return;
    }
    if !isolated("committed_crash_and_normal_handoff_are_distinct_on_disk") {
        return;
    }
    nix::sys::prctl::set_child_subreaper(true).unwrap();
    for mode in ["empty", "live", "handoff"] {
        let fixture = Fixture::new();
        let mut launcher = ChildGuard(
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST, "--nocapture"])
                .env(ROOT, &fixture.0)
                .env(MODE, mode)
                .process_group(0)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let mut output = BufReader::new(launcher.0.stdout.take().unwrap());
        let mut worker = None;
        let id = loop {
            let mut line = String::new();
            assert_ne!(output.read_line(&mut line).unwrap(), 0);
            if let Some(pid) = line.trim().strip_prefix("child ") {
                worker = Some(pid.parse::<i32>().unwrap());
            }
            if let Some(id) = line.trim().strip_prefix("record ") {
                break id.to_owned();
            }
        };
        let scan_before_exit = fixture.scan();
        if mode == "handoff" {
            launcher
                .0
                .stdin
                .as_mut()
                .unwrap()
                .write_all(b"handoff\n")
                .unwrap();
        } else {
            launcher.0.kill().unwrap();
        }
        let status = launcher.0.wait().unwrap();
        assert_eq!(status.success(), mode == "handoff");
        let (evidence, gc) = scan_before_exit.collect_evidence().unwrap();
        assert_eq!(
            evidence.registrations[0].state,
            if mode == "handoff" {
                RecordState::HandoffOnly
            } else {
                RecordState::Committed
            }
        );
        let path = fixture.authoritative().join(format!("{id}.json"));
        gc.unwrap().run();
        assert_eq!(path.exists(), worker.is_some());
        if let Some(pid) = worker {
            let pid = nix::unistd::Pid::from_raw(pid);
            nix::sys::signal::kill(pid, nix::sys::signal::Signal::SIGKILL).unwrap();
            nix::sys::wait::waitpid(pid, None).unwrap();
            fixture.scan().collect_evidence().unwrap().1.unwrap().run();
            assert!(!path.exists());
        }
    }
}

#[test]
fn gc_rereads_after_confirming_supervisor_exit() {
    if !isolated("gc_rereads_after_confirming_supervisor_exit") {
        return;
    }
    let fixture = Fixture::new();
    let handle = fixture.register();
    let dir = &handle.directory;
    let name = format!("{}.json", handle.id());
    let name_os = OsStr::new(&name);
    let mut child = worker();
    let gc = fixture.scan().collect_evidence().unwrap().1.unwrap();
    let mut checked = false;
    assert!(
        !gc.check_record_for_collection(dir, name_os, |pid| {
            assert_eq!(pid, handle.supervisor);
            std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        handle.register_child_pid(child.0.id()).unwrap().unwrap();
                        handle.handoff_on_exit().unwrap();
                    })
                    .join()
                    .unwrap();
            });
            checked = true;
            true
        })
        .unwrap()
    );
    assert!(checked);
    assert!(
        !gc.can_collect(dir, name_os).unwrap(),
        "live supervisor prevents GC"
    );
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    assert!(
        gc.check_record_for_collection(dir, name_os, |_| true)
            .unwrap()
    );
}

#[test]
fn terminal_seal_serializes_with_child_updates() {
    if !isolated("terminal_seal_serializes_with_child_updates") {
        return;
    }
    for update_first in [false, true] {
        let fixture = Fixture::new();
        let handle = fixture.register();
        let mut child = worker();
        let former = ProcessInstance::capture(child.0.id()).unwrap().unwrap().0;
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        std::thread::scope(|scope| {
            let (release, start) = std::sync::mpsc::channel();
            let handle = &handle;
            let bind = scope.spawn(move || {
                start.recv().unwrap();
                handle.bind(&mut handle.state().unwrap(), former)
            });
            let (bound, removed) = if update_first {
                release.send(()).unwrap();
                (bind.join().unwrap(), handle.unregister())
            } else {
                let removed = handle.unregister();
                release.send(()).unwrap();
                (bind.join().unwrap(), removed)
            };
            assert_eq!(bound.is_ok(), update_first);
            assert_eq!(removed.unwrap(), UnregisterOutcome::Removed);
        });
        assert!(
            !fixture
                .authoritative()
                .join(format!("{}.json", handle.id()))
                .exists()
        );
    }
}

#[test]
fn lockless_grace_preserves_recent_records_and_staging_files() {
    if !isolated("lockless_grace_preserves_recent_records_and_staging_files") {
        return;
    }
    let fixture = Fixture::new();
    let handle = fixture.register();
    let dir = &handle.directory;
    let name = format!("{}.json", handle.id());
    let (_, gc) = fixture.scan().collect_evidence().unwrap();
    let mut gc = gc.unwrap();
    gc.lock = None;
    let mut checked = false;
    assert!(
        !gc.check_record_for_collection(dir, OsStr::new(&name), |_| {
            checked = true;
            true
        })
        .unwrap()
    );
    assert!(!checked, "recent lockless record must be left untouched");
    let staged = format!(".tmp.{}.recent", std::process::id());
    fs::write(fixture.authoritative().join(&staged), b"staging").unwrap();
    fs::set_permissions(
        fixture.authoritative().join(&staged),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    assert!(!gc.can_collect(dir, OsStr::new(&staged)).unwrap());
}

#[test]
fn execve_markers_separate_supervisor_and_managed_child() {
    if !isolated("execve_markers_separate_supervisor_and_managed_child") {
        return;
    }
    let fixture = Fixture::new();
    let handle = fixture.register();
    use std::io::{BufRead, BufReader};
    let command = || {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", "printf 'ready\\n'; read -r token"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .env(crate::CODEX_DESKTOP_MANAGED_ENV, "fixture-desktop");
        command
    };
    let mut supervisor = command();
    crate::configure_detached_service_command(&mut supervisor).unwrap();
    let mut managed = command();
    let expected = handle.id().to_owned();
    let registration = super::super::IndependentServiceRegistration { handle };
    registration.configure_managed_child_command(&mut managed);
    for (mut command, owner) in [(supervisor, None), (managed, Some(expected.as_str()))] {
        let mut child = ChildGuard(command.spawn().unwrap());
        let mut output = BufReader::new(child.0.stdout.take().unwrap());
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        assert_eq!(line, "ready\n");
        let env = fs::read(format!("/proc/{}/environ", child.0.id())).unwrap();
        let vars: Vec<_> = env.split(|&b| b == 0).collect();
        assert!(
            !vars
                .iter()
                .any(|var| var.starts_with(b"CODEX_DESKTOP_MANAGED="))
        );
        let service = vars
            .iter()
            .find_map(|var| var.strip_prefix(b"CODEX_SERVICE_OWNER="));
        assert_eq!(service, owner.map(str::as_bytes));
    }
}

#[test]
fn old_legacy_file_starts_grace_when_first_observed_stale() {
    if !isolated("old_legacy_file_starts_grace_when_first_observed_stale") {
        return;
    }
    let fixture = Fixture::new();
    fs::create_dir(fixture.legacy()).unwrap();
    let mut service = worker();
    let live = crate::process_snapshot(service.0.id()).unwrap();
    let file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(fixture.legacy().join("old.json"))
        .unwrap();
    serde_json::to_writer(
        &file,
        &Record {
            pid: live.id,
            started_at_micros: live.started_at_micros,
            executable: live.executable,
            stat_inode: None,
        },
    )
    .unwrap();
    file.set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    drop(file);
    service.0.kill().unwrap();
    service.0.wait().unwrap();
    let (evidence, _) = fixture.scan().collect_evidence().unwrap();
    assert!(evidence.v1_ambiguity_present);
    assert_eq!(
        evidence.stale_legacy_services,
        HashSet::from([(live.id, live.started_at_micros)])
    );
    crate::process::test_stale_legacy_ownership(evidence);
}

#[test]
#[ignore = "requires an authorized writable NFS mount in one PID namespace"]
fn real_nfs_mount_preserves_atomic_handoff_and_cross_scan_protection() {
    use crate::linux_process_observation::tree_snapshots;
    use crate::process::ObservedProcessTree;
    use nix::sys::{
        signal::{Signal, kill},
        wait::{WaitPidFlag, WaitStatus, waitpid},
    };
    use nix::unistd::Pid;
    use std::io::{BufRead, BufReader};
    const TEST: &str = "independent_service::linux_service_registry::tests::real_nfs_mount_preserves_atomic_handoff_and_cross_scan_protection";
    const ROLE: &str = "CODEXHOST_TEST_NFS_ROLE";
    let command = |role: &str| {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", TEST, "--ignored", "--nocapture"])
            .env(ROLE, role);
        command
    };
    let role = std::env::var(ROLE);
    if !matches!(role.as_deref(), Ok("supervisor" | "observer")) {
        let nfs = PathBuf::from(
            std::env::var_os("CODEXHOST_NFS_TEST_DIR")
                .expect("set CODEXHOST_NFS_TEST_DIR to an authorized NFS mount"),
        );
        let home = Fixture(nix::unistd::mkdtemp(&nfs.join("codexhost-nfs-XXXXXX")).unwrap());
        let dir = open_directory(&home.0, false).unwrap();
        assert_eq!(
            nix::sys::statfs::fstatfs(&dir).unwrap().filesystem_type(),
            nix::sys::statfs::NFS_SUPER_MAGIC
        );
        let output = command("observer").env("HOME", &home.0).output().unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    let home = PathBuf::from(std::env::var_os("HOME").unwrap());
    let legacy = home.join(".codexhost/independent-processes");
    if role.as_deref() == Ok("supervisor") {
        let handle = LinuxRegistrationHandle::register(
            crate::process_snapshot(std::process::id()).unwrap(),
            &legacy,
        )
        .unwrap();
        println!("phase prepared");
        let mut lines = std::io::stdin().lock().lines();
        assert_eq!(lines.next().unwrap().unwrap(), "commit");
        let worker = ChildGuard(
            Command::new("/bin/sleep")
                .arg("30")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        handle.register_child_pid(worker.0.id()).unwrap().unwrap();
        println!("phase committed {}", worker.0.id());
        assert_eq!(lines.next().unwrap().unwrap(), "handoff");
        handle.handoff_on_exit().unwrap();
        // Child::drop does not signal. The isolated observer adopts and reaps it.
        std::mem::forget(worker);
        return;
    }
    let dir = open_directory(&home, false).unwrap();
    assert_eq!(
        nix::sys::statfs::fstatfs(&dir).unwrap().filesystem_type(),
        nix::sys::statfs::NFS_SUPER_MAGIC
    );
    assert!(!local_locks(&dir).unwrap());
    nix::sys::prctl::set_child_subreaper(true).unwrap();
    let mut supervisor = ChildGuard(
        command("supervisor")
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut lines = BufReader::new(supervisor.0.stdout.take().unwrap()).lines();
    let mut phase = || {
        lines
            .find_map(|line| {
                line.unwrap()
                    .split_once("phase ")
                    .map(|(_, value)| value.to_owned())
            })
            .unwrap()
    };
    let root = crate::process_snapshot(std::process::id()).unwrap();
    let sample = |child: Option<u32>| {
        let scan =
            tree_snapshots(&root, std::iter::once(root.id).chain(child), None, None).unwrap();
        assert!(!scan.locked_registry);
        assert!(scan.registry_gc.is_some());
        scan
    };
    assert_eq!(phase(), "prepared");
    let first = sample(None);
    assert_eq!(first.evidence.registrations.len(), 1);
    let prepared = &first.evidence.registrations[0];
    assert_eq!(prepared.state, RecordState::Prepared);
    assert_eq!(
        read_legacy(&legacy).unwrap().witnesses[0].supervisor,
        prepared.supervisor
    );
    let mut input = supervisor.0.stdin.take().unwrap();
    writeln!(input, "commit").unwrap();
    let child: u32 = phase().strip_prefix("committed ").unwrap().parse().unwrap();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut tree = ObservedProcessTree::new(root.clone());
        let second = sample(Some(child));
        let committed = &second.evidence.registrations[0];
        assert_eq!(committed.state, RecordState::Committed);
        assert!(committed.generation > prepared.generation);
        assert_eq!(committed.children[0].pid, child);
        let generation = committed.generation;
        assert!(
            tree.observe_linux_scan(second)
                .unwrap()
                .iter()
                .all(|p| p.id != child)
        );
        assert!(tree.test_is_transferred(child));
        writeln!(input, "handoff").unwrap();
        assert!(supervisor.0.wait().unwrap().success());
        let adopted = crate::process_snapshot(child).unwrap();
        assert_eq!(adopted.parent_id, root.id);
        let handoff = sample(Some(child));
        let record = &handoff.evidence.registrations[0];
        assert_eq!(record.state, RecordState::HandoffOnly);
        assert!(record.generation > generation);
        let record_path = legacy
            .with_file_name("service-registry")
            .join(format!("{}.json", record.service_instance_id));
        assert!(
            tree.observe_linux_scan(handoff)
                .unwrap()
                .iter()
                .all(|p| p.id != child)
        );
        assert!(tree.test_is_transferred(child));
        fs::remove_file(record_path).unwrap();
        let ledger_only = sample(Some(child));
        assert!(ledger_only.evidence.registrations.is_empty());
        assert!(
            tree.observe_linux_scan(ledger_only)
                .unwrap()
                .iter()
                .all(|p| p.id != child)
        );
        assert!(tree.test_is_transferred(child));
        assert_eq!(crate::process_snapshot(child).unwrap(), adopted);
    }));
    drop(supervisor);
    let pid = Pid::from_raw(child as i32);
    if matches!(
        waitpid(pid, Some(WaitPidFlag::WNOHANG)),
        Ok(WaitStatus::StillAlive)
    ) {
        kill(pid, Signal::SIGKILL).unwrap();
        waitpid(pid, None).unwrap();
    }
    result.unwrap();
}
