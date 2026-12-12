use std::iter::once_with;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use std::{env, fs, io, thread};

use nix::errno::Errno;
use nix::sys::prctl::set_child_subreaper;
use nix::sys::wait::{WaitPidFlag, WaitStatus, waitpid};
use nix::unistd::{dup, mkdtemp};

use crate::process::ObservedProcessTree;
use crate::{configure_detached_service_command, process_snapshot, register_independent_service};

const ROLE: &str = "CODEXHOST_LINUX_OBSERVATION_TEST_ROLE";
const TIMEOUT: Duration = Duration::from_secs(10);

#[test]
fn ordinary_zombie_group_leader_relays_its_escaped_leaf() {
    run_case(
        "ordinary_zombie_group_leader_relays_its_escaped_leaf",
        Case::Ordinary,
    );
}

#[test]
fn registered_zombie_group_leader_excludes_its_escaped_leaf() {
    run_case(
        "registered_zombie_group_leader_excludes_its_escaped_leaf",
        Case::Registered,
    );
}

#[test]
fn adopted_group_member_stays_transferred_after_failed_tree_validation() {
    run_case(
        "adopted_group_member_stays_transferred_after_failed_tree_validation",
        Case::LeaderFirst,
    );
}

#[test]
fn adopted_service_worker_in_own_process_group() {
    run_case(
        "adopted_service_worker_in_own_process_group",
        Case::OwnGroup,
    );
}

#[test]
fn adoption_between_stat_reads_preserves_the_service_edge() {
    run_case(
        "adoption_between_stat_reads_preserves_the_service_edge",
        Case::DuringReread,
    );
}

#[test]
fn child_witnesses_an_unenumerated_registered_leader() {
    run_case(
        "child_witnesses_an_unenumerated_registered_leader",
        Case::OmitLeader,
    );
}

#[test]
fn lockless_transfer_survives_adoption() {
    run_case("lockless_transfer_survives_adoption", Case::Lockless);
}

#[test]
fn nonleader_cannot_register_or_transfer_its_children() {
    run_case(
        "nonleader_cannot_register_or_transfer_its_children",
        Case::NonLeader,
    );
}

#[derive(Clone, Copy, PartialEq)]
enum Case {
    Ordinary,
    Registered,
    LeaderFirst,
    OwnGroup,
    DuringReread,
    OmitLeader,
    Lockless,
    NonLeader,
}

fn run_case(test: &str, case: Case) {
    match env::var(ROLE).as_deref() {
        Ok("observer") => observe_branch(test, case, &test_home()),
        Ok("leader") => run_leader(test, case, &test_home()),
        Ok("leaf") => {
            // The observer owns the write end, so this leaf stays alive across reparenting.
            io::copy(&mut io::stdin().lock(), &mut io::sink()).unwrap();
        }
        _ => {
            for scratch in [env::temp_dir(), PathBuf::from("/dev/shm")] {
                let Ok(path) = mkdtemp(&scratch.join("codexhost-zombie-XXXXXX")) else {
                    continue;
                };
                let home = TestHome(path);
                let output = test_command(test, "observer")
                    .env("HOME", &home.0)
                    .process_group(0)
                    .output()
                    .unwrap();
                if output.status.code() == Some(77) {
                    continue;
                }
                assert!(
                    output.status.success(),
                    "observer failed with {}\n{}\n{}",
                    output.status,
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr),
                );
                assert!(
                    home.0.join("exit").exists(),
                    "observer did not run the scan"
                );
                return;
            }
            panic!("registered observation requires a filesystem supporting registry locks");
        }
    }
}

pub(crate) fn run_with_writable_home(
    prefix: &str,
    mut run: impl FnMut(&Path) -> std::process::Output,
) {
    for root in [env::temp_dir(), PathBuf::from("/dev/shm")] {
        let Ok(path) = mkdtemp(&root.join(prefix)) else {
            continue;
        };
        let home = TestHome(path);
        let output = run(&home.0);
        if output.status.code() == Some(77) {
            continue;
        }
        assert!(
            output.status.success(),
            "{}: {}\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    panic!("no writable fixture directory with required lock support: {prefix}");
}

struct TestHome(PathBuf);

impl Drop for TestHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn test_home() -> PathBuf {
    env::var_os("HOME").unwrap().into()
}

fn test_command(test: &str, role: &str) -> Command {
    let mut command = Command::new(env::current_exe().unwrap());
    command
        .args([
            "--exact",
            &format!("linux_process_observation::tests::{test}"),
            "--nocapture",
        ])
        .env(ROLE, role);
    command
}

#[allow(
    clippy::zombie_processes,
    reason = "The observer subreaper adopts and reaps the leaf"
)]
fn run_leader(test: &str, case: Case, home: &Path) {
    poll(|| home.join("start").exists().then_some(())).expect("observer did not start the branch");
    let _registration = match case {
        Case::Ordinary => None,
        Case::NonLeader => {
            let snapshot = process_snapshot(std::process::id()).unwrap();
            assert_ne!(snapshot.id, snapshot.process_group_id);
            assert!(matches!(
                register_independent_service(),
                Err(crate::PlatformError::Invalid(_))
            ));
            super::super::independent_service::write_nonleader_fixture(&snapshot);
            None
        }
        _ => Some(register_independent_service().unwrap()),
    };
    let input = dup(io::stdin()).unwrap();
    let mut command = test_command(test, "leaf");
    if case != Case::LeaderFirst {
        command.process_group(0);
    }
    let leaf = command.stdin(Stdio::from(input)).spawn().unwrap();
    fs::write(home.join("leaf.tmp"), leaf.id().to_string()).unwrap();
    fs::rename(home.join("leaf.tmp"), home.join("leaf")).unwrap();
    poll(|| home.join("exit").exists().then_some(())).expect("observer did not release the leader");
    // Leave the leaf running so the observer adopts it and can validate the sampled edge.
}

thread_local! {
    static RELEASE_BEFORE_REREAD: std::cell::Cell<Option<(u32, u32)>> = const { std::cell::Cell::new(None) };
}

fn release_leader(home: &Path, leader: u32) {
    fs::write(home.join("exit"), []).unwrap();
    poll(|| {
        let status = fs::read_to_string(format!("/proc/{leader}/status")).unwrap();
        status
            .lines()
            .any(|line| line.starts_with("State:\tZ"))
            .then_some(())
    })
    .expect("leader did not become a zombie");
}

pub(super) fn before_stat_reread(pid: u32) {
    RELEASE_BEFORE_REREAD.with(|hook| {
        if let Some((leaf, leader)) = hook.get()
            && pid == leaf
        {
            hook.set(None);
            release_leader(&test_home(), leader);
        }
    });
}

fn observe_branch(test: &str, case: Case, home: &Path) {
    set_child_subreaper(true).unwrap();
    let root = process_snapshot(std::process::id()).unwrap();
    assert_eq!(root.process_group_id, root.id);
    let mut tree = ObservedProcessTree::new(root.clone());
    let mut command = test_command(test, "leader");
    if case == Case::Lockless {
        command.process_group(0);
    } else if case == Case::NonLeader {
        // Inherit the Desktop group.
    } else if case == Case::Ordinary {
        command.process_group(0);
    } else {
        if !crate::independent_service::LinuxRegistrationScan::begin()
            .unwrap()
            .uses_directory_lock()
        {
            std::process::exit(77);
        }
        configure_detached_service_command(&mut command).unwrap();
    }
    let mut branch = Branch(Some(command.stdin(Stdio::piped()).spawn().unwrap()));
    let leader = process_snapshot(branch.0.as_ref().unwrap().id()).unwrap();
    assert_eq!(leader.parent_id, root.id);
    if case == Case::NonLeader {
        assert_eq!(leader.process_group_id, root.id);
    } else {
        assert_eq!(leader.process_group_id, leader.id);
    }

    if case == Case::Lockless {
        use std::os::unix::fs::PermissionsExt;
        fs::write(home.join("start"), []).unwrap();
        poll(|| home.join("leaf").exists().then_some(())).expect("service did not register");
        fs::set_permissions(
            home.join(".codexhost/service-registry"),
            fs::Permissions::from_mode(0o777),
        )
        .unwrap();
    }
    let leader_first = matches!(
        case,
        Case::LeaderFirst | Case::OwnGroup | Case::DuringReread | Case::Lockless | Case::NonLeader
    );
    let mut leaf = None;
    let leaf_id = std::cell::Cell::new(None);
    let ids = std::iter::once(root.id)
        .chain(once_with(|| {
            // The registry guard is already held when the scan asks for this PID.
            fs::write(home.join("start"), []).unwrap();
            let pid = poll(|| match fs::read_to_string(home.join("leaf")) {
                Ok(pid) => Some(pid.parse().unwrap()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                Err(error) => panic!("reading leaf PID: {error}"),
            })
            .expect("leader did not start its leaf");
            let snapshot = process_snapshot(pid).unwrap();
            assert_eq!(snapshot.parent_id, leader.id);
            assert_eq!(
                snapshot.process_group_id,
                if case == Case::LeaderFirst {
                    leader.id
                } else {
                    snapshot.id
                }
            );
            leaf = Some(snapshot);
            leaf_id.set(Some(pid));
            if leader_first { leader.id } else { pid }
        }))
        .chain(
            once_with(|| {
                if matches!(case, Case::Lockless | Case::NonLeader) {
                    return leaf_id.get();
                }
                if case == Case::DuringReread {
                    RELEASE_BEFORE_REREAD
                        .with(|hook| hook.set(Some((leaf_id.get().unwrap(), leader.id))));
                } else {
                    release_leader(home, leader.id);
                }
                if leader_first {
                    leaf_id.get()
                } else if case == Case::OmitLeader {
                    None
                } else {
                    Some(leader.id)
                }
            })
            .flatten(),
        );
    let scan = super::scan_pids(
        || Ok(ids),
        &root,
        [root.id],
        Some((root.process_group_id, root.started_at_micros)),
    )
    .unwrap();

    let leaf = leaf.expect("scan did not visit the leaf PID");
    if case == Case::DuringReread {
        assert!(!scan.samples[&leaf.id].inodes.parent_confirmed);
        assert_eq!(
            scan.snapshots
                .iter()
                .find(|p| p.id == leaf.id)
                .unwrap()
                .parent_id,
            leader.id
        );
    }
    if matches!(case, Case::Lockless | Case::NonLeader) {
        let owned = tree.observe_linux_scan(scan).unwrap();
        if case == Case::Lockless {
            assert_eq!(owned.as_slice(), std::slice::from_ref(&root));
        } else {
            assert!(owned.contains(&leader));
            assert!(owned.contains(&leaf));
        }
        fs::write(home.join("exit"), []).unwrap();
        poll(|| {
            process_snapshot(leaf.id)
                .ok()
                .filter(|p| p.parent_id == root.id)
        })
        .expect("leaf was not adopted");
        if case == Case::Lockless {
            assert_eq!(tree.observe().unwrap(), [root]);
        }
        branch.reap(false).unwrap();
        return;
    }
    let reparented = process_snapshot(leaf.id).unwrap();
    assert_eq!(reparented.parent_id, root.id);
    assert_eq!(reparented.started_at_micros, leaf.started_at_micros);
    let mut first_owned = vec![root.clone()];
    let mut second_owned = vec![root.clone()];
    if case == Case::Ordinary {
        first_owned.push(leaf);
        second_owned.push(reparented);
    }
    if leader_first {
        tree.root.executable = home.join("unexpected-root-image");
        assert!(
            tree.observe_linux_scan(scan).is_err(),
            "root validation should fail"
        );
        assert!(tree.test_is_transferred(leaf_id.get().unwrap()));
        tree.root = root.clone();
        let registry = home.join(".codexhost/service-registry");
        fs::rename(&registry, home.join("old-registry")).unwrap();
        // A directory writable by another user forces the legacy scan path.
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir(&registry).unwrap();
        fs::set_permissions(&registry, fs::Permissions::from_mode(0o777)).unwrap();
        // A transiently missing sample must not retire this live, adopted leaf.
        let partial =
            super::scan_pids(|| Ok(std::iter::once(root.id)), &root, [root.id], None).unwrap();
        assert_eq!(tree.observe_linux_scan(partial).unwrap(), [root]);
    } else {
        assert_eq!(
            tree.observe_linux_scan(scan).unwrap(),
            first_owned,
            "first scan"
        );
    }
    assert_eq!(tree.observe().unwrap(), second_owned, "full second scan");
    branch.reap(false).unwrap();
}

fn poll<T>(mut ready: impl FnMut() -> Option<T>) -> Option<T> {
    let deadline = Instant::now() + TIMEOUT;
    loop {
        if let Some(value) = ready() {
            return Some(value);
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(5));
    }
}

struct Branch(Option<Child>);

impl Branch {
    fn reap(&mut self, abort: bool) -> io::Result<()> {
        let Some(mut leader) = self.0.take() else {
            return Ok(());
        };
        drop(leader.stdin.take());
        if abort {
            let _ = leader.kill();
        }
        let status = leader.wait();
        // The isolated subreaper owns the adopted leaf even if setup failed before it reported a PID.
        poll(|| match waitpid(None, Some(WaitPidFlag::WNOHANG)) {
            Err(Errno::ECHILD) => Some(Ok(())),
            Ok(WaitStatus::Exited(_, 0) | WaitStatus::StillAlive) | Err(Errno::EINTR) => None,
            Ok(status) if !abort => Some(Err(io::Error::other(format!("leaf exit: {status:?}")))),
            Ok(_) => None,
            Err(error) => Some(Err(error.into())),
        })
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "reaping adopted leaf"))??;
        let status = status?;
        if abort || status.success() {
            Ok(())
        } else {
            Err(io::Error::other(format!("leader exit: {status}")))
        }
    }
}

impl Drop for Branch {
    fn drop(&mut self) {
        let _ = self.reap(true);
    }
}

#[test]
fn committed_reparented_child_is_protected_with_or_without_environment() {
    use std::io::{BufRead, BufReader, Write};
    const TEST: &str = "committed_reparented_child_is_protected_with_or_without_environment";
    const MODE: &str = "CODEXHOST_TEST_REPARENT_MODE";
    match env::var(ROLE).as_deref() {
        Ok("bound-leader") => {
            let registration = register_independent_service().unwrap();
            let mut line = String::new();
            io::stdin().read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "spawn");
            let mode = env::var(MODE).unwrap();
            let mut command = Command::new("/bin/sh");
            command
                .args(["-c", "printf 'ready\\n'; exec /bin/sleep 20"])
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            if mode == "unbound-crash" {
                // No surviving group, session, or parent-edge evidence.
                crate::background::start_in_new_session(&mut command);
            } else {
                command.process_group(0);
            }
            if mode == "empty" {
                command.env_clear();
            } else {
                registration.configure_managed_child_command(&mut command);
            }
            let mut child = command.spawn().unwrap();
            let mut ready = String::new();
            BufReader::new(child.stdout.take().unwrap())
                .read_line(&mut ready)
                .unwrap();
            assert_eq!(ready, "ready\n");
            let deferred = mode == "bind-during-scan";
            if !deferred && mode != "unbound-crash" {
                registration
                    .register_child_pid(child.id())
                    .unwrap()
                    .unwrap();
            }
            let child_id = child.id();
            println!("child {child_id}");
            drop(child); // The isolated subreaper adopts and reaps the child.
            line.clear();
            io::stdin().read_line(&mut line).unwrap();
            if deferred {
                assert_eq!(line.trim(), "bind");
                registration.register_child_pid(child_id).unwrap().unwrap();
            } else {
                assert_eq!(line.trim(), "handoff");
            }
        }
        Ok("bound-observer") => {
            if !crate::independent_service::LinuxRegistrationScan::begin()
                .unwrap()
                .uses_directory_lock()
            {
                std::process::exit(77);
            }
            set_child_subreaper(true).unwrap();
            let crash = env::var(MODE).as_deref() == Ok("unbound-crash");
            let deferred = env::var(MODE).as_deref() == Ok("bind-during-scan");
            let root = process_snapshot(std::process::id()).unwrap();
            let mut tree = ObservedProcessTree::new(root.clone());
            tree.set_desktop_instance_id("desktop-fixture".into());
            let desktop = if env::var(MODE).as_deref() == Ok("stamped") {
                let output = Command::new("/bin/sh")
                    .args([
                        "-c",
                        "(exec /bin/sleep 20) >/dev/null 2>&1 & printf '%s\\n' \"$!\"",
                    ])
                    .env(crate::CODEX_DESKTOP_MANAGED_ENV, "desktop-fixture")
                    .process_group(0)
                    .output()
                    .unwrap();
                assert!(output.status.success());
                let pid = String::from_utf8(output.stdout)
                    .unwrap()
                    .trim()
                    .parse::<u32>()
                    .unwrap();
                assert_eq!(process_snapshot(pid).unwrap().parent_id, root.id);
                Some(pid)
            } else {
                None
            };
            let mut command = test_command(TEST, "bound-leader");
            configure_detached_service_command(&mut command).unwrap();
            let mut branch = Branch(Some(
                command
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
            ));
            let supervisor = branch.0.as_mut().unwrap();
            let leader = supervisor.id();
            let mut output = BufReader::new(supervisor.stdout.take().unwrap());
            let supervisor = std::cell::RefCell::new(supervisor);
            let mut child_id = None;
            let pids = [root.id, leader]
                .into_iter()
                .chain(desktop)
                .chain(once_with(|| {
                    let mut supervisor = supervisor.borrow_mut();
                    let input = supervisor.stdin.as_mut().unwrap();
                    input.write_all(b"spawn\n").unwrap();
                    let child = loop {
                        let mut line = String::new();
                        assert_ne!(output.read_line(&mut line).unwrap(), 0);
                        if let Some(pid) = line.trim().strip_prefix("child ") {
                            break pid.parse::<u32>().unwrap();
                        }
                    };
                    let pinned = fs::File::open(format!("/proc/{child}/stat")).unwrap();
                    child_id = Some((child, pinned));
                    if deferred {
                        return child;
                    }
                    if crash {
                        supervisor.kill().unwrap();
                        assert!(!supervisor.wait().unwrap().success());
                    } else {
                        input.write_all(b"handoff\n").unwrap();
                        assert!(supervisor.wait().unwrap().success());
                    }
                    let adopted = process_snapshot(child).unwrap();
                    assert_eq!(
                        (adopted.parent_id, adopted.process_group_id),
                        (root.id, child)
                    );
                    child
                }));
            let mut scan = super::scan_pids_before_registry(
                || Ok(pids),
                &root,
                [root.id],
                None,
                || {
                    if deferred {
                        let mut supervisor = supervisor.borrow_mut();
                        supervisor
                            .stdin
                            .as_mut()
                            .unwrap()
                            .write_all(b"bind\n")
                            .unwrap();
                        assert!(supervisor.wait().unwrap().success());
                    }
                },
            )
            .unwrap();
            if deferred {
                assert_eq!(
                    scan.evidence.registrations[0].state,
                    crate::independent_service::RecordState::HandoffOnly
                );
                // Isolate persisted evidence from the sampled parent edge.
                let pid = child_id.as_ref().unwrap().0;
                let snap = scan.snapshots.iter_mut().find(|p| p.id == pid).unwrap();
                snap.parent_id = root.id;
            }
            let (child, _pin) = child_id.unwrap();
            let child_pid = nix::unistd::Pid::from_raw(i32::try_from(child).unwrap());
            if crash {
                assert_eq!(
                    scan.evidence.registrations[0].state,
                    crate::independent_service::RecordState::Prepared
                );
            }
            let result = tree.observe_linux_scan(scan).unwrap();
            assert_eq!(
                result.iter().map(|p| p.id).collect::<Vec<_>>(),
                std::iter::once(root.id).chain(desktop).collect::<Vec<_>>()
            );
            if let Some(pid) = desktop {
                let desktop_pid = nix::unistd::Pid::from_raw(i32::try_from(pid).unwrap());
                tree.signal_processes(&result[1..], nix::sys::signal::Signal::SIGKILL)
                    .unwrap();
                assert!(matches!(
                    waitpid(desktop_pid, None).unwrap(),
                    WaitStatus::Signaled(_, nix::sys::signal::Signal::SIGKILL, _)
                ));
            }
            assert_eq!(tree.cleanup_skipped_pending_count(), usize::from(crash));
            if crash {
                let authoritative = test_home().join(".codexhost/service-registry");
                assert_eq!(
                    fs::read_dir(authoritative).unwrap().count(),
                    1,
                    "only .lock survives GC"
                );
                assert_eq!(tree.observe().unwrap(), [root]);
                assert_eq!(tree.cleanup_skipped_pending_count(), 1);
            }
            let survived = process_snapshot(child).is_ok();
            nix::sys::signal::kill(child_pid, nix::sys::signal::Signal::SIGKILL).unwrap();
            waitpid(child_pid, None).unwrap();
            assert!(survived);
        }
        _ => {
            for mode in ["stamped", "empty", "unbound-crash", "bind-during-scan"] {
                run_with_writable_home("codexhost-bound-child-XXXXXX", |home| {
                    test_command(TEST, "bound-observer")
                        .process_group(0)
                        .env("HOME", home)
                        .env(MODE, mode)
                        .output()
                        .unwrap()
                });
            }
        }
    }
}

#[test]
fn confirmed_transfer_survives_low_descriptor_limit() {
    use rustix::process::{Resource, getrlimit, setrlimit};
    const MODE: &str = "CODEXHOST_TEST_TRANSFER_32_FDS";
    if env::var_os(MODE).is_none() {
        run_with_writable_home("codexhost-fd-transfer-XXXXXX", |home| {
            test_command(
                "confirmed_transfer_survives_low_descriptor_limit",
                "fd-test",
            )
            .env("HOME", home)
            .env(MODE, "1")
            .process_group(0)
            .output()
            .unwrap()
        });
        return;
    }
    let mut limit = getrlimit(Resource::Nofile);
    limit.maximum = Some(limit.maximum.unwrap_or(32).min(32));
    limit.current = limit.maximum;
    setrlimit(Resource::Nofile, limit).unwrap();
    let root = process_snapshot(std::process::id()).unwrap();
    let mut command = Command::new("/bin/cat");
    command
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null());
    let mut branch = Branch(Some(command.spawn().unwrap()));
    let child = branch.0.as_ref().unwrap().id();
    let mut tree = ObservedProcessTree::new(root.clone());
    let mut scan =
        super::scan_pids(|| Ok([root.id, child].into_iter()), &root, [root.id], None).unwrap();
    let child_snapshot = scan
        .snapshots
        .iter()
        .find(|p| p.id == child)
        .unwrap()
        .clone();
    let mut ledger = super::TransferredInstances::default();
    ledger.record_from_scan([child], &scan);
    assert!(ledger.release_pins());
    let fill_fds = || {
        let mut fds = Vec::new();
        loop {
            match fs::File::open("/dev/null") {
                Ok(file) => fds.push(file),
                Err(error) => {
                    assert_eq!(error.raw_os_error(), Some(nix::libc::EMFILE));
                    return fds;
                }
            }
        }
    };
    let fds = fill_fds();
    scan.exclude_transfers(&root, &[], &mut ledger);
    assert!(scan.snapshots.iter().all(|p| p.id != child));
    assert_eq!(ledger.ids().collect::<Vec<_>>(), [child]);
    drop(fds);
    drop(scan);

    use std::os::unix::fs::PermissionsExt;
    let directory = test_home().join(".codexhost/independent-processes");
    fs::create_dir_all(&directory).unwrap();
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
    let registration = directory.join(format!("{child}-{}.json", child_snapshot.started_at_micros));
    let record = serde_json::json!({
        "pid": child,
        "started_at_micros": child_snapshot.started_at_micros,
        "executable": child_snapshot.executable,
    });
    fs::write(&registration, serde_json::to_vec(&record).unwrap()).unwrap();
    fs::set_permissions(&registration, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(
        tree.observe().unwrap().as_slice(),
        std::slice::from_ref(&root)
    );
    assert!(tree.test_is_transferred(child));
    let stat_path = PathBuf::from(format!("/proc/{child}/stat"));
    assert!(
        fs::read_dir("/proc/self/fd").unwrap().any(|entry| {
            fs::read_link(entry.unwrap().path()).is_ok_and(|target| target == stat_path)
        }),
        "observer must hold the transferred child's stat pin"
    );
    fs::remove_file(registration).unwrap();

    // Find the first FD budget that fits the same scan without releasing a pin.
    let mut fds = fill_fds();
    let scan_without_retry = || {
        super::tree_snapshots(
            &root,
            [root.id, child],
            Some((root.id, root.started_at_micros)),
            None,
        )
    };
    loop {
        match scan_without_retry() {
            Ok(scan) => {
                assert!(scan.snapshots.contains(&child_snapshot));
                break;
            }
            Err(error) if super::fd_exhaustion(&error) => drop(fds.pop().unwrap()),
            Err(error) => panic!("unexpected scan failure: {error}"),
        }
    }
    fds.push(fs::File::open("/dev/null").unwrap());
    assert!(
        matches!(scan_without_retry(), Err(crate::PlatformError::Io(e)) if e.raw_os_error() == Some(nix::libc::EMFILE))
    );
    // Only the transferred child's pin can fund this retry. Its record is gone.
    assert_eq!(tree.observe().unwrap(), [root]);
    assert!(tree.test_is_transferred(child));
    drop(fds);
    assert_eq!(process_snapshot(child).unwrap(), child_snapshot);
    branch.reap(false).unwrap();
}

#[test]
fn in_tree_subreaper_adopts_service_worker_without_granting_desktop_ownership() {
    use std::io::{BufRead, BufReader, Write};
    const TEST: &str = "in_tree_subreaper_adopts_service_worker_without_granting_desktop_ownership";
    const COMMITTED: &str = "CODEXHOST_TEST_SUBREAPER_COMMITTED";
    const OVERSIZED: &str = "CODEXHOST_TEST_SUBREAPER_OVERSIZED";
    match env::var(ROLE).as_deref() {
        Ok("adoption-supervisor") => {
            let registration = register_independent_service().unwrap();
            let mut command = Command::new("/bin/sh");
            command
                .args(["-c", "printf 'ready\\n'; IFS= read -r _ || :"])
                .stdin(Stdio::inherit())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .process_group(0);
            command.env_clear();
            if env::var_os(OVERSIZED).is_some() {
                for i in 0..4 {
                    command.env(format!("PADDING_{i}"), "a".repeat(80 * 1024));
                }
            }
            let mut child = command.spawn().unwrap();
            let mut ready = String::new();
            BufReader::new(child.stdout.take().unwrap())
                .read_line(&mut ready)
                .unwrap();
            assert_eq!(ready, "ready\n");
            if env::var_os(COMMITTED).is_some() {
                registration
                    .register_child_pid(child.id())
                    .unwrap()
                    .unwrap();
            }
            println!("worker {}", child.id());
            drop(child); // The helper keeps stdin open and reaps the adopted worker.
        }
        Ok("adoption-helper") => {
            set_child_subreaper(true).unwrap();
            let mut command = test_command(TEST, "adoption-supervisor");
            configure_detached_service_command(&mut command).unwrap();
            let mut branch = Branch(Some(
                command
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
            ));
            let supervisor = branch.0.as_mut().unwrap();
            let mut lines = BufReader::new(supervisor.stdout.take().unwrap()).lines();
            let pid = lines
                .find_map(|line| line.unwrap().strip_prefix("worker ").map(str::to_owned))
                .unwrap()
                .parse::<u32>()
                .unwrap();
            let keep_stdin = supervisor.stdin.take().unwrap();
            assert!(supervisor.wait().unwrap().success());
            let adopted = poll(|| {
                process_snapshot(pid)
                    .ok()
                    .filter(|p| p.parent_id == std::process::id())
            })
            .unwrap();
            println!("adopted {}", adopted.id);
            let mut line = String::new();
            io::stdin().read_line(&mut line).unwrap();
            drop(keep_stdin);
            branch.reap(false).unwrap();
        }
        Ok("adoption-observer") => {
            let root = process_snapshot(std::process::id()).unwrap();
            let mut helper = Branch(Some(
                test_command(TEST, "adoption-helper")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
            ));
            let child = helper.0.as_mut().unwrap();
            let helper_pid = child.id();
            let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
            let pid = lines
                .find_map(|line| line.unwrap().strip_prefix("adopted ").map(str::to_owned))
                .unwrap()
                .parse::<u32>()
                .unwrap();
            let worker = process_snapshot(pid).unwrap();
            if env::var_os(OVERSIZED).is_some() {
                assert!(fs::read(format!("/proc/{pid}/environ")).unwrap().len() > 256 * 1024);
            }
            assert_eq!(worker.parent_id, helper_pid);
            assert_ne!(worker.process_group_id, root.process_group_id);
            let mut tree = ObservedProcessTree::new(root);
            tree.set_desktop_instance_id("desktop-adoption".into());
            let mut desktop = Branch(Some(
                Command::new("/bin/cat")
                    .env(crate::CODEX_DESKTOP_MANAGED_ENV, "desktop-adoption")
                    .env_remove(crate::CODEX_SERVICE_OWNER_ENV)
                    .process_group(0)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .spawn()
                    .unwrap(),
            ));
            let desktop_child = desktop.0.as_mut().unwrap();
            let result = tree.observe().unwrap();
            let target = result.iter().find(|p| p.id == desktop_child.id()).unwrap();
            tree.signal_processes(
                std::slice::from_ref(target),
                nix::sys::signal::Signal::SIGTERM,
            )
            .unwrap();
            assert!(!desktop_child.wait().unwrap().success());
            desktop.0.take();
            assert!(process_snapshot(pid).is_ok());
            let committed = env::var_os(COMMITTED).is_some();
            let pending = tree.cleanup_skipped_pending_count();
            let transferred = tree.test_is_transferred(pid);
            child.stdin.as_mut().unwrap().write_all(b"done\n").unwrap();
            helper.reap(false).unwrap();
            assert!(result.iter().any(|p| p.id == helper_pid));
            assert!(result.iter().all(|p| p.id != pid));
            assert_eq!(pending, usize::from(!committed));
            assert_eq!(transferred, committed);
        }
        _ => {
            for (committed, oversized) in [(false, false), (true, false), (false, true)] {
                run_with_writable_home("codexhost-in-tree-adoption-XXXXXX", |home| {
                    let mut command = test_command(TEST, "adoption-observer");
                    command
                        .process_group(0)
                        .env("HOME", home)
                        .env_remove(COMMITTED)
                        .env_remove(OVERSIZED);
                    if oversized {
                        command.env(OVERSIZED, "1");
                    }
                    if committed {
                        command.env(COMMITTED, "1");
                    }
                    command.output().unwrap()
                });
            }
        }
    }
}

#[test]
fn desktop_marked_worker_adopted_outside_tree_remains_discoverable() {
    use std::io::{BufRead, BufReader, Write};
    const TEST: &str = "desktop_marked_worker_adopted_outside_tree_remains_discoverable";
    const DESKTOP: &str = "desktop-outside-adoption";
    match env::var(ROLE).as_deref() {
        Ok("outside-root") => {
            let mut helper = Command::new("/bin/sh")
                .args(["-c", "exec 3<&0; read instruction; setsid /bin/cat <&3 >/dev/null & printf 'worker %s\\n' \"$!\" "])
                .stdin(Stdio::piped()).spawn().unwrap();
            println!("helper {}", helper.id());
            let mut line = String::new();
            io::stdin().read_line(&mut line).unwrap();
            let mut keep_stdin = helper.stdin.take().unwrap();
            keep_stdin.write_all(b"spawn\n").unwrap();
            assert!(helper.wait().unwrap().success());
            // Keep the worker's input open until the outside observer is done.
            line.clear();
            io::stdin().read_line(&mut line).unwrap();
            drop(keep_stdin);
        }
        Ok("outside-observer") => {
            set_child_subreaper(true).unwrap();
            let mut branch = Branch(Some(
                test_command(TEST, "outside-root")
                    .process_group(0)
                    .env(crate::CODEX_DESKTOP_MANAGED_ENV, DESKTOP)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
            ));
            let child = branch.0.as_mut().unwrap();
            let mut lines = BufReader::new(child.stdout.take().unwrap())
                .lines()
                .map(Result::unwrap);
            let (mut read_pid, root) = (
                |prefix: &str| {
                    lines
                        .find_map(|line| line.strip_prefix(prefix).map(str::to_owned))
                        .unwrap()
                        .parse::<u32>()
                        .unwrap()
                },
                process_snapshot(child.id()).unwrap(),
            );
            let helper = read_pid("helper ");
            let mut tree = ObservedProcessTree::new(root);
            tree.set_desktop_instance_id(DESKTOP.into());
            assert!(tree.observe().unwrap().iter().any(|p| p.id == helper));
            child.stdin.as_mut().unwrap().write_all(b"spawn\n").unwrap();
            let worker = read_pid("worker ");
            let outside = std::process::id();
            let adopted = poll(|| {
                process_snapshot(worker)
                    .ok()
                    .filter(|p| p.parent_id == outside && p.process_group_id == p.id)
            })
            .unwrap();
            let escaped = tree.escaped().unwrap();
            assert!(process_snapshot(adopted.id).is_ok());
            branch.reap(false).unwrap();
            assert!(escaped.iter().any(|p| p.id == adopted.id));
        }
        _ => run_with_writable_home("codexhost-outside-adoption-XXXXXX", |home| {
            test_command(TEST, "outside-observer")
                .env("HOME", home)
                .output()
                .unwrap()
        }),
    }
}

#[test]
fn desktop_discovery_reads_only_residual_candidates_once_per_scan() {
    use std::io::{BufRead, BufReader};
    const TEST: &str = "desktop_discovery_reads_only_residual_candidates_once_per_scan";
    const MARKER: &str = "discovery-read-fixture";
    if env::var(ROLE).as_deref() != Ok("measure") {
        run_with_writable_home("codexhost-discovery-XXXXXX", |home| {
            let output = test_command(TEST, "measure")
                .env("HOME", home)
                .output()
                .unwrap();
            print!("{}", String::from_utf8_lossy(&output.stdout));
            output
        });
        return;
    }
    set_child_subreaper(true).unwrap();
    let mut desktop = Command::new("/bin/cat")
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let root = process_snapshot(desktop.id()).unwrap();
    let mut tree = ObservedProcessTree::new(root);
    tree.set_desktop_instance_id(MARKER.into());
    let mut nested = Command::new("/bin/sh")
        .args([
            "-c",
            r#"
        pids=
        for i in $(seq 40); do sleep 10 & pids="$pids $!"; printf '%s\n' "$!"; done
        read -r release
        kill $pids 2>/dev/null || true
        wait
    "#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(nested.stdout.take().unwrap()).lines();
    let unrelated: Vec<u32> = (&mut lines)
        .take(40)
        .map(|line| line.unwrap().parse().unwrap())
        .collect();
    let orphan = |marked: bool| {
        let mut c = Command::new("/bin/sh");
        c.args([
            "-c",
            "setsid /bin/sleep 10 >/dev/null 2>&1 & printf '%s\n' \"$!\"",
        ]);
        c.env_remove(crate::CODEX_DESKTOP_MANAGED_ENV);
        if marked {
            c.env(crate::CODEX_DESKTOP_MANAGED_ENV, MARKER);
        }
        let output = c.output().unwrap();
        assert!(output.status.success());
        let pid = String::from_utf8(output.stdout)
            .unwrap()
            .trim()
            .parse::<u32>()
            .unwrap();
        assert!(
            poll(|| process_snapshot(pid)
                .ok()
                .filter(|p| p.parent_id == std::process::id()
                    && p.process_group_id == pid
                    && p.executable.ends_with("sleep")))
            .is_some()
        );
        pid
    };
    let direct = [orphan(false), orphan(false), orphan(false)];
    let h = orphan(true);
    let mut adopted = direct.to_vec();
    adopted.push(h);
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        assert!(tree.observe().unwrap().iter().any(|p| p.id == h));
        let first = tree.last_environ_reads.clone();
        assert_eq!(first.iter().filter(|&&pid| pid == h).count(), 1);
        assert!(first.iter().all(|pid| !unrelated.contains(pid)));
        for pid in direct {
            assert_eq!(first.iter().filter(|&&id| id == pid).count(), 1);
        }
        let h2 = orphan(true);
        adopted.push(h2);
        assert!(tree.observe().unwrap().iter().any(|p| p.id == h2));
        let second = &tree.last_environ_reads;
        assert_eq!(second.iter().filter(|&&pid| pid == h2).count(), 1);
        assert!(
            second
                .iter()
                .all(|pid| !unrelated.contains(pid) && !direct.contains(pid) && *pid != h)
        );
        println!(
            "environ scan 1 ({}): {first:?}; scan 2 ({}): {second:?}",
            first.len(),
            second.len()
        );
    }));
    drop(nested.stdin.take());
    let _ = nested.wait();
    let _ = desktop.kill();
    let _ = desktop.wait();
    for pid in adopted {
        let pid = nix::unistd::Pid::from_raw(pid.try_into().unwrap());
        let _ = nix::sys::signal::kill(pid, nix::sys::signal::Signal::SIGKILL);
        let _ = waitpid(pid, None);
    }
    outcome.unwrap();
}

#[test]
fn negative_adoption_cache_drops_replaced_instances() {
    use super::{ProcInodes, ProcessImage, resolve_tree_candidates};
    use crate::unix_process_observation::ProcessIdentity;
    let root = process_snapshot(std::process::id()).unwrap();
    let pid = u32::MAX;
    let mut cache = std::collections::HashMap::from([(pid, (10, 20))]);
    for (start, inode, expect_cached) in [(10, 20, true), (10, 21, false), (11, 20, false)] {
        cache.insert(pid, (10, 20));
        let mut scan = resolve_tree_candidates(
            [Ok((
                ProcessIdentity {
                    id: pid,
                    parent_id: root.id,
                    process_group_id: root.process_group_id,
                    started_at_micros: start,
                },
                ProcInodes {
                    own: inode,
                    parent: None,
                    parent_confirmed: false,
                    session: None,
                },
                (),
            ))],
            &root,
            [pid],
            None,
            |_| Ok(None),
            |_, (), _| Ok(ProcessImage::Live("/fixture".into())),
        )
        .unwrap();
        scan.update_negative_adoption(&mut cache);
        assert_eq!(cache.contains_key(&pid), expect_cached);
    }
}
