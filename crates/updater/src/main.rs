#![forbid(unsafe_code)]

mod diagnostics;
mod handoff;
mod install;
mod npm;
mod prepare_install;
mod remote;
mod request;
mod restart;
mod services;
mod ssh;
mod status;
#[cfg(any(target_os = "windows", test))]
mod windows_install;

use std::env;
use std::error::Error;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::thread;
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
use codexhost_platform::{
    PlatformError, process_recorded_executable_path, process_snapshot_with_recorded_executable,
};
use codexhost_platform::{process_executable_path, process_exists, same_observed_executable_with};

use install::install;
use request::UpdateRequest;
#[cfg(windows)]
use status::Rollback;
use status::{RecoveryOutcomes, ServiceRecovery, write_status};

const WAIT_TIMEOUT: Duration = Duration::from_secs(180);
const OWNERSHIP_TIMEOUT: Duration = Duration::from_secs(10);
const UPDATER_LOG_FILE: &str = "updater.log";
fn same_executable(left: &Path, right: &Path) -> bool {
    let normalize = |path: &Path| {
        let value = path.to_string_lossy().replace('/', "\\");
        if cfg!(target_os = "windows") {
            value.to_lowercase()
        } else {
            value
        }
    };
    normalize(left) == normalize(right)
}

fn matches_wait_executable(
    expected: &Path,
    observed: &Path,
    allow_linux_deleted_suffix: bool,
) -> std::io::Result<bool> {
    same_observed_executable_with(expected, observed, allow_linux_deleted_suffix)
}

struct ObservedWaitExecutable {
    path: PathBuf,
    recorded_unlinked: bool,
}

fn resolve_wait_executable(wait_pid: u32) -> Result<ObservedWaitExecutable, Box<dyn Error>> {
    match process_executable_path(wait_pid) {
        Ok(path) => Ok(ObservedWaitExecutable {
            path,
            recorded_unlinked: false,
        }),
        #[cfg(target_os = "macos")]
        Err(error @ PlatformError::NotFound(_)) => {
            // On macOS, an in-place package replacement unlinks the running Launcher's
            // inode so proc_pidpath fails with ENOENT while the process is still alive.
            // process_snapshot_with_recorded_executable reads KERN_PROCARGS2 only when
            // proc_pidpath reports ENOENT and the start time stays stable, but that path
            // lives on the target's writable user stack; callers MUST independently
            // prove lock ownership via active-update-v1.lock before accepting it.
            let recorded =
                process_snapshot_with_recorded_executable(wait_pid).map_err(|_| error)?;
            Ok(ObservedWaitExecutable {
                path: recorded.executable,
                recorded_unlinked: true,
            })
        }
        Err(error) => Err(error.into()),
    }
}

fn wait_for_launcher_exit(request: &UpdateRequest) -> Result<(), Box<dyn Error>> {
    wait_for_launcher_exit_with_ownership_timeout(request, OWNERSHIP_TIMEOUT)
}

fn wait_for_launcher_exit_with_ownership_timeout(
    request: &UpdateRequest,
    ownership_timeout: Duration,
) -> Result<(), Box<dyn Error>> {
    if !process_exists(request.wait_pid) {
        return Err("Launcher exited before the background Updater started".into());
    }
    let observed = resolve_wait_executable(request.wait_pid)?;
    let mut requires_ownership = observed.recorded_unlinked;
    if !matches_wait_executable(
        &request.wait_executable,
        &observed.path,
        cfg!(target_os = "linux"),
    )? {
        #[cfg(target_os = "macos")]
        let displaced_matches = !observed.recorded_unlinked
            && process_recorded_executable_path(request.wait_pid)
                .ok()
                .is_some_and(|recorded| {
                    matches_wait_executable(&request.wait_executable, &recorded, false)
                        .unwrap_or(false)
                });
        #[cfg(not(target_os = "macos"))]
        let displaced_matches = false;
        if !displaced_matches {
            return Err(format!(
                "refusing update because PID {} is not the expected Launcher",
                request.wait_pid
            )
            .into());
        }
        // On macOS, replacing a running .app bundle by moving it aside (e.g. Finder
        // Replace to Trash) leaves proc_pidpath pointing at the displaced path
        // instead of ENOENT. KERN_PROCARGS2 is user-writable, so require the private
        // active-update-v1.lock ownership transfer before accepting it.
        requires_ownership = true;
    }
    let ownership_confirmed = if requires_ownership {
        // KERN_PROCARGS2 is user-writable, so require the private active-update-v1.lock
        // to be transferred to this Updater PID for this exact status_path before
        // acknowledging handoff.
        handoff::wait_for_ownership(&request.status_path, ownership_timeout)?;
        if !process_exists(request.wait_pid) {
            return Err("Launcher exited before the background Updater started".into());
        }
        true
    } else {
        false
    };
    // This is the handoff acknowledgement: the owner must remain alive until
    // its identity has been checked, not merely until this process was spawned.
    write_status(
        request,
        "waiting-for-exit",
        None,
        None,
        &RecoveryOutcomes::default(),
    )?;
    if request.service_managed {
        if ownership_confirmed {
            return Ok(());
        }
        return handoff::wait_for_ownership(&request.status_path, ownership_timeout);
    }
    let started = Instant::now();
    while process_exists(request.wait_pid) {
        if started.elapsed() >= WAIT_TIMEOUT {
            return Err("Launcher did not exit before the update timeout".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

fn apply(request_path: &Path) -> Result<(), Box<dyn Error>> {
    apply_with_stop_timeout(request_path, services::STOP_TIMEOUT)
}

fn apply_with_stop_timeout(
    request_path: &Path,
    stop_timeout: Duration,
) -> Result<(), Box<dyn Error>> {
    let mut request = UpdateRequest::parse(request_path)?;
    eprintln!(
        "codexhost updater: starting update to {} ({}, service_managed={}, restart_target={:?}, restart_desktop_shell={})",
        request.version,
        request.installation.name(),
        request.service_managed,
        request.restart_target,
        request.restart_desktop_shell,
    );
    let _independent = request
        .service_managed
        .then(codexhost_platform::register_independent_service)
        .transpose()?;
    let mut service_stop_output = None;
    let mut stopping_started = false;
    let mut services_restored = false;
    let mut old_shell = None;
    #[cfg(windows)]
    let mut windows = None;
    #[cfg(windows)]
    let mut installer_started = false;
    #[cfg(windows)]
    let mut installation_verified = false;
    let mut recovery_version = None;
    let result = (|| -> Result<(), Box<dyn Error>> {
        // A refusal before acknowledgement leaves the owner running.
        let npm_layout = install::preflight(&request)?;
        eprintln!("codexhost updater: preflight passed");
        #[cfg(windows)]
        if let request::Installation::WindowsInstaller(installation) = &request.installation {
            let transaction = windows_install::WindowsUpdate::inspect(&request, installation)?;
            recovery_version = Some(transaction.previous_version.clone());
            windows = Some(transaction);
        }
        if matches!(request.installation, request::Installation::Npm(_)) {
            recovery_version =
                install::installed_version(&request.installation.resources_root(), "npm").ok();
        }
        old_shell = restart::current_desktop_shell(&request)?;
        // A released Windows Launcher may not set this flag yet.
        if cfg!(windows) && request.service_managed && old_shell.is_some() {
            request.restart_desktop_shell = true;
        }
        wait_for_launcher_exit(&request)?;
        eprintln!("codexhost updater: handoff acknowledged; stopping services");
        stopping_started = true;
        service_stop_output = services::stop_with_timeout(&request, stop_timeout)?;
        eprintln!("codexhost updater: services stopped; starting installation");
        write_status(
            &request,
            "installing",
            None,
            service_stop_output.as_deref(),
            &RecoveryOutcomes::default(),
        )?;
        #[cfg(windows)]
        if let Some(transaction) = &windows {
            transaction.backup()?;
            installer_started = true;
        }
        install(&mut request, npm_layout.as_ref())?;
        recovery_version = Some(request.version.clone());
        #[cfg(windows)]
        {
            installation_verified = true;
        }
        eprintln!("codexhost updater: installation completed; restarting services");
        write_status(
            &request,
            "restarting",
            None,
            service_stop_output.as_deref(),
            &RecoveryOutcomes::default(),
        )?;
        restart::restore(&request, Some(&request.version))?;
        services_restored = true;
        if request.restart_desktop_shell {
            eprintln!("codexhost updater: relaunching desktop shell");
            restart::relaunch_desktop_shell(&request, Some(&request.version), old_shell, false)?;
        }
        write_status(
            &request,
            "succeeded",
            None,
            service_stop_output.as_deref(),
            &RecoveryOutcomes::default(),
        )?;
        eprintln!("codexhost updater: update succeeded");
        #[cfg(windows)]
        if let Some(transaction) = &windows {
            transaction.discard_backup();
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut recovery_outcomes = RecoveryOutcomes {
            rollback: error
                .downcast_ref::<install::InstallationRollbackError>()
                .map(|failure| failure.outcome),
            service_recovery: None,
        };
        let mut message = error.to_string();
        eprintln!("codexhost updater: update failed: {message}");
        let recover = stopping_started && !services_restored;
        #[cfg(windows)]
        let recover = match &windows {
            Some(transaction) if installation_verified => {
                message.push_str(&format!(
                    "; previous installation retained at {}",
                    transaction.backup_path().display()
                ));
                false
            }
            Some(transaction) if installer_started => match transaction.rollback() {
                Ok(()) => {
                    recovery_outcomes.rollback = Some(Rollback::Restored);
                    message.push_str(&format!(
                        "; rolled back to {}",
                        transaction.previous_version
                    ));
                    recover
                }
                Err(rollback) => {
                    recovery_outcomes.rollback = Some(Rollback::Failed);
                    message.push_str(&format!(
                        "; rollback failed: {rollback}; backup path: {}",
                        transaction.backup_path().display(),
                    ));
                    false
                }
            },
            _ => recover,
        };
        if recover {
            eprintln!("codexhost updater: attempting service recovery");
            match restart::restore(&request, recovery_version.as_deref()) {
                Ok(()) => {
                    recovery_outcomes.service_recovery = Some(ServiceRecovery::Succeeded);
                    eprintln!("codexhost updater: service recovery succeeded");
                    message.push_str("; service recovery succeeded");
                    if request.restart_desktop_shell {
                        let _ = write_status(
                            &request,
                            "restarting",
                            None,
                            service_stop_output.as_deref(),
                            &RecoveryOutcomes::default(),
                        );
                        if let Err(error) = restart::relaunch_desktop_shell(
                            &request,
                            recovery_version.as_deref(),
                            old_shell,
                            true,
                        ) {
                            eprintln!("codexhost updater: desktop shell recovery failed: {error}");
                            message.push_str(&format!("; desktop shell recovery failed: {error}"));
                        } else {
                            eprintln!("codexhost updater: desktop shell recovery succeeded");
                        }
                    }
                }
                Err(recovery) => {
                    recovery_outcomes.service_recovery = Some(ServiceRecovery::Failed);
                    eprintln!("codexhost updater: service recovery failed: {recovery}");
                    message.push_str(&format!("; service recovery failed: {recovery}"));
                }
            }
        }
        let updater_log = request.status_path.with_file_name(UPDATER_LOG_FILE);
        message.push_str(&format!("; updater log: {}", updater_log.display()));
        if let Err(status_error) = write_status(
            &request,
            "failed",
            Some(&message),
            service_stop_output.as_deref(),
            &recovery_outcomes,
        ) {
            eprintln!("codexhost updater: failed to write failed status: {status_error}");
        }
        return Err(message.into());
    }
    Ok(())
}

fn usage() {
    eprintln!(
        "usage: codexhost-updater apply --request <absolute-json-file>\n       codexhost-updater prepare-install --install-root <absolute-directory>"
    );
}

fn run(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    if arguments.len() == 3 && arguments[0] == "prepare-install" && arguments[1] == "--install-root"
    {
        return prepare_install::prepare(Path::new(&arguments[2]));
    }
    if arguments == ["ssh"] {
        return ssh::apply();
    }
    if arguments.len() == 3 && arguments[0] == "remote" && arguments[1] == "--request" {
        return remote::apply(Path::new(&arguments[2]));
    }
    if arguments.len() != 3 || arguments[0] != "apply" || arguments[1] != "--request" {
        usage();
        return Err("invalid updater arguments".into());
    }
    apply(Path::new(&arguments[2]))
}

fn main() -> ExitCode {
    let arguments = env::args().skip(1).collect::<Vec<_>>();
    match run(&arguments) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("codexhost updater: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::wait_for_launcher_exit;
    use crate::request::{Installation, NpmInstallation, UpdateRequest};

    #[cfg(unix)]
    #[test]
    fn accepts_unlinked_linux_launcher_executable_and_rejects_spoofs() {
        use std::fs;
        use std::os::unix::fs::symlink;
        use std::path::PathBuf;

        use super::matches_wait_executable;

        let directory = std::env::temp_dir().join(format!(
            "codexhost-wait-executable-deleted-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        let expected = directory.join("codexhost");
        fs::write(&expected, b"new").unwrap();
        let alias = directory.join("codexhost-link");
        symlink(&expected, &alias).unwrap();

        let deleted = PathBuf::from(format!("{} (deleted)", expected.display()));
        assert!(matches_wait_executable(&expected, &deleted, true).unwrap());
        assert!(matches_wait_executable(&alias, &deleted, true).unwrap());
        assert!(!matches_wait_executable(&expected, &deleted, false).unwrap());

        let other_deleted = directory.join("other-codexhost (deleted)");
        assert!(!matches_wait_executable(&expected, &other_deleted, true).unwrap());

        symlink(directory.join("missing"), &deleted).unwrap();
        assert!(!matches_wait_executable(&expected, &deleted, true).unwrap());
        fs::remove_file(&deleted).unwrap();

        fs::write(&deleted, b"spoof").unwrap();
        assert!(!matches_wait_executable(&expected, &deleted, true).unwrap());

        fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn does_not_acknowledge_handoff_before_owner_identity_is_validated() {
        let directory =
            std::env::temp_dir().join(format!("codexhost-handoff-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let wrong_executable = directory.join("not-the-owner");
        std::fs::write(&wrong_executable, "fixture").unwrap();
        let status_path = directory.join("status.json");
        std::fs::write(&status_path, "prepared").unwrap();
        let request = UpdateRequest {
            schema_version: 1,
            version: "1.0.0".into(),
            wait_pid: std::process::id(),
            wait_executable: wrong_executable.clone(),
            runtime_descriptor_path: directory.join("runtime.json"),
            restart_target: Default::default(),
            restart_desktop_shell: false,
            data_directory: None,
            service_managed: false,
            status_path: status_path.clone(),
            installation: Installation::Npm(NpmInstallation {
                node_path: wrong_executable.clone(),
                npm_cli_path: wrong_executable.clone(),
                npm_launcher_path: wrong_executable,
                npm_package_root: directory.clone(),
                npm_config_sha256: None,
            }),
        };
        let error = wait_for_launcher_exit(&request).unwrap_err();
        assert!(error.to_string().contains("not the expected Launcher"));
        assert_eq!(std::fs::read_to_string(status_path).unwrap(), "prepared");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_unlinked_launcher_handoff_requires_matching_recorded_path_and_lock_ownership() {
        run_macos_replaced_launcher_handoff(
            "tests::macos_unlinked_launcher_handoff_requires_matching_recorded_path_and_lock_ownership",
            "CODEXHOST_TEST_MACOS_UNLINKED_LAUNCHER",
            "codexhost-unlinked-launcher-ready",
            true,
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_displaced_launcher_handoff_requires_matching_recorded_path_and_lock_ownership() {
        run_macos_replaced_launcher_handoff(
            "tests::macos_displaced_launcher_handoff_requires_matching_recorded_path_and_lock_ownership",
            "CODEXHOST_TEST_MACOS_DISPLACED_LAUNCHER",
            "codexhost-displaced-launcher-ready",
            false,
        );
    }

    #[cfg(target_os = "macos")]
    fn run_macos_replaced_launcher_handoff(
        test_name: &str,
        helper_env: &str,
        ready_marker: &str,
        unlink_displaced: bool,
    ) {
        use std::fs;
        use std::io::{BufRead, BufReader, Read, Write};
        use std::path::PathBuf;
        use std::process::{Child, Command, Stdio};
        use std::time::{Duration, SystemTime, UNIX_EPOCH};

        use super::wait_for_launcher_exit_with_ownership_timeout;

        if std::env::var_os(helper_env).is_some() {
            println!("{ready_marker}");
            std::io::stdout().flush().expect("flush readiness");
            let _ = std::io::stdin().read_to_end(&mut Vec::new());
            return;
        }

        struct Fixture {
            child: Option<Child>,
            root: PathBuf,
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                if let Some(child) = self.child.as_mut() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                let _ = fs::remove_dir_all(&self.root);
            }
        }

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "codexhost-macos-replaced-handoff-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let mut fixture = Fixture {
            child: None,
            root: root.canonicalize().unwrap(),
        };

        let package_dir = fixture.root.join("pkg");
        let launcher = package_dir.join("bin/codexhost");
        let other_launcher = fixture.root.join("other-codexhost");
        let state_dir = fixture.root.join("updates");
        let op_dir = state_dir.join("update-1.2.3-fixture");
        fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        fs::create_dir_all(&op_dir).unwrap();
        fs::copy(std::env::current_exe().unwrap(), &launcher).unwrap();
        fs::write(&other_launcher, b"other").unwrap();

        let child = fixture.child.insert(
            Command::new(&launcher)
                .args(["--exact", test_name, "--nocapture", "--test-threads=1"])
                .env(helper_env, "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let ready = BufReader::new(child.stdout.take().unwrap())
            .lines()
            .map_while(Result::ok)
            .any(|line| line.ends_with(ready_marker));
        assert!(ready, "replaced launcher fixture never became ready");
        let wait_pid = child.id();

        // Simulate in-place replacement: move the old directory aside (keeping it
        // alive to model Finder Replace moving an older .app to Trash, or removing
        // it to model npm unlink) and install a new tree at the original path.
        let displaced = fixture.root.join(".pkg-old");
        fs::rename(&package_dir, &displaced).unwrap();
        if unlink_displaced {
            fs::remove_dir_all(&displaced).unwrap();
        }
        fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        fs::write(&launcher, b"replaced-codexhost").unwrap();
        if unlink_displaced {
            assert!(
                codexhost_platform::process_executable_path(wait_pid).is_err(),
                "proc_pidpath must fail with ENOENT after package directory replacement"
            );
        } else {
            let observed = codexhost_platform::process_executable_path(wait_pid)
                .expect("proc_pidpath must still resolve displaced executable");
            assert_eq!(observed, displaced.join("bin/codexhost"));
        }
        let launcher_alias = fixture.root.join("codexhost-link");
        std::os::unix::fs::symlink(&launcher, &launcher_alias).unwrap();

        let status_path = op_dir.join("status-v1.json");
        let lock_path = state_dir.join("active-update-v1.lock");
        let make_request = |wait_executable: PathBuf, service_managed: bool| UpdateRequest {
            schema_version: 1,
            version: "1.2.3".into(),
            wait_pid,
            wait_executable: wait_executable.clone(),
            runtime_descriptor_path: fixture.root.join("runtime.json"),
            restart_target: Default::default(),
            restart_desktop_shell: false,
            data_directory: Some(fixture.root.join("data")),
            service_managed,
            status_path: status_path.clone(),
            installation: Installation::Npm(NpmInstallation {
                node_path: wait_executable.clone(),
                npm_cli_path: wait_executable.clone(),
                npm_launcher_path: wait_executable,
                npm_package_root: fixture.root.clone(),
                npm_config_sha256: None,
            }),
        };

        // 1. Wrong expected executable must be rejected even with a transferred lock.
        fs::write(&status_path, "prepared").unwrap();
        fs::write(
            &lock_path,
            serde_json::to_vec(&serde_json::json!({
                "ownerPid": std::process::id(),
                "statusPath": status_path,
            }))
            .unwrap(),
        )
        .unwrap();
        let wrong_exe_err = wait_for_launcher_exit_with_ownership_timeout(
            &make_request(other_launcher, true),
            Duration::from_millis(50),
        )
        .unwrap_err();
        assert!(
            wrong_exe_err
                .to_string()
                .contains("not the expected Launcher"),
            "unexpected error: {wrong_exe_err}"
        );
        assert_eq!(fs::read_to_string(&status_path).unwrap(), "prepared");

        // 2. Matching recorded path WITHOUT lock transferred to this Updater PID must be
        // rejected before writing waiting-for-exit (guards against KERN_PROCARGS2 spoofing).
        fs::remove_file(&lock_path).unwrap();
        let missing_lock_err = wait_for_launcher_exit_with_ownership_timeout(
            &make_request(launcher.clone(), true),
            Duration::from_millis(50),
        )
        .unwrap_err();
        assert!(
            missing_lock_err.to_string().contains("timeout"),
            "expected lock timeout without ownership transfer, got: {missing_lock_err}"
        );
        assert_eq!(fs::read_to_string(&status_path).unwrap(), "prepared");

        // Lock pointing to another operation must also be rejected before acknowledgement.
        let other_status = op_dir.join("other-status-v1.json");
        fs::write(&other_status, "prepared").unwrap();
        fs::write(
            &lock_path,
            serde_json::to_vec(&serde_json::json!({
                "ownerPid": std::process::id(),
                "statusPath": other_status,
            }))
            .unwrap(),
        )
        .unwrap();
        let wrong_op_err = wait_for_launcher_exit_with_ownership_timeout(
            &make_request(launcher.clone(), true),
            Duration::from_millis(50),
        )
        .unwrap_err();
        assert!(
            wrong_op_err
                .to_string()
                .contains("different update operation"),
            "unexpected error: {wrong_op_err}"
        );
        assert_eq!(fs::read_to_string(&status_path).unwrap(), "prepared");

        // 3. Matching recorded path (direct or via symlink) WITH transferred lock ownership
        // succeeds and writes waiting-for-exit.
        fs::write(
            &lock_path,
            serde_json::to_vec(&serde_json::json!({
                "ownerPid": std::process::id(),
                "statusPath": status_path,
            }))
            .unwrap(),
        )
        .unwrap();
        for expected in [launcher.clone(), launcher_alias] {
            fs::write(&status_path, "prepared").unwrap();
            wait_for_launcher_exit_with_ownership_timeout(
                &make_request(expected, true),
                Duration::from_millis(50),
            )
            .expect("unlinked macOS service-managed launcher with transferred lock must succeed");
            let status: serde_json::Value =
                serde_json::from_slice(&fs::read(&status_path).unwrap()).unwrap();
            assert_eq!(status["phase"], "waiting-for-exit");
        }

        // 4. Non-service-managed unlinked launcher also succeeds once lock is transferred and exits cleanly.
        fs::write(&status_path, "prepared").unwrap();
        let watcher_status = status_path.clone();
        let mut child_for_exit = fixture.child.take().unwrap();
        let killer = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while std::time::Instant::now() < deadline {
                if let Ok(text) = fs::read_to_string(&watcher_status)
                    && text.contains("waiting-for-exit")
                {
                    let _ = child_for_exit.kill();
                    let _ = child_for_exit.wait();
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let _ = child_for_exit.kill();
            let _ = child_for_exit.wait();
        });
        wait_for_launcher_exit_with_ownership_timeout(
            &make_request(launcher, false),
            Duration::from_millis(50),
        )
        .expect("unlinked macOS non-service launcher must complete exit wait cleanly");
        killer.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stop_timeout_recovers_services_and_desktop_shell_and_writes_failed_status() {
        use std::fs;
        use std::io::{BufRead, BufReader};
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};
        use std::thread;
        use std::time::Duration;

        let root = std::env::temp_dir().join(format!(
            "codexhost-stop-timeout-recovery-{}-{:?}",
            std::process::id(),
            thread::current().id()
        ));
        let _ = fs::remove_dir_all(&root);
        let package_root = root.join("node_modules/@codexhost/cli-fixture");
        let app_dir = package_root.join("app");
        let bin_dir = package_root.join("bin");
        let data_dir = root.join("data");
        let operation_dir = root.join("update-fixture");
        let templates_dir = root.join("templates");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&operation_dir).unwrap();
        fs::create_dir_all(&templates_dir).unwrap();

        fs::write(app_dir.join("host-runtime.mjs"), "fixture").unwrap();
        fs::write(app_dir.join("web-server.mjs"), "fixture").unwrap();
        fs::write(package_root.join("package.json"), r#"{"version":"1.2.2"}"#).unwrap();
        fs::write(
            app_dir.join("codexhost-distribution.json"),
            r#"{"schemaVersion":1,"version":"1.2.2","distribution":"npm","target":"fixture"}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink("/bin/sleep", bin_dir.join("codexhost-shell")).unwrap();

        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut live_web = Command::new("/bin/sh")
            .args(["-c", "sleep 60 & echo $!; wait"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(live_web.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let web_pid: u32 = line.trim().parse().unwrap();
        let live_web_started = codexhost_platform::process_identity(live_web.id())
            .unwrap()
            .started_at_micros;

        let launcher = bin_dir.join("codexhost");
        fs::write(
            templates_dir.join("host.json"),
            serde_json::to_vec(&serde_json::json!({
                "pid": live_web.id(),
                "started_at_micros": live_web_started,
                "executable": "/bin/sh",
                "runtime": app_dir.join("host-runtime.mjs"),
                "version": "1.2.2",
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            templates_dir.join("web.json"),
            serde_json::to_vec(&serde_json::json!({
                "pid": live_web.id(),
                "started_at_micros": live_web_started,
                "executable": launcher,
                "runtime": app_dir.join("web-server.mjs"),
                "version": "1.2.2",
                "web_pid": web_pid,
                "address": format!("http://127.0.0.1:{port}/"),
            }))
            .unwrap(),
        )
        .unwrap();

        let install_script = root.join("install.sh");
        fs::write(
            &install_script,
            format!(
                "set -eu\nif [ \"$1\" = root ]; then echo '{}'; exit 0; fi\nexit 1\n",
                root.join("node_modules").display()
            ),
        )
        .unwrap();
        let launch_script = root.join("launch.sh");
        fs::write(&launch_script, "exit 0\n").unwrap();

        let shell_pid_file = root.join("shell.pid");
        let order_file = root.join("order.txt");
        let shell_bin = bin_dir.join("codexhost-shell");
        fs::write(
            &launcher,
            format!(
                r#"#!/bin/sh
set -eu
case "$1" in
  noop)
    exit 0
    ;;
  stop-for-update)
    printf 'stop\n' >> "{order}"
    echo 'waiting for stuck host' >&2
    sleep 30
    ;;
  web)
    printf 'web\n' >> "{order}"
    cp "{templates}/host.json" "$CODEXHOST_DATA_DIR/shared-host-ready.json"
    cp "{templates}/web.json" "$CODEXHOST_DATA_DIR/web-service-ready.json"
    ;;
  app)
    printf 'app\n' >> "{order}"
    "{shell_bin}" 30 &
    shell_pid=$!
    printf '%s\n' "$shell_pid" > "{shell_pid_file}.tmp"
    mv "{shell_pid_file}.tmp" "{shell_pid_file}"
    wait "$shell_pid"
    ;;
  *)
    exit 1
    ;;
esac
"#,
                order = order_file.display(),
                templates = templates_dir.display(),
                shell_bin = shell_bin.display(),
                shell_pid_file = shell_pid_file.display(),
            ),
        )
        .unwrap();
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755)).unwrap();
        // Warm up the freshly written script once so first-exec OS scanning under
        // parallel test load does not consume the short stop timeout budget.
        // Retry ETXTBSY on Linux where a sibling test's fork can briefly inherit the write fd.
        let warmup_status = {
            let mut attempt = 0;
            loop {
                match Command::new(&launcher).arg("noop").status() {
                    Err(error)
                        if error.kind() == std::io::ErrorKind::ExecutableFileBusy
                            && attempt < 50 =>
                    {
                        attempt += 1;
                        thread::sleep(Duration::from_millis(20));
                    }
                    result => break result.unwrap(),
                }
            }
        };
        assert!(warmup_status.success());

        let mut owner = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let status_path = operation_dir.join("status-v1.json");
        let request_path = operation_dir.join("request-v1.json");
        fs::write(
            &request_path,
            serde_json::to_vec(&serde_json::json!({
                "schema_version": 1,
                "version": "1.2.3",
                "wait_pid": owner.id(),
                "wait_executable": "/bin/sleep",
                "runtime_descriptor_path": root.join("runtime.json"),
                "restart_target": "web",
                "restart_desktop_shell": true,
                "data_directory": data_dir,
                "service_managed": false,
                "status_path": status_path,
                "installation": {
                    "kind": "npm",
                    "node_path": "/bin/sh",
                    "npm_cli_path": install_script,
                    "npm_launcher_path": launch_script,
                    "npm_package_root": package_root,
                },
            }))
            .unwrap(),
        )
        .unwrap();

        // Stop the simulated Launcher once handoff is acknowledged, then publish
        // desktop-shell-ready.json once the recovered mock shell launches.
        let watcher_status = status_path.clone();
        let watcher_shell_pid = shell_pid_file.clone();
        let watcher_ready_path = data_dir.join("desktop-shell-ready.json");
        let watcher_done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let watcher_flag = std::sync::Arc::clone(&watcher_done);
        let watcher = thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(15);
            let mut owner_stopped = false;
            while !watcher_flag.load(std::sync::atomic::Ordering::Relaxed)
                && std::time::Instant::now() < deadline
            {
                if !owner_stopped && watcher_status.exists() {
                    let _ = owner.kill();
                    let _ = owner.wait();
                    owner_stopped = true;
                }
                if let Ok(pid_text) = fs::read_to_string(&watcher_shell_pid)
                    && let Ok(pid) = pid_text.trim().parse::<u32>()
                    && let Ok(snapshot) = codexhost_platform::process_snapshot(pid)
                {
                    let tmp = watcher_ready_path.with_extension("tmp");
                    fs::write(
                        &tmp,
                        serde_json::to_vec(&serde_json::json!({
                            "pid": snapshot.id,
                            "started_at_micros": snapshot.started_at_micros,
                            "executable": snapshot.executable,
                            "version": "1.2.2",
                        }))
                        .unwrap(),
                    )
                    .unwrap();
                    fs::rename(tmp, &watcher_ready_path).unwrap();
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            if !owner_stopped {
                let _ = owner.kill();
            }
            let _ = owner.wait();
        });

        let result = super::apply_with_stop_timeout(&request_path, Duration::from_secs(2));
        watcher_done.store(true, std::sync::atomic::Ordering::Relaxed);
        watcher.join().unwrap();

        let error = result.unwrap_err().to_string();
        let order = fs::read_to_string(&order_file).unwrap_or_default();
        assert!(
            error.starts_with("pre-update service shutdown timed out"),
            "unexpected error: {error} (order={order:?})"
        );
        assert!(
            error.contains("waiting for stuck host"),
            "missing captured stderr: {error} (order={order:?})"
        );
        assert!(
            error.contains("; service recovery succeeded"),
            "missing service recovery outcome: {error}"
        );
        assert!(
            !error.contains("desktop shell recovery failed"),
            "desktop shell recovery should have succeeded: {error}"
        );
        let expected_log = operation_dir.join(super::UPDATER_LOG_FILE);
        assert!(
            error.contains(&expected_log.display().to_string()),
            "missing updater.log path in error: {error}"
        );

        let status: serde_json::Value =
            serde_json::from_slice(&fs::read(&status_path).unwrap()).unwrap();
        assert_eq!(status["phase"], "failed");
        assert_eq!(status["serviceRecovery"], "succeeded");
        assert!(status.get("rollback").is_none());
        assert_eq!(status["error"].as_str(), Some(error.as_str()));
        assert_eq!(order, "stop\nweb\napp\n");

        // Clean up background test processes.
        if let Ok(pid_text) = fs::read_to_string(&shell_pid_file)
            && let Ok(pid) = pid_text.trim().parse::<u32>()
            && let Ok(identity) = codexhost_platform::process_identity(pid)
        {
            let _ = codexhost_platform::terminate_process_identity(&identity, true);
        }
        if let Ok(identity) = codexhost_platform::process_identity(web_pid) {
            let _ = codexhost_platform::terminate_process_identity(&identity, true);
        }
        let _ = live_web.kill();
        let _ = live_web.wait();
        drop(listener);
        let _ = fs::remove_dir_all(&root);
    }
}
