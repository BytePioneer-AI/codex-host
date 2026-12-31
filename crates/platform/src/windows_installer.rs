//! Installation-time shutdown scoped to exact executable paths, not image names.

use std::fmt::Display;
use std::io;
#[cfg(target_os = "windows")]
use std::path::{Path, PathBuf};

#[cfg(target_os = "windows")]
use windows::Win32::Foundation::{FILETIME, HANDLE, WAIT_OBJECT_0, WIN32_ERROR};
#[cfg(target_os = "windows")]
use windows::Win32::System::RestartManager::{
    CCH_RM_SESSION_KEY, RM_UNIQUE_PROCESS, RmEndSession, RmForceShutdown, RmRegisterResources,
    RmShutdown, RmStartSession,
};
#[cfg(target_os = "windows")]
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE, QueryFullProcessImageNameW, WaitForSingleObject,
};
#[cfg(target_os = "windows")]
use windows::core::{Owned, PWSTR};

use crate::PlatformError;
#[cfg(target_os = "windows")]
use crate::{node_entrypoint_path, windows_process};

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetConsoleCtrlHandler(
        handler_routine: Option<unsafe extern "system" fn(u32) -> i32>,
        add: i32,
    ) -> i32;
}

#[cfg(target_os = "windows")]
struct RestartSession(u32);

#[cfg(target_os = "windows")]
impl Drop for RestartSession {
    fn drop(&mut self) {
        unsafe {
            let _ = RmEndSession(self.0);
        }
    }
}

#[cfg(target_os = "windows")]
struct Application {
    handle: Owned<HANDLE>,
    identity: RM_UNIQUE_PROCESS,
}

#[cfg(target_os = "windows")]
fn executable_key(path: &Path) -> String {
    node_entrypoint_path(path)
        .to_string_lossy()
        .replace('/', "\\")
        .to_lowercase()
}

#[cfg(target_os = "windows")]
fn restart_result(operation: &str, result: WIN32_ERROR) -> Result<(), PlatformError> {
    if result.0 == 0 {
        Ok(())
    } else {
        Err(PlatformError::Invalid(format!(
            "{operation}: {}",
            io::Error::from_raw_os_error(result.0 as i32)
        )))
    }
}

#[cfg(target_os = "windows")]
fn applications(executable_keys: &[String]) -> Result<Vec<Application>, PlatformError> {
    let mut applications = Vec::new();
    for entry in windows_process::process_entries()? {
        // Protected system processes are not ours. Inspect accessible processes without
        // requesting termination rights; Restart Manager enforces shutdown permissions.
        let Ok(handle) = (unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                entry.id,
            )
        }) else {
            continue;
        };
        let handle = unsafe { Owned::new(handle) };
        let mut image = vec![0_u16; 32_768];
        let mut length = image.len() as u32;
        if unsafe {
            QueryFullProcessImageNameW(
                *handle,
                PROCESS_NAME_WIN32,
                PWSTR(image.as_mut_ptr()),
                &mut length,
            )
        }
        .is_err()
        {
            continue;
        }
        let image = PathBuf::from(String::from_utf16_lossy(&image[..length as usize]));
        let image_name = image
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase());
        if !executable_keys
            .iter()
            .any(|key| key.rsplit('\\').next() == image_name.as_deref())
        {
            continue;
        }
        // A process started through an 8.3 short path (such as `RUNNER~1` in
        // %TEMP%) or a link reports that path; compare it canonicalized, as the
        // targets are.
        let image = image.canonicalize().unwrap_or(image);
        if !executable_keys.contains(&executable_key(&image)) {
            continue;
        }
        if entry.id == std::process::id() {
            return Err(PlatformError::Invalid(
                "the installer shutdown helper must run outside the installation".into(),
            ));
        }
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        // Read path and creation time through the same handle. Restart Manager uses
        // PID + creation time, so a recycled PID cannot select an unrelated process.
        if let Err(error) =
            unsafe { GetProcessTimes(*handle, &mut created, &mut exited, &mut kernel, &mut user) }
        {
            if unsafe { WaitForSingleObject(*handle, 0) } == WAIT_OBJECT_0 {
                continue;
            }
            return Err(PlatformError::Invalid(format!(
                "GetProcessTimes for installer target PID {}: {error}",
                entry.id
            )));
        }
        applications.push(Application {
            handle,
            identity: RM_UNIQUE_PROCESS {
                dwProcessId: entry.id,
                ProcessStartTime: created,
            },
        });
    }
    Ok(applications)
}

/// Completes shutdown after `RmShutdown`. Whenever `RmShutdown` returns any
/// non-zero error, still-running targets fall back to exact-instance
/// termination (`PID + ProcessStartTime`); an error is returned only if a
/// target still has not exited after waiting.
fn finish_shutdown_targets<T, E>(
    rm_shutdown_error: u32,
    targets: &[T],
    mut pid_of: impl FnMut(&T) -> u32,
    mut is_exited: impl FnMut(&T) -> bool,
    mut terminate_instance: impl FnMut(&T) -> Result<(), E>,
    mut wait_for_exit: impl FnMut(&T) -> bool,
) -> Result<(), PlatformError>
where
    E: Display,
{
    let force_remaining = rm_shutdown_error != 0;
    for target in targets {
        let mut terminate_error = None;
        if force_remaining
            && !is_exited(target)
            && let Err(error) = terminate_instance(target)
        {
            terminate_error = Some(error.to_string());
        }
        if !wait_for_exit(target) {
            let pid = pid_of(target);
            if let Some(error) = terminate_error {
                return Err(PlatformError::Invalid(format!(
                    "RmShutdown failed ({}); fallback terminate for installer target PID {pid} failed and target did not exit: {error}",
                    io::Error::from_raw_os_error(rm_shutdown_error as i32),
                )));
            }
            if force_remaining {
                return Err(PlatformError::Invalid(format!(
                    "RmShutdown failed ({}); installer target PID {pid} did not exit after fallback terminate",
                    io::Error::from_raw_os_error(rm_shutdown_error as i32),
                )));
            }
            return Err(PlatformError::Invalid(format!(
                "installer target PID {pid} did not exit",
            )));
        }
    }
    Ok(())
}

/// Requests Windows shutdown, with a forced fallback for unresponsive applications.
/// Only processes whose executable matches one of the supplied absolute files are
/// registered; other users of files in the installation are left to the installer's
/// normal file-in-use checks. Applications are not automatically restarted.
#[cfg(target_os = "windows")]
pub fn shutdown_processes_for_executables(executables: &[PathBuf]) -> Result<(), PlatformError> {
    let keys = executables
        .iter()
        .map(|executable| {
            if !executable.is_absolute() {
                return Err(PlatformError::Invalid(
                    "installer executable paths must be absolute".into(),
                ));
            }
            Ok(executable_key(&executable.canonicalize()?))
        })
        .collect::<Result<Vec<_>, PlatformError>>()?;
    if keys.is_empty() {
        return Ok(());
    }

    // A shutting-down Launcher can briefly start a diagnostic console. Reinspect
    // exact images after shutdown, but do not chase an indefinitely restarting app.
    for _ in 0..3 {
        let applications = applications(&keys)?;
        if applications.is_empty() {
            return Ok(());
        }
        let identities = applications
            .iter()
            .map(|app| app.identity)
            .collect::<Vec<_>>();
        let mut session = 0;
        let mut key = [0_u16; CCH_RM_SESSION_KEY as usize + 1];
        restart_result("start installer shutdown", unsafe {
            RmStartSession(&mut session, None, PWSTR(key.as_mut_ptr()))
        })?;
        let session = RestartSession(session);
        restart_result("register installer processes", unsafe {
            RmRegisterResources(session.0, None, Some(&identities), None)
        })?;
        // Restart Manager shuts down console targets with CTRL_C_EVENT. Do not let
        // that event terminate the installer helper if a target shares its console.
        let ignored_ctrl_c = unsafe { SetConsoleCtrlHandler(None, 1) != 0 };
        let result = unsafe { RmShutdown(session.0, RmForceShutdown.0 as u32, None) };
        if ignored_ctrl_c {
            let _ = unsafe { SetConsoleCtrlHandler(None, 0) };
        }
        // Headless or protected targets may cause RmShutdown to return an error
        // beyond ERROR_FAIL_SHUTDOWN / ERROR_FAIL_NOACTION_REBOOT. Fall back to
        // exact PID + ProcessStartTime termination; never fall back to image names.
        finish_shutdown_targets(
            result.0,
            &applications,
            |application| application.identity.dwProcessId,
            |application| unsafe { WaitForSingleObject(*application.handle, 0) } == WAIT_OBJECT_0,
            |application| {
                let created = application.identity.ProcessStartTime;
                let started_at_micros = ((u64::from(created.dwHighDateTime) << 32)
                    | u64::from(created.dwLowDateTime))
                    / 10;
                windows_process::terminate_process_instance(
                    application.identity.dwProcessId,
                    started_at_micros,
                    1,
                )
                .map(|_| ())
            },
            |application| {
                (unsafe { WaitForSingleObject(*application.handle, 5_000) }) == WAIT_OBJECT_0
            },
        )?;
    }
    if applications(&keys)?.is_empty() {
        Ok(())
    } else {
        Err(PlatformError::Invalid(
            "codexhost processes kept restarting during installation".into(),
        ))
    }
}

#[cfg(all(test, target_os = "windows"))]
#[path = "windows_installer_tests.rs"]
mod tests;

#[cfg(test)]
mod fallback_tests {
    use super::finish_shutdown_targets;

    #[test]
    fn skips_fallback_termination_when_rm_shutdown_succeeds() {
        let mut terminated = Vec::new();
        finish_shutdown_targets(
            0,
            &[101_u32, 202],
            |pid| *pid,
            |_| false,
            |pid| -> Result<(), &'static str> {
                terminated.push(*pid);
                Ok(())
            },
            |_| true,
        )
        .expect("clean RmShutdown should succeed without fallback terminate");
        assert!(terminated.is_empty());
    }

    #[test]
    fn falls_back_to_exact_instance_termination_for_any_nonzero_rm_shutdown_error() {
        for rm_error in [5_u32, 351, 352, 1603] {
            let mut terminated = Vec::new();
            let targets = [(10_u32, true), (20, false), (30, false)];
            finish_shutdown_targets(
                rm_error,
                &targets,
                |(pid, _)| *pid,
                |(_, exited)| *exited,
                |(pid, _)| -> Result<(), &'static str> {
                    terminated.push(*pid);
                    Ok(())
                },
                |_| true,
            )
            .expect("alive targets terminated by exact instance should succeed");
            assert_eq!(terminated, vec![20, 30], "rm_error={rm_error}");
        }
    }

    #[test]
    fn succeeds_if_target_exits_after_fallback_terminate_returns_error() {
        let mut terminated = Vec::new();
        finish_shutdown_targets(
            5,
            &[42_u32],
            |pid| *pid,
            |_| false,
            |pid| -> Result<(), &'static str> {
                terminated.push(*pid);
                Err("access denied because process is already terminating")
            },
            |_| true,
        )
        .expect("process that exited during wait must not fail shutdown");
        assert_eq!(terminated, vec![42]);
    }

    #[test]
    fn fails_only_when_target_does_not_exit_after_fallback_termination() {
        let still_alive = finish_shutdown_targets(
            5,
            &[77_u32],
            |pid| *pid,
            |_| false,
            |_| -> Result<(), &'static str> { Ok(()) },
            |_| false,
        )
        .expect_err("target still alive after fallback terminate must fail");
        assert!(still_alive.to_string().contains("PID 77"));
        assert!(still_alive.to_string().contains("RmShutdown failed"));

        let terminate_failed = finish_shutdown_targets(
            1603,
            &[88_u32],
            |pid| *pid,
            |_| false,
            |_| -> Result<(), &'static str> { Err("denied") },
            |_| false,
        )
        .expect_err("failed terminate with still-alive target must surface error");
        assert!(terminate_failed.to_string().contains("PID 88"));
        assert!(terminate_failed.to_string().contains("denied"));
    }
}
