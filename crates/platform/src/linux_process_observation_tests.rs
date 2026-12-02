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
fn child_witnesses_an_unenumerated_registered_leader() {
    run_case(
        "child_witnesses_an_unenumerated_registered_leader",
        Case::OmitLeader,
    );
}

#[derive(Clone, Copy, PartialEq)]
enum Case {
    Ordinary,
    Registered,
    LeaderFirst,
    OmitLeader,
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
    let _registration = (case != Case::Ordinary).then(|| register_independent_service().unwrap());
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

fn observe_branch(test: &str, case: Case, home: &Path) {
    set_child_subreaper(true).unwrap();
    let root = process_snapshot(std::process::id()).unwrap();
    assert_eq!(root.process_group_id, root.id);
    let mut tree = ObservedProcessTree::new(root.clone());
    let mut command = test_command(test, "leader");
    if case == Case::Ordinary {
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
    assert_eq!(leader.process_group_id, leader.id);

    let leader_first = case == Case::LeaderFirst;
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
                if leader_first { leader.id } else { snapshot.id }
            );
            leaf = Some(snapshot);
            leaf_id.set(Some(pid));
            if leader_first { leader.id } else { pid }
        }))
        .chain(
            once_with(|| {
                // Reparent the leaf between the two samples.
                fs::write(home.join("exit"), []).unwrap();
                poll(|| {
                    let status = fs::read_to_string(format!("/proc/{}/status", leader.id)).unwrap();
                    status
                        .lines()
                        .any(|line| line.starts_with("State:\tZ"))
                        .then_some(())
                })
                .expect("leader did not become a zombie");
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
        tree.root = root.clone();
        let registry = home.join(".codexhost/independent-processes");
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
