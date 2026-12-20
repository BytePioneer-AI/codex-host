use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use super::{executable_key, shutdown_processes_for_executables};

#[test]
fn normalizes_windows_executable_paths_without_matching_sibling_directories() {
    assert_eq!(
        executable_key(Path::new(r"\\?\C:\Programs\codexhost\runtime\node.exe")),
        executable_key(Path::new(r"c:/programs/codexhost/runtime/node.exe"))
    );
    assert_ne!(
        executable_key(Path::new(r"C:\Programs\codexhost\runtime\node.exe")),
        executable_key(Path::new(r"C:\Programs\codexhost-other\runtime\node.exe"))
    );
}

#[test]
fn refuses_to_shut_down_the_installer_helper_itself() {
    let error =
        shutdown_processes_for_executables(&[std::env::current_exe().unwrap()]).unwrap_err();
    assert!(error.to_string().contains("outside the installation"));
}

#[test]
fn accepts_no_targets_and_rejects_relative_paths() {
    shutdown_processes_for_executables(&[]).unwrap();
    assert!(shutdown_processes_for_executables(&[PathBuf::from("node.exe")]).is_err());
}

#[test]
fn installer_wait_fixture() {
    let Some(ready) = std::env::var_os("CODEXHOST_INSTALLER_TEST_READY") else {
        return;
    };
    fs::write(ready, "ready").unwrap();
    thread::sleep(Duration::from_secs(120));
}

#[test]
fn installer_shared_console_caller_fixture() {
    let Some(caller_ready) = std::env::var_os("CODEXHOST_INSTALLER_TEST_CALLER_READY") else {
        return;
    };
    let target = PathBuf::from(std::env::var_os("CODEXHOST_INSTALLER_TEST_TARGET").unwrap());
    let target_ready =
        PathBuf::from(std::env::var_os("CODEXHOST_INSTALLER_TEST_TARGET_READY").unwrap());
    let mut command = Command::new(&target);
    command
        .args([
            "--exact",
            "windows_installer::tests::installer_wait_fixture",
            "--nocapture",
        ])
        .env("CODEXHOST_INSTALLER_TEST_READY", &target_ready)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Inherit this caller's console so Restart Manager's CTRL_C_EVENT reaches
    // both the target and the caller, as it does for a shared-console installer.
    let mut target_process = Process(command.spawn().unwrap());
    let started = Instant::now();
    while !target_ready.exists() {
        assert!(
            target_process.0.try_wait().unwrap().is_none(),
            "target exited early"
        );
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "target did not start"
        );
        thread::sleep(Duration::from_millis(20));
    }
    shutdown_processes_for_executables(std::slice::from_ref(&target)).unwrap();
    assert!(target_process.0.try_wait().unwrap().is_some());
    fs::write(caller_ready, "ok").unwrap();
}

struct Process(Child);

impl Process {
    fn start(executable: &Path, ready: &Path) -> Self {
        let mut command = Command::new(executable);
        command
            .args([
                "--exact",
                "windows_installer::tests::installer_wait_fixture",
                "--nocapture",
            ])
            .env("CODEXHOST_INSTALLER_TEST_READY", ready)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // Restart Manager shuts down console fixtures with CTRL_C_EVENT. Give each
        // fixture its own console so the signal cannot reach the test runner or the
        // unrelated fixture in the other installation directory.
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        command.creation_flags(CREATE_NEW_CONSOLE);
        let mut process = Self(command.spawn().unwrap());
        let started = Instant::now();
        while !ready.exists() {
            assert!(
                process.0.try_wait().unwrap().is_none(),
                "fixture exited early"
            );
            assert!(
                started.elapsed() < Duration::from_secs(15),
                "fixture did not start"
            );
            thread::sleep(Duration::from_millis(20));
        }
        process
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct Directory(PathBuf);

impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn closes_only_the_selected_installation_and_releases_its_executable() {
    let root = Directory(
        std::env::temp_dir().join(format!("codexhost installer 测试-{}", std::process::id())),
    );
    let selected = root.0.join("codexhost/runtime/node.exe");
    let other = root.0.join("codexhost-other/runtime/node.exe");
    for executable in [&selected, &other] {
        fs::create_dir_all(executable.parent().unwrap()).unwrap();
        fs::copy(std::env::current_exe().unwrap(), executable).unwrap();
    }
    let mut selected_process = Process::start(&selected, &root.0.join("selected-ready"));
    let mut other_process = Process::start(&other, &root.0.join("other-ready"));

    shutdown_processes_for_executables(std::slice::from_ref(&selected)).unwrap();

    assert!(selected_process.0.try_wait().unwrap().is_some());
    assert!(other_process.0.try_wait().unwrap().is_none());
    // Installation must be able to replace the image, not merely observe a signal.
    fs::remove_file(&selected).unwrap();
    fs::write(&selected, "replacement").unwrap();
}

#[test]
fn shared_console_caller_survives_restart_manager_shutdown() {
    let root = Directory(
        std::env::temp_dir().join(format!("codexhost shared-{}", std::process::id())),
    );
    let selected = root.0.join("codexhost/runtime/node.exe");
    fs::create_dir_all(selected.parent().unwrap()).unwrap();
    fs::copy(std::env::current_exe().unwrap(), &selected).unwrap();
    let target_ready = root.0.join("target-ready");
    let caller_ready = root.0.join("caller-ready");
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "windows_installer::tests::installer_shared_console_caller_fixture",
            "--nocapture",
        ])
        .env("CODEXHOST_INSTALLER_TEST_TARGET", &selected)
        .env("CODEXHOST_INSTALLER_TEST_TARGET_READY", &target_ready)
        .env("CODEXHOST_INSTALLER_TEST_CALLER_READY", &caller_ready)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // The caller gets its own console so the test runner is out of the signal's
    // reach; the target it starts inherits that same console.
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    command.creation_flags(CREATE_NEW_CONSOLE);
    let mut caller = Process(command.spawn().unwrap());
    let started = Instant::now();
    let status = loop {
        if let Some(status) = caller.0.try_wait().unwrap() {
            break status;
        }
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "shared-console caller did not finish"
        );
        thread::sleep(Duration::from_millis(20));
    };
    assert!(
        status.success(),
        "shared-console caller did not survive shutdown: {status}"
    );
    assert!(caller_ready.exists());
    fs::remove_file(&selected).unwrap();
    fs::write(&selected, "replacement").unwrap();
}
