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

    fn sample_at(&self, time: u64, lockless: bool) -> (CollectedEvidence, PendingRegistryGc) {
        let mut scan = LinuxRegistrationScan::begin_at_time(&self.legacy(), time).unwrap();
        if lockless {
            drop(scan.lock.take());
        }
        assert_eq!(scan.uses_directory_lock(), !lockless);
        let (evidence, gc) = scan.collect_at(time, || {}).unwrap();
        (evidence, gc.unwrap())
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

    let mirror = fixture
        .legacy()
        .join(format!("{}-{}.json", root.id, root.started_at_micros));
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
        // Keep checking inode ownership if an external writer reuses the retired path.
        let replacement = successor.as_ref().map(|_| {
            let file = File::options()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&mirror)
                .unwrap();
            (&file).write_all(b"external replacement").unwrap();
            file
        });
        assert_eq!(handle.unregister().unwrap(), UnregisterOutcome::Removed);
        drop(handle);
        assert_eq!(mirror.exists(), replace);
        if let Some(file) = replacement {
            assert_eq!(
                fs::metadata(&mirror).unwrap().ino(),
                file.metadata().unwrap().ino()
            );
            assert_eq!(fs::read(&mirror).unwrap(), b"external replacement");
        }
        if let Some(successor) = successor {
            let successor_mirror = fixture.legacy().join(&successor.legacy_name);
            assert!(successor_mirror.exists());
            assert_ne!(mirror, successor_mirror);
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
        .map(|e| (e.witnesses, e.unreadable_deadline.is_some()))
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
    for lockless in [false, true] {
        let fixture = Fixture::new();
        fs::create_dir(fixture.legacy()).unwrap();
        let mut service = worker();
        let live = crate::process_snapshot(service.0.id()).unwrap();
        let old = fixture.legacy().join("old.json");
        let file = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&old)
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
        let now = now_unix_ms();
        let scan_at = |time| fixture.sample_at(time, lockless);
        let (a, gc) = scan_at(now);
        let key = (live.id, live.started_at_micros, 1);
        assert_eq!(a.unwitnessed_stale_legacy_services, HashSet::from([key]));
        assert!(a.stale_legacy_services.is_empty());
        assert!(gc.run_at(now).errors.is_empty());
        assert!(!old.exists());
        let (b, gc) = scan_at(now + 29_000);
        assert!(b.v1_ambiguity_present);
        assert_eq!(
            b.stale_legacy_services,
            HashMap::from([(key, now + 30_000)])
        );
        assert_eq!(gc.run_at(now + 29_000).removed, 0);
        let (expired, gc) = scan_at(now + 31_000);
        assert!(!expired.v1_ambiguity_present);
        assert!(expired.expired_legacy_services.contains(&key));
        assert_eq!(gc.run_at(now + 31_000).removed, 0);
        let collect_at = now + 86_400_000; // 24 hours after first confirmation.
        for (time, removed) in [(collect_at - 1, 0), (collect_at, 1)] {
            let (evidence, gc) = scan_at(time);
            assert!(evidence.expired_legacy_services.contains(&key));
            assert!(!evidence.v1_ambiguity_present);
            let result = gc.run_at(time);
            assert!(result.errors.is_empty(), "{:?}", result.errors);
            assert_eq!(result.removed, removed);
        }
        assert!(scan_at(collect_at).0.expired_legacy_services.is_empty());
        crate::process::test_legacy_ownership_at(b, now + 29_000, true);
        crate::process::test_legacy_ownership_at(expired, now + 31_000, false);
    }
}

#[test]
fn lockless_gc_preserves_fresh_legacy_v1_file_and_dedups_expired_witness() {
    if !isolated("lockless_gc_preserves_fresh_legacy_v1_file_and_dedups_expired_witness") {
        return;
    }
    for (lockless, mtime_offset) in [(true, 0), (true, 5000), (false, 0)] {
        let fixture = Fixture::new();
        fs::create_dir(fixture.legacy()).unwrap();
        let mut service = worker();
        let live = crate::process_snapshot(service.0.id()).unwrap();
        let key = (live.id, live.started_at_micros, 1);
        let json = fixture.legacy().join("fresh.json");
        let file = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&json)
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
        service.0.kill().unwrap();
        service.0.wait().unwrap();
        let now = now_unix_ms();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(now + mtime_offset))
            .unwrap();
        drop(file);
        let witness = fixture.legacy().join(
            V1ExitWitness {
                pid: key.0,
                started_at_micros: key.1,
                observed_stale_unix_ms: now,
            }
            .name(),
        );
        let scan_at = |time| fixture.sample_at(time, lockless);
        let run_gc = |time| {
            let (_, gc) = scan_at(time);
            let result = gc.run_at(time);
            assert!(result.errors.is_empty(), "{:?}", result.errors);
        };
        run_gc(now);
        assert_eq!(json.exists(), lockless);
        assert!(witness.exists());
        assert_eq!(
            scan_at(now + 29_000).0.stale_legacy_services.get(&key),
            Some(&(now + 30_000))
        );
        assert!(!scan_at(now + 31_000).0.v1_ambiguity_present);
        run_gc(now + 31_000);
        assert_eq!(json.exists(), mtime_offset != 0);
        assert!(witness.exists());
        assert!(!scan_at(now + 31_000).0.v1_ambiguity_present);
        run_gc(now + 36_000);
        assert!(!json.exists());
        assert!(witness.exists());
        assert!(!scan_at(now + 36_000).0.v1_ambiguity_present);
        run_gc(now + V1_EXIT_WITNESS_RETENTION_MS);
        assert!(!witness.exists());
    }
}

#[test]
fn concurrent_lockless_gc_preserves_first_v1_exit_witness_timestamp() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.legacy()).unwrap();
    let mut service = worker();
    let live = crate::process_snapshot(service.0.id()).unwrap();
    let key = (live.id, live.started_at_micros, 1);
    let dir = open_directory(&fixture.legacy(), false).unwrap();
    let bytes = serde_json::to_vec(&Record {
        pid: live.id,
        started_at_micros: live.started_at_micros,
        executable: live.executable,
        stat_inode: None,
    })
    .unwrap();
    publish(&dir, "old.json", &bytes).unwrap();
    File::open(fixture.legacy().join("old.json"))
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    service.0.kill().unwrap();
    service.0.wait().unwrap();
    let now = now_unix_ms();
    let sample = |time| fixture.sample_at(time, false);
    let mut first = sample(now).1;
    let mut second = sample(now + 10_000).1;
    // Exercise lockless GC scheduling locally, not NFS behavior.
    first.lock = None;
    second.lock = None;
    let timeout = Duration::from_secs(5);
    let (first_ready, wait_first) = std::sync::mpsc::channel();
    let (second_ready, wait_second) = std::sync::mpsc::channel();
    let (published, wait_published) = std::sync::mpsc::channel();
    let (a, b) = std::thread::scope(|scope| {
        let a = scope.spawn(move || {
            let result = first.run_at_with_legacy_publish_hook(now, || {
                first_ready.send(()).unwrap();
                wait_second
                    .recv_timeout(timeout)
                    .expect("second GC missed its publish hook");
            });
            published.send(()).unwrap();
            result
        });
        let b = scope.spawn(move || {
            second.run_at_with_legacy_publish_hook(now + 10_000, || {
                second_ready.send(()).unwrap();
                wait_first
                    .recv_timeout(timeout)
                    .expect("first GC missed its publish hook");
                wait_published
                    .recv_timeout(timeout)
                    .expect("first GC did not finish publication");
            })
        });
        (a.join().unwrap(), b.join().unwrap())
    });
    assert!(
        a.errors.is_empty() && b.errors.is_empty(),
        "{:?} / {:?}",
        a.errors,
        b.errors
    );
    assert!(!fixture.legacy().join("old.json").exists());
    let name = V1ExitWitness {
        pid: key.0,
        started_at_micros: key.1,
        observed_stale_unix_ms: now,
    }
    .name();
    assert_eq!(
        V1ExitWitness::read(&dir, OsStr::new(&name))
            .unwrap()
            .unwrap()
            .observed_stale_unix_ms,
        now
    );
    assert_eq!(
        sample(now + 29_000).0.stale_legacy_services.get(&key),
        Some(&(now + 30_000))
    );
    assert!(!sample(now + 31_000).0.v1_ambiguity_present);
    assert_eq!(record_names(&dir).unwrap(), [OsString::from(name)]);
}

#[test]
fn paused_observer_does_not_reopen_expired_v1_exit_window() {
    for (lockless, fresh) in [(false, false), (false, true), (true, false), (true, true)] {
        let (fixture, service, key) = v1_clock_fixture();
        let path = fixture.legacy().join("old.json");
        let now = now_unix_ms();
        let mtime = if fresh { now } else { now - 60_000 };
        File::open(&path)
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(mtime))
            .unwrap();
        let sample = |time| fixture.sample_at(time, lockless);
        let initial = sample(now).0;
        assert_eq!(initial.registrations.len(), 1);
        assert!(initial.registrations[0].is_legacy_v1);
        crate::process::test_paused_legacy_sequence(initial, now, || {
            drop(service); // Waits for the real service instance to exit.
            assert!(sample(now).1.run_at(now).errors.is_empty());
            assert_eq!(path.exists(), lockless && fresh);
            // Separate observers inspect the boundary without informing the paused one.
            for (offset, pending) in [(29_999, true), (30_000, false)] {
                let time = now + offset;
                let evidence = sample(time).0;
                assert_eq!(evidence.v1_ambiguity_present, pending);
                crate::process::test_legacy_ownership_at(evidence, time, pending);
            }
            let gc_time = now + 31_000;
            let result = sample(gc_time).1.run_at(gc_time);
            assert!(result.errors.is_empty(), "{:?}", result.errors);
            assert!(!path.exists());
            let resumed_at = now + 32_000;
            let expired = sample(resumed_at).0;
            assert_eq!(expired.expired_legacy_services, HashSet::from([key]));
            assert!(expired.stale_legacy_services.is_empty());
            assert!(!expired.v1_ambiguity_present);
            [(resumed_at, expired, false)]
        });
    }
}

#[test]
fn paused_single_scan_closes_v1_guard_when_witness_expires() {
    // A local shared lock would block exclusive GC. Explicitly exercise the
    // lockless branches for the overlapping schedules; this is not an NFS test.
    for (scan_lockless, gc_lockless) in [(true, true), (true, false), (false, true)] {
        let (fixture, service, key) = v1_clock_fixture();
        let path = fixture.legacy().join("old.json");
        File::open(&path)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();
        let now = now_unix_ms();
        let begin = || LinuxRegistrationScan::begin_at_time(&fixture.legacy(), now).unwrap();
        let initial = begin().collect_at(now, || {}).unwrap().0;
        let paused = || {
            let mut scan = begin();
            assert_eq!(scan.legacy.witnesses.len(), 1);
            assert!(scan.legacy.witnesses[0].leader_verified);
            if scan_lockless {
                drop(scan.lock.take());
            }
            assert_eq!(scan.uses_directory_lock(), !scan_lockless);
            scan
        };
        let [before, delayed, exact, after_gc, transfer, previously_live] =
            std::array::from_fn(|_| paused());
        let collect = |scan: LinuxRegistrationScan, time| {
            let (evidence, _) = scan.collect_at(time, || {}).unwrap();
            assert_eq!(evidence.registrations.len(), 1);
            assert!(evidence.registrations[0].is_legacy_v1);
            evidence
        };
        let run_gc = |time| {
            let scan = LinuxRegistrationScan::begin_at_time(&fixture.legacy(), time).unwrap();
            let (_, gc) = scan.collect_at(time, || {}).unwrap();
            let mut gc = gc.unwrap();
            if gc_lockless {
                drop(gc.lock.take());
            }
            let result = gc.run_at(time);
            assert!(result.errors.is_empty(), "{:?}", result.errors);
        };
        drop(service);
        run_gc(now);
        assert!(!path.exists());

        let evidence = collect(before, now + 29_999);
        assert_eq!(
            evidence.stale_legacy_services,
            HashMap::from([(key, now + 30_000)])
        );
        assert!(evidence.expired_legacy_services.is_empty());
        assert!(evidence.v1_ambiguity_present);
        crate::process::test_legacy_ownership_at(evidence, now + 29_999, true);
        let evidence = collect(delayed, now + 29_999);
        assert_eq!(
            evidence.stale_legacy_services.get(&key),
            Some(&(now + 30_000))
        );
        crate::process::test_legacy_ownership_at(evidence, now + 30_000, false);

        let evidence = collect(exact, now + 30_000);
        assert!(evidence.stale_legacy_services.is_empty());
        assert_eq!(evidence.expired_legacy_services, HashSet::from([key]));
        assert!(!evidence.v1_ambiguity_present);
        crate::process::test_legacy_ownership_at(evidence, now + 30_000, false);

        run_gc(now + 31_000);
        assert!(!path.exists());
        let resumed_at = now + 32_000;
        let evidence = collect(after_gc, resumed_at);
        assert_eq!(evidence.expired_legacy_services, HashSet::from([key]));
        let ambiguity = evidence.v1_ambiguity_present;
        crate::process::test_legacy_ownership_at(evidence, resumed_at, false);
        assert!(!ambiguity);
        crate::process::test_paused_scan_keeps_service_transfer_and_authorizes_desktop(
            collect(transfer, resumed_at),
            resumed_at,
        );
        crate::process::test_paused_legacy_sequence(initial, now, || {
            [(resumed_at, collect(previously_live, resumed_at), false)]
        });
    }
}

#[test]
fn paused_single_scan_keeps_guard_for_other_live_or_unwitnessed_v1_service() {
    for other_live in [false, true] {
        let (fixture, exiting, key) = v1_clock_fixture();
        let other = other_live.then(|| v1_clock_service(&fixture, "other.json"));
        let now = now_unix_ms();
        let begin = || LinuxRegistrationScan::begin_at_time(&fixture.legacy(), now).unwrap();
        let mut paused = begin();
        assert_eq!(paused.legacy.witnesses.len(), 1 + usize::from(other_live));
        drop(paused.lock.take());
        drop(exiting);
        if other_live {
            let (_, gc) = begin().collect_at(now, || {}).unwrap();
            let result = gc.unwrap().run_at(now);
            assert!(result.errors.is_empty(), "{:?}", result.errors);
        } else {
            // Model the old service deleting its registration on exit, without GC.
            fs::remove_file(fixture.legacy().join("old.json")).unwrap();
        }
        let resumed_at = now + 32_000;
        let (evidence, _) = paused.collect_at(resumed_at, || {}).unwrap();
        if let Some((_, other_key)) = &other {
            assert_eq!(evidence.expired_legacy_services, HashSet::from([key]));
            assert!(
                evidence
                    .registrations
                    .iter()
                    .any(|record| { record.is_legacy_v1 && record.legacy_key() == *other_key })
            );
        } else {
            assert!(evidence.expired_legacy_services.is_empty());
            assert!(evidence.stale_legacy_services.is_empty());
        }
        assert!(evidence.v1_ambiguity_present);
        crate::process::test_legacy_ownership_at(evidence, resumed_at, true);
    }
}

#[test]
fn paused_observer_falls_back_once_when_v1_exit_evidence_is_gone() {
    enum Exit {
        WitnessCollected,
        SelfUnregistered,
    }
    for (exit, lockless) in [
        (Exit::WitnessCollected, false),
        (Exit::WitnessCollected, true),
        (Exit::SelfUnregistered, false),
    ] {
        let (fixture, service, key) = v1_clock_fixture();
        let now = now_unix_ms();
        let sample = |time| fixture.sample_at(time, lockless);
        let path = fixture.legacy().join("old.json");
        crate::process::test_paused_legacy_sequence(sample(now).0, now, || {
            drop(service);
            let resumed_at = match exit {
                Exit::WitnessCollected => {
                    assert!(sample(now).1.run_at(now).errors.is_empty());
                    let collect_at = now + V1_EXIT_WITNESS_RETENTION_MS;
                    let (expired, gc) = sample(collect_at);
                    assert_eq!(expired.expired_legacy_services, HashSet::from([key]));
                    let result = gc.run_at(collect_at);
                    assert!(result.errors.is_empty(), "{:?}", result.errors);
                    assert!(!path.exists());
                    let witness = V1ExitWitness {
                        pid: key.0,
                        started_at_micros: key.1,
                        observed_stale_unix_ms: now,
                    };
                    assert!(!fixture.legacy().join(witness.name()).exists());
                    collect_at + 1_000
                }
                Exit::SelfUnregistered => {
                    fs::remove_file(&path).unwrap();
                    now + 32_000
                }
            };
            [0, 10_000, 15_000, 20_000, 29_000, 30_000, 31_000].map(|offset| {
                let time = resumed_at + offset;
                let evidence = sample(time).0;
                assert!(evidence.expired_legacy_services.is_empty());
                assert!(!evidence.v1_ambiguity_present);
                (time, evidence, offset < 30_000)
            })
        });
    }
}

// Use the real legacy reader and GC, with deterministic Unix-ms clock inputs.
fn v1_clock_fixture() -> (Fixture, ChildGuard, (u32, u64, u64)) {
    let fixture = Fixture::new();
    fs::create_dir(fixture.legacy()).unwrap();
    let (service, key) = v1_clock_service(&fixture, "old.json");
    (fixture, service, key)
}

fn v1_clock_service(fixture: &Fixture, name: &str) -> (ChildGuard, (u32, u64, u64)) {
    let service = ChildGuard(
        Command::new("/bin/cat")
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let live = crate::process_snapshot(service.0.id()).unwrap();
    let key = (live.id, live.started_at_micros, 1);
    let bytes = serde_json::to_vec(&Record {
        pid: key.0,
        started_at_micros: key.1,
        executable: live.executable,
        stat_inode: None,
    })
    .unwrap();
    let dir = open_directory(&fixture.legacy(), false).unwrap();
    publish(&dir, name, &bytes).unwrap();
    (service, key)
}

#[test]
fn slow_gc_timestamps_v1_exit_witness_at_staleness_confirmation() {
    let (fixture, mut service, key) = v1_clock_fixture();
    let now = now_unix_ms();
    let clock = std::cell::Cell::new(now);
    let sample = |time| fixture.sample_at(time, false);
    let (live, gc) = sample(now);
    assert_eq!(live.registrations.len(), 1);
    assert!(service.0.try_wait().unwrap().is_none());
    let result = gc.run_with_clock(
        || clock.get(),
        || {
            clock.set(now + 31_000);
            service.0.kill().unwrap();
            service.0.wait().unwrap();
            clock.set(now + 32_000);
        },
        || {},
    );
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let dir = open_directory(&fixture.legacy(), false).unwrap();
    let name = V1ExitWitness {
        pid: key.0,
        started_at_micros: key.1,
        observed_stale_unix_ms: now,
    }
    .name();
    let witness = V1ExitWitness::read(&dir, OsStr::new(&name))
        .unwrap()
        .unwrap();
    assert_eq!(witness.observed_stale_unix_ms, now + 32_000);
    assert_eq!(witness.deadline_unix_ms(), now + 62_000);
    for (offset, pending) in [
        (33_000, true),
        (61_000, true),
        (62_000, false),
        (63_000, false),
    ] {
        crate::process::test_legacy_ownership_at(sample(now + offset).0, now + offset, pending);
    }
}

#[test]
fn delayed_classification_honors_sampled_v1_deadline_without_extension() {
    let (fixture, service, key) = v1_clock_fixture();
    drop(service);
    let now = now_unix_ms();
    let sample = |time| fixture.sample_at(time, false);
    assert!(sample(now).1.run_at(now).errors.is_empty());
    // Both frames capture the same disk evidence before classification in either.
    let on_time = sample(now + 29_000).0;
    let delayed = sample(now + 29_000).0;
    assert_eq!(
        delayed.stale_legacy_services.get(&key),
        Some(&(now + 30_000))
    );
    crate::process::test_legacy_ownership_at(on_time, now + 29_500, true);
    crate::process::test_legacy_ownership_at(delayed, now + 39_000, false);
    crate::process::test_legacy_ownership_at(sample(now + 39_000).0, now + 39_000, false);
}

#[test]
fn live_v1_successor_after_published_exit_has_its_own_grace() {
    for (lockless, defer_gc) in [(false, false), (false, true), (true, false)] {
        for unregister in [false, true] {
            eprintln!("lockless={lockless} defer_gc={defer_gc} unregister={unregister}");
            let fixture = Fixture::new();
            fs::create_dir(fixture.legacy()).unwrap();
            let dir = open_directory(&fixture.legacy(), false).unwrap();
            let now = now_unix_ms();
            let scan = |time| fixture.sample_at(time, lockless);
            // A lockless frame may first see the successor in the final read.
            let early = lockless.then(|| scan(now));
            let (service, key) = v1_clock_service(&fixture, "old.json");
            // Model the kernel reusing this PID in the same start tick. A wrote
            // the original unscoped witness; B is a real live process and its
            // legacy registration has no stat inode.
            let old = V1ExitWitness {
                pid: key.0,
                started_at_micros: key.1,
                observed_stale_unix_ms: now - 31_000,
            };
            publish(&dir, &old.name(), &serde_json::to_vec(&old).unwrap()).unwrap();
            let (mut live, mut gc) = early.unwrap_or_else(|| scan(now));
            if lockless {
                merge_late_lockless_legacy(&fixture.legacy(), &mut live);
                gc.remember_successors(&live);
            }
            crate::process::test_legacy_ownership_at(live, now, true);
            let reader =
                defer_gc.then(|| LinuxRegistrationScan::begin_at(&fixture.legacy()).unwrap());
            let result = gc.run_at(now);
            assert!(result.errors.is_empty(), "{:?}", result.errors);

            drop(service);
            if unregister {
                fs::remove_file(fixture.legacy().join("old.json")).unwrap();
            }
            let exited = now + 2000;
            drop(reader);
            let (unbound, gc) = scan(exited);
            crate::process::test_legacy_ownership_at(unbound, exited, true);
            assert!(gc.run_at(exited).errors.is_empty());
            // Independent observations share B's cutoff; neither A's old
            // deadline nor repeated GC starts another interval.
            for (offset, pending) in [(29_999, true), (30_000, false), (32_000, false)] {
                let time = exited + offset;
                let (evidence, gc) = scan(time);
                crate::process::test_legacy_ownership_at(evidence, time, pending);
                assert!(gc.run_at(time).errors.is_empty());
            }
        }
    }
}

#[test]
fn unwitnessed_stale_json_does_not_clamp_later_official_witness_deadline() {
    let (fixture, service, key) = v1_clock_fixture();
    drop(service);
    let now = now_unix_ms();
    let first = LinuxRegistrationScan::begin_at_time(&fixture.legacy(), now).unwrap();
    assert!(first.legacy.unwitnessed_stale.contains(&key));
    assert!(first.legacy.exit_deadlines.is_empty());
    let (_, mut gc) = fixture.sample_at(now + 10_000, false);
    // Run the publisher without a lock, while the earlier reader holds LOCK_SH.
    gc.lock = None;
    assert!(gc.run_at(now + 10_000).errors.is_empty());
    let (evidence, _) = first.collect_at(now + 10_000, || {}).unwrap();
    assert!(evidence.unwitnessed_stale_legacy_services.is_empty());
    assert_eq!(
        evidence.stale_legacy_services.get(&key),
        Some(&(now + 40_000))
    );
    crate::process::test_legacy_ownership_at(evidence, now + 39_000, true);
}

#[test]
#[ignore = "requires an authorized writable NFS mount in one PID namespace"]
fn real_nfs_mount_preserves_atomic_handoff_and_cross_scan_protection() {
    check_real_mount(
        "real_nfs_mount_preserves_atomic_handoff_and_cross_scan_protection",
        "CODEXHOST_NFS_TEST_DIR",
        nix::sys::statfs::NFS_SUPER_MAGIC,
    );
}

#[test]
#[ignore = "requires an authorized writable FUSE mount in one PID namespace"]
fn real_fuse_mount_preserves_atomic_handoff_and_cross_scan_protection() {
    check_real_mount(
        "real_fuse_mount_preserves_atomic_handoff_and_cross_scan_protection",
        "CODEXHOST_FUSE_TEST_DIR",
        nix::sys::statfs::FUSE_SUPER_MAGIC,
    );
}

fn check_real_mount(name: &str, mount_env: &str, filesystem: nix::sys::statfs::FsType) {
    use crate::linux_process_observation::tree_snapshots;
    use crate::process::ObservedProcessTree;
    use nix::sys::{
        signal::{Signal, kill},
        wait::{WaitPidFlag, WaitStatus, waitpid},
    };
    use nix::unistd::Pid;
    use std::io::{BufRead, BufReader};
    let test = format!("independent_service::linux_service_registry::tests::{name}");
    const ROLE: &str = "CODEXHOST_TEST_NFS_ROLE";
    let command = |role: &str| {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", test.as_str(), "--ignored", "--nocapture"])
            .env(ROLE, role);
        command
    };
    let role = std::env::var(ROLE);
    if !matches!(role.as_deref(), Ok("supervisor" | "observer")) {
        let nfs = PathBuf::from(
            std::env::var_os(mount_env)
                .expect("set the test directory to an authorized writable mount"),
        );
        let home = Fixture(nix::unistd::mkdtemp(&nfs.join("codexhost-nfs-XXXXXX")).unwrap());
        let dir = open_directory(&home.0, false).unwrap();
        assert_eq!(
            nix::sys::statfs::fstatfs(&dir).unwrap().filesystem_type(),
            filesystem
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
        let start = Barrier::new(2);
        let register = || {
            start.wait();
            crate::register_independent_service()
        };
        let (first, second) = std::thread::scope(|scope| {
            let other = scope.spawn(register);
            (register(), other.join().unwrap())
        });
        let (handle, error) = match (first, second) {
            (Ok(handle), Err(error)) | (Err(error), Ok(handle)) => (handle, error),
            _ => panic!("expected one successful self-registration and one duplicate"),
        };
        assert!(matches!(error, PlatformError::Io(e) if e.kind() == ErrorKind::AlreadyExists));
        let handle = handle.handle;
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
        filesystem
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
    let mut old = worker();
    let live = crate::process_snapshot(old.0.id()).unwrap();
    let key = (live.id, live.started_at_micros, 1);
    let bytes = serde_json::to_vec(&Record {
        pid: live.id,
        started_at_micros: live.started_at_micros,
        executable: live.executable,
        stat_inode: None,
    })
    .unwrap();
    publish(
        &open_directory(&legacy, false).unwrap(),
        "fresh.json",
        &bytes,
    )
    .unwrap();
    old.0.kill().unwrap();
    old.0.wait().unwrap();
    let now = now_unix_ms();
    File::open(legacy.join("fresh.json"))
        .unwrap()
        .set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(now))
        .unwrap();
    let witness = V1ExitWitness {
        pid: key.0,
        started_at_micros: key.1,
        observed_stale_unix_ms: now,
    }
    .name();
    let scan_at = |time| {
        let scan = LinuxRegistrationScan::begin_at_time(&legacy, time).unwrap();
        assert!(!scan.uses_directory_lock());
        scan.collect_at(time, || {}).unwrap()
    };
    let (_, gc) = scan_at(now);
    assert!(gc.unwrap().run_at(now).errors.is_empty());
    assert!(legacy.join("fresh.json").exists());
    assert!(legacy.join(&witness).exists());
    assert_eq!(
        scan_at(now + 29_000).0.stale_legacy_services.get(&key),
        Some(&(now + 30_000))
    );
    let (expired, gc) = scan_at(now + 31_000);
    assert!(!expired.v1_ambiguity_present);
    assert!(gc.unwrap().run_at(now + 31_000).errors.is_empty());
    assert!(!legacy.join("fresh.json").exists());
    assert!(legacy.join(&witness).exists());
    let expired = scan_at(now + 32_000).0;
    assert!(expired.expired_legacy_services.contains(&key));
    assert!(!expired.v1_ambiguity_present);
    let collect_at = now + V1_EXIT_WITNESS_RETENTION_MS;
    let result = scan_at(collect_at).1.unwrap().run_at(collect_at);
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    assert!(!legacy.join(&witness).exists());
}

fn verified_successor(fixture: &Fixture, name: &str, now: u64) -> (ChildGuard, LegacyKey) {
    let (service, (pid, start, _)) = v1_clock_service(fixture, name);
    let witness = V1ExitWitness {
        pid,
        started_at_micros: start,
        observed_stale_unix_ms: now,
    };
    let dir = open_directory(&fixture.legacy(), false).unwrap();
    publish(
        &dir,
        &witness.name(),
        &serde_json::to_vec(&witness).unwrap(),
    )
    .unwrap();
    (service, (pid, start, 2))
}

#[test]
fn v1_history_retries_successor_after_directory_recovers() {
    for (legacy, missing) in [(false, true), (true, true), (true, false)] {
        let fixture = Fixture::new();
        fs::create_dir(fixture.legacy()).unwrap();
        let now = now_unix_ms();
        let (service, key) = verified_successor(&fixture, "live.json", now);
        let (_, gc) = fixture.sample_at(now, false);
        fs::remove_file(fixture.legacy().join("live.json")).unwrap();
        drop(service);
        let path = if legacy {
            fixture.legacy()
        } else {
            fixture.authoritative()
        };
        let backup = fixture.0.join("backup");
        if missing {
            fs::rename(&path, &backup).unwrap();
        } else {
            fs::set_permissions(&path, fs::Permissions::from_mode(0o777)).unwrap();
        }
        let mut result = gc.run_at(now);
        assert!(result.retry_successors.contains_key(&key));
        if missing {
            fs::rename(backup, path).unwrap();
        } else {
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let (_, mut retry) = fixture.sample_at(now, false);
        retry.retry_successors(&mut result.retry_successors);
        let result = retry.run_at(now);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(result.retry_successors.is_empty());
        assert!(
            fixture
                .sample_at(now, false)
                .0
                .stale_legacy_services
                .contains_key(&key)
        );
    }
}

#[test]
fn v1_history_only_retries_failed_successor_publications() {
    for deferred in [false, true] {
        let fixture = Fixture::new();
        fs::create_dir(fixture.legacy()).unwrap();
        let now = now_unix_ms();
        let (_first, bad) = verified_successor(&fixture, "a.json", now);
        let (_second, good) = verified_successor(&fixture, "b.json", now);
        let (_, gc) = fixture.sample_at(now, false);
        for name in ["a.json", "b.json"] {
            fs::remove_file(fixture.legacy().join(name)).unwrap();
        }
        let reader = deferred.then(|| fixture.scan());
        let marker = |key: LegacyKey| format!(".v1-successor.{}-{}.2", key.0, key.1);
        let dir = open_directory(&fixture.legacy(), false).unwrap();
        publish(&dir, &marker(bad), b"broken").unwrap();
        let mut result = gc.run_at(now);
        assert_eq!(
            result.retry_successors.keys().copied().collect::<Vec<_>>(),
            [bad]
        );
        assert_eq!(result.errors.len(), 1);
        assert_eq!(
            result.errors[0].path.as_deref(),
            Some(OsStr::new(&marker(bad)))
        );
        assert!(fixture.legacy().join(marker(good)).is_file());
        drop(reader);
        fs::remove_file(fixture.legacy().join(marker(bad))).unwrap();
        let (_, mut retry) = fixture.sample_at(now, false);
        retry.retry_successors(&mut result.retry_successors);
        let result = retry.run_at(now);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(result.retry_successors.is_empty());
        assert!(fixture.legacy().join(marker(bad)).is_file());
    }
}

#[test]
fn v1_history_installs_complete_files_without_replacing_the_winner() {
    let fixture = Fixture::new();
    let dir = open_directory(&fixture.0, false).unwrap();
    for name in [".v1-exit.42-17", ".v1-successor.42-17.2"] {
        assert!(publish_if_absent(&dir, name, b"winner").unwrap());
        let winner = File::open(fixture.0.join(name)).unwrap();
        assert!(!publish_if_absent(&dir, name, b"late").unwrap());
        assert!(names_file(&dir, name, &winner).unwrap());
        assert_eq!(fs::read(fixture.0.join(name)).unwrap(), b"winner");
    }
    assert_eq!(record_names(&dir).unwrap().len(), 2);
}

#[test]
fn v1_history_corrupt_exit_preserves_its_marker_and_collects_other_history() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.legacy()).unwrap();
    let now = now_unix_ms();
    let (first, bad) = verified_successor(&fixture, "a.json", now);
    let (second, good) = verified_successor(&fixture, "b.json", now);
    assert!(
        fixture
            .sample_at(now, false)
            .1
            .run_at(now)
            .errors
            .is_empty()
    );
    for name in ["a.json", "b.json"] {
        fs::remove_file(fixture.legacy().join(name)).unwrap();
    }
    drop((first, second));
    let dir = open_directory(&fixture.legacy(), false).unwrap();
    let bad_exit = format!(".v1-exit.{}-{}.2", bad.0, bad.1);
    let marker = |key: LegacyKey| format!(".v1-successor.{}-{}.2", key.0, key.1);
    publish(&dir, &bad_exit, b"broken").unwrap();
    let later = now + V1_EXIT_WITNESS_RETENTION_MS;
    let result = fixture.sample_at(later, false).1.run_at(later);
    assert_eq!(result.errors.len(), 1);
    assert_eq!(
        result.errors[0].path.as_deref(),
        Some(OsStr::new(&bad_exit))
    );
    assert!(fixture.legacy().join(marker(bad)).is_file());
    assert!(!fixture.legacy().join(marker(good)).exists());
    assert!(
        fixture
            .sample_at(later, false)
            .0
            .stale_legacy_services
            .contains_key(&good)
    );
    for (pid, start, _) in [bad, good] {
        assert!(
            !fixture
                .legacy()
                .join(format!(".v1-exit.{pid}-{start}"))
                .exists()
        );
    }
    fs::remove_file(fixture.legacy().join(bad_exit)).unwrap();
    assert!(
        fixture
            .sample_at(later, false)
            .1
            .run_at(later)
            .errors
            .is_empty()
    );
    assert!(!fixture.legacy().join(marker(bad)).exists());
}

#[test]
fn parse_legacy_fixed_name_matches_canonical_v1_filenames_only() {
    assert_eq!(
        parse_legacy_fixed_name(OsStr::new("42-10000.json")),
        Some((42, 10000))
    );
    assert_eq!(
        parse_legacy_fixed_name(OsStr::new("1-0.json")),
        Some((1, 0))
    );
    for non_fixed in [
        "v1-svc-42-10000-0123456789abcdef0123456789abcdef-0.json",
        "42-10000-99.json",
        "042-10000.json",
        "42-+10000.json",
        "old.json",
        "42-10000.tmp",
    ] {
        assert_eq!(
            parse_legacy_fixed_name(OsStr::new(non_fixed)),
            None,
            "{non_fixed}"
        );
    }
}

#[test]
fn delayed_gc_preserves_same_path_legacy_fixed_successor_and_collects_after_exit() {
    for lockless in [false, true] {
        let fixture = Fixture::new();
        fs::create_dir(fixture.legacy()).unwrap();
        let mut supervisor = ChildGuard(
            Command::new("/bin/sleep")
                .arg("120")
                .process_group(0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let root = crate::process_snapshot(supervisor.0.id()).unwrap();
        let live_inode = ProcessInstance::capture(root.id)
            .unwrap()
            .unwrap()
            .0
            .stat_inode;
        let fixed_name = format!("{}-{}.json", root.id, root.started_at_micros);
        let fixed = fixture.legacy().join(&fixed_name);
        let stale = Record {
            pid: root.id,
            started_at_micros: root.started_at_micros,
            executable: root.executable.clone(),
            stat_inode: Some(live_inode ^ 1),
        };
        let old_file = File::options()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&fixed)
            .unwrap();
        serde_json::to_writer(&old_file, &stale).unwrap();
        let now = now_unix_ms();
        old_file
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(now - 60_000))
            .unwrap();
        drop(old_file);

        let (_, delayed_gc) = fixture.sample_at(now, lockless);
        let mut successor_inode = None;
        let successor_bytes = serde_json::to_vec(&Record {
            pid: root.id,
            started_at_micros: root.started_at_micros,
            executable: root.executable.clone(),
            stat_inode: None,
        })
        .unwrap();
        let past_birth = root
            .started_at_micros
            .saturating_add(LEGACY_FIXED_NAME_BIRTH_GRACE_MICROS)
            .saturating_add(1_000_000);
        let result = delayed_gc.run_at_with_boot_clock(now, past_birth, || {
            // Uncoordinated removal followed by a live v1 successor at the same fixed path.
            fs::remove_file(&fixed).unwrap();
            let file = File::options()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&fixed)
                .unwrap();
            (&file).write_all(&successor_bytes).unwrap();
            file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(now - 60_000))
                .unwrap();
            successor_inode = Some(file.metadata().unwrap().ino());
        });
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(
            fixed.exists(),
            "delayed GC unlinked same-path fixed successor"
        );
        assert_eq!(
            fs::metadata(&fixed).unwrap().ino(),
            successor_inode.unwrap()
        );
        assert_eq!(fs::read(&fixed).unwrap(), successor_bytes);
        let (evidence, track_gc) = fixture.sample_at(now, lockless);
        assert_eq!(evidence.registrations.len(), 1);
        assert!(evidence.registrations[0].is_legacy_v1);
        assert_eq!(
            evidence.registrations[0].legacy_key(),
            (root.id, root.started_at_micros, 2)
        );
        assert!(
            track_gc
                .run_at_with_boot_clock(now, past_birth, || {})
                .errors
                .is_empty()
        );
        assert!(fixed.exists());

        supervisor.0.kill().unwrap();
        supervisor.0.wait().unwrap();
        let before_birth = root
            .started_at_micros
            .saturating_add(LEGACY_FIXED_NAME_BIRTH_GRACE_MICROS)
            .saturating_sub(1);
        let exit_time = now + 1_000;
        let (_, early_gc) = fixture.sample_at(exit_time, lockless);
        let early = early_gc.run_at_with_boot_clock(exit_time, before_birth, || {});
        assert!(early.errors.is_empty(), "{:?}", early.errors);
        assert!(
            fixed.exists(),
            "fixed legacy file must wait for boot birth grace"
        );
        let gen2_witness = fixture
            .legacy()
            .join(format!(".v1-exit.{}-{}.2", root.id, root.started_at_micros));
        assert!(gen2_witness.exists());

        let collect_time = exit_time + 31_000;
        let collect_boot = root
            .started_at_micros
            .saturating_add(LEGACY_FIXED_NAME_BIRTH_GRACE_MICROS);
        let (_, final_gc) = fixture.sample_at(collect_time, lockless);
        let final_result = final_gc.run_at_with_boot_clock(collect_time, collect_boot, || {});
        assert!(final_result.errors.is_empty(), "{:?}", final_result.errors);
        assert!(
            !fixed.exists(),
            "expired fixed legacy file was not collected"
        );
    }
}

#[test]
fn delayed_gc_preserves_unique_v2_mirror_successor() {
    for unregister in [false, true] {
        let fixture = Fixture::new();
        let supervisor = ChildGuard(
            Command::new("/bin/sleep")
                .arg("120")
                .process_group(0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let root = crate::process_snapshot(supervisor.0.id()).unwrap();
        let register =
            || LinuxRegistrationHandle::register(root.clone(), &fixture.legacy()).unwrap();
        let first = register();
        let old = fixture.legacy().join(&first.legacy_name);
        assert_eq!(first.unregister().unwrap(), UnregisterOutcome::Removed);
        let old_inode = ProcessInstance::capture(root.id)
            .unwrap()
            .unwrap()
            .0
            .stat_inode
            ^ 1;
        let stale = Record {
            pid: root.id,
            started_at_micros: root.started_at_micros,
            executable: root.executable.clone(),
            stat_inode: Some(old_inode),
        };
        let file = File::options()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&old)
            .unwrap();
        serde_json::to_writer(&file, &stale).unwrap();
        let now = now_unix_ms();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(now - 60_000))
            .unwrap();
        drop(file);

        let (_, delayed_gc) = fixture.sample_at(now, true);
        let mut successor = None;
        let mut mirror_info = None;
        let result = delayed_gc.run_at_with_legacy_publish_hook(now, || {
            let (_, other) = fixture.sample_at(now, true);
            let other_result = other.run_at(now);
            assert!(
                other_result.errors.is_empty() && !old.exists(),
                "{:?}",
                other_result.errors
            );
            let next = register();
            let mirror = fixture.legacy().join(&next.legacy_name);
            let primary = fixture.authoritative().join(format!("{}.json", next.id()));
            let inode = fs::metadata(&mirror).unwrap().ino();
            if unregister {
                assert_eq!(next.unregister().unwrap(), UnregisterOutcome::Removed);
            }
            mirror_info = Some((mirror, primary, inode, next.id().to_owned()));
            successor = Some(next);
        });
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let (mirror, primary, inode, id) = mirror_info.unwrap();
        let evidence = fixture.scan().collect_evidence().unwrap().0;
        if unregister {
            assert!(!mirror.exists() && !primary.exists());
            assert!(evidence.registrations.is_empty());
        } else {
            assert!(mirror.exists(), "delayed GC unlinked the successor mirror");
            assert_eq!(fs::metadata(&mirror).unwrap().ino(), inode);
            assert!(primary.exists());
            assert_eq!(evidence.registrations.len(), 1);
            assert_eq!(evidence.registrations[0].service_instance_id, id);
        }
        assert!(!old.exists());
        drop(successor);
    }
}

#[test]
fn fixed_name_mismatched_pid_preserves_live_name_owner() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.legacy()).unwrap();
    let mut dead = worker();
    let dead_snapshot = crate::process_snapshot(dead.0.id()).unwrap();
    dead.0.kill().unwrap();
    dead.0.wait().unwrap();
    let mut live = ChildGuard(
        Command::new("/bin/sleep")
            .arg("120")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let live_snapshot = crate::process_snapshot(live.0.id()).unwrap();
    let fixed = fixture.legacy().join(format!(
        "{}-{}.json",
        live_snapshot.id, live_snapshot.started_at_micros
    ));
    let file = File::options()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&fixed)
        .unwrap();
    serde_json::to_writer(
        &file,
        &Record {
            pid: dead_snapshot.id,
            started_at_micros: dead_snapshot.started_at_micros,
            executable: dead_snapshot.executable,
            stat_inode: None,
        },
    )
    .unwrap();
    let now = now_unix_ms();
    file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(now - 60_000))
        .unwrap();
    drop(file);
    let past_birth = live_snapshot
        .started_at_micros
        .max(dead_snapshot.started_at_micros)
        .saturating_add(LEGACY_FIXED_NAME_BIRTH_GRACE_MICROS)
        .saturating_add(1_000_000);

    let (_, gc) = fixture.sample_at(now, false);
    assert!(
        gc.run_at_with_boot_clock(now, past_birth, || {})
            .errors
            .is_empty()
    );
    assert!(
        fixed.exists(),
        "must not unlink fixed file owned by a live PID/start"
    );

    live.0.kill().unwrap();
    live.0.wait().unwrap();
    let (_, gc) = fixture.sample_at(now, false);
    assert!(
        gc.run_at_with_boot_clock(now, past_birth, || {})
            .errors
            .is_empty()
    );
    assert!(
        !fixed.exists(),
        "fixed file must be collected after name owner exits"
    );
}

#[test]
fn registration_lock_serializes_alias_writers_and_recovers_orphan_mirrors() {
    const TEST: &str = "independent_service::linux_service_registry::tests::registration_lock_serializes_alias_writers_and_recovers_orphan_mirrors";
    const ROLE: &str = "CODEXHOST_TEST_REG_LOCK_ROLE";
    let wait_file = |path: &Path| {
        let deadline = Instant::now() + Duration::from_secs(12);
        while !path.exists() {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {}",
                path.display()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    };
    if std::env::var(ROLE).as_deref() == Ok("register") {
        let root = PathBuf::from(std::env::var_os("CODEXHOST_TEST_REG_ROOT").unwrap());
        let marker = PathBuf::from(std::env::var_os("CODEXHOST_TEST_REG_MARKER").unwrap());
        let pid: u32 = std::env::var("CODEXHOST_TEST_REG_PID")
            .unwrap()
            .parse()
            .unwrap();
        let pause = std::env::var_os("CODEXHOST_TEST_REG_PAUSE").map(PathBuf::from);
        let legacy = root.join("independent-processes");
        fs::write(marker.with_extension("started"), []).unwrap();
        let write_result = |value: &str| {
            let pending = marker.with_extension("pending");
            fs::write(&pending, value).unwrap();
            fs::rename(pending, &marker).unwrap();
        };
        match LinuxRegistrationHandle::register_with_after_mirror_hook(
            crate::process_snapshot(pid).unwrap(),
            &legacy,
            || {
                if let Some(pause) = &pause {
                    fs::write(pause, []).unwrap();
                    wait_file(&pause.with_extension("release"));
                }
            },
        ) {
            Ok(handle) => {
                write_result(handle.id());
                wait_file(&marker.with_extension("release"));
                assert_eq!(handle.unregister().unwrap(), UnregisterOutcome::Removed);
            }
            Err(PlatformError::Io(e)) if e.kind() == ErrorKind::AlreadyExists => {
                write_result("duplicate");
            }
            Err(e) => panic!("{e:?}"),
        }
        return;
    }
    let json_paths = |dir: &Path| -> Vec<PathBuf> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension() == Some(OsStr::new("json")))
            .collect()
    };
    let helper = |root: &Path, pid: u32, marker: &Path| {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", TEST, "--nocapture"])
            .env(ROLE, "register")
            .env("CODEXHOST_TEST_REG_ROOT", root)
            .env("CODEXHOST_TEST_REG_PID", pid.to_string())
            .env("CODEXHOST_TEST_REG_MARKER", marker);
        cmd
    };

    // 1. Two processes racing via a symlink alias serialize on the directory inode flock.
    let fixture = Fixture::new();
    let supervisor = ChildGuard(
        Command::new("/bin/sleep")
            .arg("120")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let alias_dir = Fixture::new();
    let alias = alias_dir.0.join("alias");
    std::os::unix::fs::symlink(&fixture.0, &alias).unwrap();
    let a = fixture.0.join("a");
    let b = fixture.0.join("b");
    let pause = fixture.0.join("after-mirror");
    let mut first = ChildGuard(
        helper(&fixture.0, supervisor.0.id(), &a)
            .env("CODEXHOST_TEST_REG_PAUSE", &pause)
            .spawn()
            .unwrap(),
    );
    wait_file(&pause);
    assert_eq!(json_paths(&fixture.legacy()).len(), 1);
    assert!(json_paths(&fixture.authoritative()).is_empty());
    let mut second = ChildGuard(helper(&alias, supervisor.0.id(), &b).spawn().unwrap());
    wait_file(&b.with_extension("started"));
    let lock = File::open(fixture.authoritative()).unwrap();
    assert!(matches!(lock.try_lock(), Err(TryLockError::WouldBlock)));
    let inode = format!(":{}", lock.metadata().unwrap().ino());
    let waiter = second.0.id().to_string();
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let locks = fs::read_to_string("/proc/locks").unwrap();
        if locks.lines().any(|line| {
            line.contains("-> FLOCK")
                && line.split_whitespace().any(|word| word == waiter)
                && line.split_whitespace().any(|word| word.ends_with(&inode))
        }) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "alias writer did not queue on the held flock: {locks}"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    fs::write(pause.with_extension("release"), []).unwrap();
    wait_file(&a);
    wait_file(&b);
    let id = fs::read_to_string(&a).unwrap();
    let other = fs::read_to_string(&b).unwrap();
    let mirrors = json_paths(&fixture.legacy());
    let primary = json_paths(&fixture.authoritative());
    assert_eq!(
        (other.as_str(), mirrors.len(), primary.len()),
        ("duplicate", 1, 1),
        "first={id}, second={other}"
    );
    assert_eq!(primary[0].file_stem().unwrap(), id.as_str());
    let evidence = fixture.scan().collect_evidence().unwrap().0;
    assert_eq!(evidence.registrations.len(), 1);
    assert_eq!(evidence.registrations[0].service_instance_id, id);
    fs::write(a.with_extension("release"), []).unwrap();
    assert!(first.0.wait().unwrap().success() && second.0.wait().unwrap().success());

    // 2. An interrupted publisher leaves an orphan mirror that a retry cleans up.
    let retry_fixture = Fixture::new();
    let orphan_pause = retry_fixture.0.join("mirror-durable");
    let mut interrupted = ChildGuard(
        helper(
            &retry_fixture.0,
            supervisor.0.id(),
            &retry_fixture.0.join("done"),
        )
        .env("CODEXHOST_TEST_REG_PAUSE", &orphan_pause)
        .spawn()
        .unwrap(),
    );
    wait_file(&orphan_pause);
    let orphan = json_paths(&retry_fixture.legacy());
    assert_eq!(orphan.len(), 1);
    assert!(json_paths(&retry_fixture.authoritative()).is_empty());
    interrupted.0.kill().unwrap();
    interrupted.0.wait().unwrap();
    let root = crate::process_snapshot(supervisor.0.id()).unwrap();
    let winner = LinuxRegistrationHandle::register(root.clone(), &retry_fixture.legacy()).unwrap();
    assert_eq!(
        json_paths(&retry_fixture.legacy()),
        [retry_fixture.legacy().join(&winner.legacy_name)]
    );
    assert_eq!(
        json_paths(&retry_fixture.authoritative()),
        [retry_fixture
            .authoritative()
            .join(format!("{}.json", winner.id()))]
    );
    assert!(!orphan[0].exists());
    assert!(
        matches!(LinuxRegistrationHandle::register(root, &retry_fixture.legacy()),
        Err(PlatformError::Io(e)) if e.kind() == ErrorKind::AlreadyExists)
    );
}
