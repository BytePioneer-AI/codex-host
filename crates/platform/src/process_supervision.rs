use std::io;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::io::Read;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::time::{Duration, Instant};

use super::PlatformError;
#[cfg(target_os = "linux")]
use super::linux_process_events::ProcessEvents;
#[cfg(target_os = "macos")]
use super::macos_process_events::ProcessEvents;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use super::process::{ObservedProcessTree, ProcessSnapshot, unix_process_snapshot};
#[cfg(target_os = "windows")]
use super::windows_process;

#[cfg(target_os = "windows")]
pub struct ChildProcessGuard {
    job: windows_process::ChildJob,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub struct ChildProcessGuard {
    state: std::sync::Mutex<GuardedProcessTree>,
    armed: bool,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
struct GuardedProcessTree {
    tree: ObservedProcessTree,
    events: Option<ProcessEvents>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl GuardedProcessTree {
    fn observe_for_cleanup(&mut self) -> Result<Vec<ProcessSnapshot>, PlatformError> {
        #[cfg(target_os = "linux")]
        if let Some(events) = &mut self.events {
            events.release_watches();
        }
        self.tree.observe()
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn poisoned_tree_lock() -> PlatformError {
    PlatformError::Invalid("supervised process identity lock was poisoned".into())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl ChildProcessGuard {
    fn with_state<T>(
        &self,
        operation: impl FnOnce(&mut GuardedProcessTree) -> Result<T, PlatformError>,
    ) -> Result<T, PlatformError> {
        let mut state = self.state.lock().map_err(|_| poisoned_tree_lock())?;
        operation(&mut state)
    }

    fn has_live_members(&self) -> Result<bool, PlatformError> {
        self.with_state(|state| Ok(!state.observe_for_cleanup()?.is_empty()))
    }

    #[cfg(target_os = "macos")]
    fn retain_descendants(&mut self) -> Result<(), PlatformError> {
        let now = Instant::now();
        let state = self.state.get_mut().map_err(|_| poisoned_tree_lock())?;
        let scan_due = {
            let events = match &mut state.events {
                Some(events) => Some(events),
                unset => match ProcessEvents::new() {
                    Ok(events) => Some(unset.insert(events)),
                    Err(_) => None,
                },
            };
            match events {
                Some(events) => match events.scan_due(now) {
                    Ok(due) => due,
                    Err(_) => {
                        state.events = None;
                        true
                    }
                },
                None => true,
            }
        };
        if scan_due {
            let owned = state.tree.observe()?;
            if let Some(events) = &mut state.events {
                events.record_scan(&owned, now);
            }
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn retain_descendants(&mut self) -> Result<(), PlatformError> {
        use super::linux_process_events::read_total_forks;
        use nix::libc::{EMFILE, ENFILE};

        let now = Instant::now();
        let state = self.state.get_mut().map_err(|_| poisoned_tree_lock())?;
        if state.events.is_none() {
            state.events = ProcessEvents::new().ok();
        }
        if let Some(events) = &state.events {
            match events.scan_due(now, read_total_forks) {
                Ok(false) => return Ok(()),
                Ok(true) => {}
                Err(_) => state.events = None,
            }
        }
        let forks_before = state.events.as_ref().and_then(|_| read_total_forks().ok());
        if forks_before.is_none() {
            state.events = None;
        }
        let owned = match state.tree.observe_descendants() {
            Err(PlatformError::Io(error))
                if matches!(error.raw_os_error(), Some(EMFILE | ENFILE))
                    && state
                        .events
                        .as_mut()
                        .is_some_and(ProcessEvents::release_watches) =>
            {
                state.tree.observe_descendants()?
            }
            result => result?,
        };
        if let (Some(events), Some(count)) = (&mut state.events, forks_before) {
            events.record_scan(&owned, count, now);
        }
        Ok(())
    }

    fn process_group_id(&self) -> Result<u32, PlatformError> {
        self.with_state(|state| Ok(state.tree.process_group_id()))
    }

    fn signal(&self, signal: nix::sys::signal::Signal) -> Result<(), PlatformError> {
        #[cfg(target_os = "macos")]
        use nix::errno::Errno;
        #[cfg(target_os = "macos")]
        use nix::sys::signal::killpg;
        #[cfg(target_os = "macos")]
        use nix::unistd::Pid;

        self.with_state(|state| {
            let root_group = state.tree.process_group_id();
            let owned = state.observe_for_cleanup()?;
            if owned.is_empty() {
                return Ok(());
            }
            #[cfg(target_os = "macos")]
            let process_group = i32::try_from(root_group).map_err(|_| {
                PlatformError::Invalid(format!("process group {root_group} exceeds i32::MAX"))
            })?;
            let group_members = owned
                .iter()
                .filter(|process| process.process_group_id == root_group)
                .cloned()
                .collect::<Vec<_>>();
            if !group_members.is_empty() {
                #[cfg(target_os = "linux")]
                state.tree.signal_processes(&group_members, signal)?;
                #[cfg(target_os = "macos")]
                if let Err(error) = killpg(Pid::from_raw(process_group), signal)
                    && error != Errno::ESRCH
                {
                    return Err(PlatformError::Io(io::Error::from_raw_os_error(
                        error as i32,
                    )));
                }
            }
            let escaped = owned
                .into_iter()
                .filter(|process| process.process_group_id != root_group)
                .collect::<Vec<_>>();
            state.tree.signal_processes(&escaped, signal)?;
            Ok(())
        })
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl Drop for ChildProcessGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.signal(nix::sys::signal::Signal::SIGKILL);
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub struct ChildProcessGuard;

pub struct SupervisedChild {
    child: Child,
    guard: Option<ChildProcessGuard>,
}

impl SupervisedChild {
    #[must_use]
    pub fn id(&self) -> u32 {
        self.child.id()
    }

    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    pub fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.child.stderr.take()
    }

    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait()
    }

    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// Bind a newly spawned service child before publishing readiness. Its direct
    /// child handle remains usable even if the registry cannot be scanned.
    pub fn bind_to_service(
        &mut self,
        registration: &crate::IndependentServiceRegistration,
    ) -> Result<(), PlatformError> {
        registration
            .register_child_pid(self.id())
            .map(drop)
            .map_err(|error| {
                let cleanup = self.child.try_wait().and_then(|status| {
                    if status.is_none() {
                        self.child.kill()?;
                        self.child.wait()?;
                    }
                    Ok(())
                });
                let detail = match cleanup {
                    Ok(()) => "direct child reaped, descendant cleanup unconfirmed".to_owned(),
                    Err(failure) => format!("direct child cleanup failed: {failure}"),
                };
                PlatformError::Invalid(format!(
                    "binding service child PID {}: {error}; {detail}",
                    self.id()
                ))
            })
    }

    pub fn terminate(&mut self) -> Result<(), PlatformError> {
        #[cfg(target_os = "windows")]
        if let Some(guard) = &self.guard {
            return guard.job.terminate(1).map_err(PlatformError::Io);
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if let Some(guard) = &self.guard {
            return guard.signal(nix::sys::signal::Signal::SIGTERM);
        }
        self.child.kill().map_err(PlatformError::Io)
    }

    pub fn force_terminate(&mut self) -> Result<(), PlatformError> {
        #[cfg(target_os = "windows")]
        if let Some(guard) = &self.guard {
            return guard.job.terminate(1).map_err(PlatformError::Io);
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if let Some(guard) = &self.guard {
            return guard.signal(nix::sys::signal::Signal::SIGKILL);
        }
        self.child.kill().map_err(PlatformError::Io)
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn forward_signal(&self, signal: i32) -> Result<(), PlatformError> {
        let signal = nix::sys::signal::Signal::try_from(signal)
            .map_err(|_| PlatformError::Invalid(format!("unsupported Unix signal {signal}")))?;
        self.guard
            .as_ref()
            .ok_or_else(|| PlatformError::Invalid("supervised child has no process group".into()))?
            .signal(signal)
    }

    /// A root process exit is insufficient while retained supervised members are alive.
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    pub fn wait_for_tree_exit(
        &mut self,
        timeout: std::time::Duration,
    ) -> Result<ExitStatus, PlatformError> {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let status = self.child.try_wait()?;
            if !self.has_live_processes()?
                && let Some(status) = status
            {
                return Ok(status);
            }
            if std::time::Instant::now() >= deadline {
                return Err(PlatformError::Invalid(
                    "supervised process tree exit is unconfirmed".into(),
                ));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    pub fn disarm_cleanup(&mut self) {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if let Some(guard) = &mut self.guard {
            guard.armed = false;
        }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn has_live_processes(&self) -> Result<bool, PlatformError> {
        self.guard
            .as_ref()
            .map_or(Ok(false), ChildProcessGuard::has_live_members)
    }

    #[cfg(target_os = "windows")]
    pub fn has_live_processes(&self) -> Result<bool, PlatformError> {
        self.guard
            .as_ref()
            .ok_or_else(|| {
                PlatformError::Invalid("process tree ownership was not established".into())
            })?
            .job
            .has_live_processes()
            .map_err(PlatformError::Io)
    }

    /// Keeps the ownership ledger current between lifecycle ticks, so a descendant
    /// stays attributable after its parent exits. macOS uses kqueue events;
    /// Linux uses the system fork counter and pidfds for known exits. Both
    /// have a periodic fallback; signals and tree-exit waits always rescan.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn retain_descendants(&mut self) -> Result<(), PlatformError> {
        self.guard
            .as_mut()
            .map_or(Ok(()), ChildProcessGuard::retain_descendants)
    }

    #[cfg(target_os = "windows")]
    pub fn retain_descendants(&mut self) -> Result<(), PlatformError> {
        self.has_live_processes().map(drop)
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[must_use]
    pub fn process_group_id(&self) -> u32 {
        self.guard
            .as_ref()
            .and_then(|guard| guard.process_group_id().ok())
            .unwrap_or_else(|| self.id())
    }
}

#[cfg(target_os = "windows")]
pub fn spawn_supervised(command: &mut Command) -> Result<SupervisedChild, PlatformError> {
    let mut child = command.spawn()?;
    let guard = match windows_process::guard_child(&child) {
        Ok(job) => Some(ChildProcessGuard { job }),
        Err(_) if child.try_wait()?.is_some() => None,
        Err(error) => {
            return Err(PlatformError::Io(io::Error::new(
                error.kind(),
                format!(
                    "assign supervised child PID {} to its cleanup Job: {error}",
                    child.id()
                ),
            )));
        }
    };
    Ok(SupervisedChild { child, guard })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn spawned_root_snapshot(
    child: &mut Child,
    expected_executable: Option<&Path>,
) -> Result<Option<ProcessSnapshot>, PlatformError> {
    const EXEC_IDENTITY_TIMEOUT: Duration = Duration::from_secs(1);
    let started = Instant::now();
    let mut process_instance = None;
    loop {
        match unix_process_snapshot(child.id()) {
            Ok(snapshot) => {
                if let Some((process_id, started_at_micros)) = process_instance {
                    if snapshot.id != process_id || snapshot.started_at_micros != started_at_micros
                    {
                        return Err(PlatformError::Invalid(format!(
                            "spawned PID {} was reused before supervision",
                            child.id()
                        )));
                    }
                } else {
                    process_instance = Some((snapshot.id, snapshot.started_at_micros));
                }
                let Some(expected_executable) = expected_executable else {
                    return Ok(Some(snapshot));
                };
                if snapshot.executable == expected_executable {
                    return Ok(Some(snapshot));
                }
                if started.elapsed() >= EXEC_IDENTITY_TIMEOUT {
                    return Err(PlatformError::Invalid(format!(
                        "spawned PID {} did not exec expected executable {} (observed {})",
                        child.id(),
                        expected_executable.display(),
                        snapshot.executable.display()
                    )));
                }
            }
            Err(error) => {
                if child.try_wait()?.is_some() {
                    return Ok(None);
                }
                if started.elapsed() >= EXEC_IDENTITY_TIMEOUT {
                    return Err(error);
                }
            }
        }
        if child.try_wait()?.is_some() {
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn expected_executable(command: &Command) -> Option<PathBuf> {
    let executable = std::fs::canonicalize(command.get_program()).ok()?;
    let mut file = std::fs::File::open(&executable).ok()?;
    let mut prefix = [0_u8; 2];

    // A Unix shebang script is launched through its interpreter. The process
    // identity therefore becomes the interpreter (for example `node`), not
    // the script path passed to Command::new (for example `codex.js`).
    if file.read_exact(&mut prefix).is_ok() && prefix == *b"#!" {
        None
    } else {
        Some(executable)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn spawn_supervised(command: &mut Command) -> Result<SupervisedChild, PlatformError> {
    use std::os::unix::process::CommandExt;

    let expected_executable = expected_executable(command);
    command.process_group(0);
    let mut child = command.spawn()?;
    let root = match spawned_root_snapshot(&mut child, expected_executable.as_deref()) {
        Ok(Some(root)) => root,
        Ok(None) => return Ok(SupervisedChild { child, guard: None }),
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    if root.process_group_id != root.id {
        let _ = child.kill();
        let _ = child.wait();
        return Err(PlatformError::Invalid(format!(
            "spawned PID {} did not become process-group leader",
            root.id
        )));
    }
    Ok(SupervisedChild {
        child,
        guard: Some(ChildProcessGuard {
            state: std::sync::Mutex::new(GuardedProcessTree {
                tree: ObservedProcessTree::new_following_root_exec(root),
                events: None,
            }),
            armed: true,
        }),
    })
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::{spawn_supervised, unix_process_snapshot};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    #[cfg(target_os = "linux")]
    #[test]
    fn unknown_registry_schema_does_not_hide_host_children() {
        use nix::errno::Errno;
        use nix::sys::signal::{Signal, kill};
        use nix::sys::wait::{WaitPidFlag, WaitStatus, waitpid};
        use nix::unistd::Pid;
        use std::io::{BufRead, BufReader};
        use std::process::Stdio;
        const TEST: &str =
            "process_supervision::tests::unknown_registry_schema_does_not_hide_host_children";
        const ROLE: &str = "CODEXHOST_TEST_UNKNOWN_SCHEMA_HOST";
        if std::env::var_os(ROLE).is_none() {
            crate::linux_process_observation::tests::run_with_writable_home(
                "codexhost-host-schema-XXXXXX",
                |home| {
                    Command::new(std::env::current_exe().unwrap())
                        .args(["--exact", TEST, "--nocapture"])
                        .env("HOME", home)
                        .env(ROLE, "1")
                        .output()
                        .unwrap()
                },
            );
            return;
        }
        nix::sys::prctl::set_child_subreaper(true).unwrap();
        let registry = std::path::PathBuf::from(std::env::var_os("HOME").unwrap())
            .join(".codexhost/service-registry");
        fs::create_dir_all(&registry).unwrap();
        let future = registry.join("future.json");
        fs::write(&future, br#"{"schema_version":99}"#).unwrap();
        fs::set_permissions(&future, fs::Permissions::from_mode(0o600)).unwrap();
        let mut command = Command::new("/bin/sh");
        command
            .args([
                "-c",
                r#"setsid /bin/sh -c 'printf "%s\n" "$$"; exec /bin/sleep 30' & wait"#,
            ])
            .stdout(Stdio::piped());
        let mut host = spawn_supervised(&mut command).unwrap();
        let mut line = String::new();
        BufReader::new(host.take_stdout().unwrap())
            .read_line(&mut line)
            .unwrap();
        let pid: u32 = line.trim().parse().unwrap();
        let child_pid = Pid::from_raw(pid.try_into().unwrap());
        let wait_for_worker = || -> Result<WaitStatus, crate::PlatformError> {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match waitpid(child_pid, Some(WaitPidFlag::WNOHANG)) {
                    Ok(WaitStatus::StillAlive) | Err(Errno::EINTR) => {}
                    Ok(status) => return Ok(status),
                    Err(error) => return Err(std::io::Error::from(error).into()),
                }
                if Instant::now() >= deadline {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "waiting for adopted worker",
                    )
                    .into());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let worker = unix_process_snapshot(pid).unwrap();
            assert_eq!(worker.parent_id, host.id());
            assert_eq!(worker.process_group_id, pid);
            host.force_terminate().unwrap();
            host.wait_for_tree_exit(Duration::from_secs(5)).unwrap();
            assert_eq!(
                wait_for_worker().unwrap(),
                WaitStatus::Signaled(child_pid, Signal::SIGKILL, false)
            );
        }));
        if outcome.is_err() {
            let _ = host.child.kill();
            let _ = host.wait();
            // After adoption a waitable, live worker still belongs to this fixture.
            loop {
                match waitpid(child_pid, Some(WaitPidFlag::WNOHANG)) {
                    Err(Errno::EINTR) => continue,
                    Ok(WaitStatus::StillAlive) => {
                        kill(child_pid, Signal::SIGKILL).unwrap();
                        wait_for_worker().unwrap();
                    }
                    _ => {}
                }
                break;
            }
        }
        if let Err(failure) = outcome {
            std::panic::resume_unwind(failure);
        }
        assert!(future.exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_fd_pressure_releases_watches_and_cleans_up() {
        use nix::libc::{EMFILE, SIGKILL, SIGTERM};
        use rustix::process::{Resource, getrlimit, setrlimit};
        use std::io::{BufRead, BufReader};
        use std::os::unix::process::ExitStatusExt;
        use std::process::Stdio;

        const TEST: &str =
            "process_supervision::tests::linux_fd_pressure_releases_watches_and_cleans_up";
        const MODE: &str = "CODEXHOST_TEST_SUPERVISION_FD_PRESSURE";
        let Ok(operation) = std::env::var(MODE) else {
            // RLIMIT_NOFILE is process-wide. Keep the other tests outside the limit.
            let mut failures = String::new();
            for operation in ["3", "4", "forward", "force", "drop", "retain"] {
                let output = Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", TEST, "--nocapture"])
                    .env(MODE, operation)
                    .output()
                    .unwrap();
                if !output.status.success() {
                    failures.push_str(&String::from_utf8_lossy(&output.stdout));
                    failures.push_str(&String::from_utf8_lossy(&output.stderr));
                }
            }
            assert!(failures.is_empty(), "{failures}");
            return;
        };
        let mut limit = getrlimit(Resource::Nofile);
        limit.current = Some(32);
        setrlimit(Resource::Nofile, limit).unwrap();

        let fill_fds = || {
            let mut files = Vec::new();
            loop {
                match fs::File::open("/dev/null") {
                    Ok(file) => files.push(file),
                    Err(error) => {
                        assert_eq!(error.raw_os_error(), Some(EMFILE));
                        return files;
                    }
                }
            }
        };

        let script = if operation == "forward" {
            r#"/bin/sleep 15 & echo "$!"; wait"#
        } else {
            r#"/bin/sleep 15 & a=$!; /bin/sleep 15 & b=$!; echo "$a $b"; wait"#
        };
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]).stdout(Stdio::piped());
        let mut child = spawn_supervised(&mut command).unwrap();
        let mut line = String::new();
        BufReader::new(child.take_stdout().unwrap())
            .read_line(&mut line)
            .unwrap();
        let owned: Vec<_> = std::iter::once(child.id())
            .chain(line.split_whitespace().map(|pid| pid.parse().unwrap()))
            .map(|pid| unix_process_snapshot(pid).unwrap())
            .collect();
        assert_eq!(owned.len(), if operation == "forward" { 2 } else { 3 });

        let allocating = operation.parse::<usize>().ok();
        if allocating.is_none() {
            child.retain_descendants().unwrap();
        }
        if operation == "retain" {
            // Force a full scan with only two free slots and active watches.
            assert!(Command::new("/bin/true").status().unwrap().success());
        }
        let slots = allocating.unwrap_or(if operation == "retain" { 2 } else { 0 });
        let mut fillers = fill_fds();
        fillers.truncate(fillers.len() - slots);
        let result = match operation.as_str() {
            "forward" => child.forward_signal(SIGTERM),
            "force" => child.force_terminate(),
            "drop" => {
                drop(child.guard.take());
                Ok(())
            }
            _ => child.retain_descendants(),
        };
        let available = fill_fds().len();
        drop(fillers);
        if slots > 0 {
            child.force_terminate().unwrap();
        }
        let expected = if operation == "forward" {
            SIGTERM
        } else {
            SIGKILL
        };
        let deadline = Instant::now() + Duration::from_secs(3);
        let stopped = result.is_ok()
            && loop {
                if child.try_wait().unwrap().and_then(|status| status.signal()) == Some(expected)
                    && owned[1..]
                        .iter()
                        .all(|leaf| unix_process_snapshot(leaf.id).is_err())
                {
                    break true;
                }
                if Instant::now() >= deadline {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(10));
            };
        if !stopped {
            for process in &owned {
                let _ = crate::terminate_process_instance(process, true);
            }
            let _ = child.wait();
        }
        result.unwrap_or_else(|error| panic!("{operation}: {error}"));
        assert!(stopped, "{operation} did not stop the supervised tree");
        assert_eq!(available, allocating.unwrap_or(slots + 3), "{operation}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_retain_descendants_cleans_escaped_descendant_of_short_lived_parent() {
        use std::io::{BufRead, BufReader, Write};
        use std::process::Stdio;

        let mut command = Command::new("/bin/sh");
        // The leaf reports its PID after setsid. Its parent waits for the test's first scan.
        command
            .args([
                "-c",
                r#"(/bin/sleep 30 </dev/null >/dev/null & echo "$!")
                   (setsid /bin/sh -c 'echo "$$"; exec /bin/sleep 30' & read -r release); exec /bin/sleep 30"#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut child = spawn_supervised(&mut command).unwrap();
        let mut output = BufReader::new(child.take_stdout().unwrap());
        let mut read_pid = || {
            let mut line = String::new();
            output.read_line(&mut line).unwrap();
            line.trim().parse::<u32>().unwrap()
        };
        let orphan = read_pid();
        let leaf = read_pid();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // The first subshell has exited before the second reports its leaf.
            let orphan_snapshot = unix_process_snapshot(orphan).unwrap();
            assert_eq!(orphan_snapshot.process_group_id, child.process_group_id());
            assert_ne!(orphan_snapshot.parent_id, child.id());
            let before = unix_process_snapshot(leaf).unwrap();
            assert_eq!(
                unix_process_snapshot(before.parent_id).unwrap().parent_id,
                child.id()
            );
            assert_ne!(before.process_group_id, child.process_group_id());
            child.retain_descendants().unwrap();
            assert!(matches!(
                child.force_terminate(),
                Err(crate::PlatformError::Invalid(message)) if message.contains(&format!("unattributed PID {orphan}"))
            ));
            assert!(child.try_wait().unwrap().is_none());
            assert!(unix_process_snapshot(orphan).is_ok());
            crate::terminate_process_instance(&orphan_snapshot, true).unwrap();
            child.take_stdin().unwrap().write_all(b"release\n").unwrap();

            let deadline = Instant::now() + Duration::from_secs(5);
            while unix_process_snapshot(leaf).unwrap().parent_id == before.parent_id
                || unix_process_snapshot(orphan).is_ok()
            {
                assert!(Instant::now() < deadline, "processes did not exit");
                std::thread::sleep(Duration::from_millis(10));
            }
            child.force_terminate().unwrap();
            child.wait_for_tree_exit(Duration::from_secs(5)).unwrap();
            assert!(unix_process_snapshot(leaf).is_err());
        }));
        if result.is_err() {
            for pid in [leaf, orphan] {
                if let Ok(snapshot) = unix_process_snapshot(pid) {
                    let _ = crate::terminate_process_instance(&snapshot, true);
                }
            }
            let _ = child.force_terminate();
            let _ = child.child.kill();
            let _ = child.wait();
        }
        result.unwrap();
    }

    #[test]
    fn tracks_a_shebang_root_across_an_exec_transition() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is before the Unix epoch")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "codexhost-process-supervision-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir(&directory).expect("create temporary directory");
        let script = directory.join("codex.js");
        let exec_ready = directory.join("exec-ready");
        fs::write(
            &script,
            "#!/bin/sh\nwhile [ ! -e \"$CODEXHOST_EXEC_READY\" ]; do /bin/sleep 0.01; done\nexec /bin/sleep 30\n",
        )
        .expect("write shebang script");
        let mut permissions = fs::metadata(&script)
            .expect("stat shebang script")
            .permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&script, permissions).expect("make shebang script executable");

        let mut command = Command::new(&script);
        command.env("CODEXHOST_EXEC_READY", &exec_ready);
        let mut child =
            spawn_supervised(&mut command).expect("supervise an interpreter-backed executable");
        fs::write(&exec_ready, b"ready").expect("release the shebang exec transition");
        let expected_executable = fs::canonicalize("/bin/sleep").expect("resolve /bin/sleep");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let snapshot = unix_process_snapshot(child.id()).expect("observe shebang root process");
            if snapshot.executable == expected_executable {
                break;
            }
            if Instant::now() >= deadline {
                let _ = child.force_terminate();
                let _ = child.wait();
                let _ = fs::remove_dir_all(&directory);
                panic!(
                    "shebang root did not exec {} (observed {})",
                    expected_executable.display(),
                    snapshot.executable.display()
                );
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        child
            .force_terminate()
            .expect("terminate supervised script");
        child.wait().expect("wait for supervised script");
        fs::remove_dir_all(directory).expect("remove temporary directory");
    }
}

#[cfg(all(test, target_os = "windows"))]
mod windows_tests {
    use super::spawn_supervised;
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};
    use std::time::Duration;

    #[test]
    fn tracks_descendants_after_root_exit() {
        const MODE: &str = "CODEXHOST_TEST_JOB_ACCOUNTING";
        const TEST: &str = "process_supervision::windows_tests::tracks_descendants_after_root_exit";
        let executable = std::env::current_exe().expect("test executable");
        if std::env::var(MODE).as_deref() == Ok("leaf") {
            std::thread::sleep(Duration::from_secs(20));
            return;
        }
        if std::env::var(MODE).as_deref() == Ok("root") {
            // Wait until the root is assigned to its cleanup Job.
            std::io::stdin()
                .read_exact(&mut [0_u8; 1])
                .expect("release root");
            let child = Command::new(executable)
                .args(["--exact", TEST])
                .env(MODE, "leaf")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn test descendant");
            // Windows has no Unix zombie reaping requirement; deliberately leave
            // the descendant alive when this root's test process exits.
            drop(child);
            return;
        }
        let mut command = Command::new(&executable);
        command
            .args(["--exact", TEST])
            .env(MODE, "root")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = spawn_supervised(&mut command).expect("supervise test root");
        child
            .take_stdin()
            .expect("root stdin")
            .write_all(b"x")
            .expect("release root");
        assert!(child.wait().expect("root exit").success());
        assert!(child.has_live_processes().expect("query retained Job"));
        assert!(child.wait_for_tree_exit(Duration::from_millis(10)).is_err());
        child
            .force_terminate()
            .expect("terminate remaining Job members");
        child
            .wait_for_tree_exit(Duration::from_secs(5))
            .expect("confirmed tree exit");
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn spawn_supervised(_command: &mut Command) -> Result<SupervisedChild, PlatformError> {
    Err(PlatformError::Unsupported(
        "supervised child processes currently support Windows, macOS, and Linux only",
    ))
}
