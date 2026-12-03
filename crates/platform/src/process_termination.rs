use super::process::ProcessSnapshot;
use super::{PlatformError, ProcessIdentity};

#[cfg(any(target_os = "macos", target_os = "linux"))]
use super::process::{
    ObservedProcessTree, process_snapshot, process_snapshots, same_process_instance,
};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use super::process_identity;
#[cfg(target_os = "windows")]
use super::windows_process;

pub fn terminate_process_instance(
    expected: &ProcessSnapshot,
    _force: bool,
) -> Result<(), PlatformError> {
    terminate_process_identity(&expected.into(), _force)
}

pub fn terminate_process_identity(
    expected: &ProcessIdentity,
    _force: bool,
) -> Result<(), PlatformError> {
    #[cfg(target_os = "windows")]
    {
        let _ = windows_process::terminate_process_instance(
            expected.id,
            expected.started_at_micros,
            1,
        )?;
        Ok(())
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let signal = if _force {
            nix::sys::signal::Signal::SIGKILL
        } else {
            nix::sys::signal::Signal::SIGTERM
        };
        signal_process_identity(expected, signal)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (expected, _force);
        Err(PlatformError::Unsupported(
            "exact process termination requires Windows, macOS, or Linux",
        ))
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn signal_verified_linux_instance(
    expected: &ProcessSnapshot,
    expected_inode: u64,
    expected_group: Option<u32>,
    required_desktop_id: Option<&str>,
    signal: nix::sys::signal::Signal,
) -> Result<(), PlatformError> {
    use super::linux_process_stat::read_linux_stat;
    use rustix::process::{Pid, PidfdFlags, Signal, pidfd_open, pidfd_send_signal};
    use std::{fs::File, io::Seek, os::unix::fs::MetadataExt};
    let pid = Pid::from_raw(expected.id as i32)
        .ok_or_else(|| PlatformError::Invalid(format!("PID {} is invalid", expected.id)))?;
    let fd = match pidfd_open(pid, PidfdFlags::empty()) {
        Ok(fd) => fd,
        Err(rustix::io::Errno::SRCH) => return Ok(()),
        Err(error) => return Err(PlatformError::Io(error.into())),
    };
    let Ok(mut stat_file) = File::open(format!("/proc/{}/stat", expected.id)) else {
        return Ok(());
    };
    if !stat_file
        .metadata()
        .is_ok_and(|meta| meta.ino() == expected_inode)
    {
        return Ok(());
    }
    let Ok(stat) = read_linux_stat(expected.id, &mut stat_file) else {
        return Ok(());
    };
    if stat.exited || stat.started_at_micros != expected.started_at_micros {
        return Ok(());
    }
    let Some(markers) = File::open(format!("/proc/{}/environ", expected.id))
        .ok()
        .and_then(super::linux_process_observation::read_process_ownership_env)
    else {
        return Ok(());
    };
    let desktop = markers.desktop.as_deref();
    if markers.service.is_some() || (desktop.is_some() && desktop != required_desktop_id) {
        return Ok(());
    }
    // Without a Desktop marker, group ownership must still hold after reading environ.
    if stat_file.rewind().is_err() {
        return Ok(());
    }
    let Ok(current) = read_linux_stat(expected.id, stat_file) else {
        return Ok(());
    };
    let same_group = expected_group == Some(stat.process_group_id)
        && expected_group == Some(current.process_group_id);
    if current.exited
        || current.started_at_micros != expected.started_at_micros
        || (desktop.is_none() && !same_group)
    {
        return Ok(());
    }
    let signal = Signal::from_named_raw(signal as i32)
        .ok_or_else(|| PlatformError::Invalid(format!("unsupported Unix signal {signal}")))?;
    match pidfd_send_signal(fd, signal) {
        Ok(()) | Err(rustix::io::Errno::SRCH) => Ok(()),
        Err(error) => Err(PlatformError::Io(error.into())),
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn signal_process_identity(
    expected: &ProcessIdentity,
    signal: nix::sys::signal::Signal,
) -> Result<(), PlatformError> {
    #[cfg(target_os = "linux")]
    let descriptor = {
        use rustix::process::{Pid, PidfdFlags, pidfd_open};
        let process_id = Pid::from_raw(expected.id as i32)
            .ok_or_else(|| PlatformError::Invalid(format!("PID {} is invalid", expected.id)))?;
        match pidfd_open(process_id, PidfdFlags::empty()) {
            Ok(descriptor) => descriptor,
            Err(error) if error == rustix::io::Errno::SRCH => return Ok(()),
            Err(error) => return Err(PlatformError::Io(error.into())),
        }
    };
    let current = match process_identity(expected.id) {
        Ok(current) => current,
        Err(PlatformError::NotFound(_)) => return Ok(()),
        Err(error) => return Err(error),
    };
    if current.started_at_micros != expected.started_at_micros {
        return Err(PlatformError::Invalid(format!(
            "PID {} was reused before signal delivery",
            expected.id
        )));
    }
    #[cfg(target_os = "linux")]
    {
        use rustix::process::{Signal, pidfd_send_signal};
        let signal = Signal::from_named_raw(signal as i32)
            .ok_or_else(|| PlatformError::Invalid(format!("unsupported Unix signal {signal}")))?;
        if let Err(error) = pidfd_send_signal(descriptor, signal)
            && error != rustix::io::Errno::SRCH
        {
            return Err(PlatformError::Io(error.into()));
        }
    }
    #[cfg(target_os = "macos")]
    {
        use nix::{errno::Errno, sys::signal::kill, unistd::Pid};
        let process_id = i32::try_from(expected.id)
            .map_err(|_| PlatformError::Invalid(format!("PID {} exceeds i32::MAX", expected.id)))?;
        if let Err(error) = kill(Pid::from_raw(process_id), signal)
            && error != Errno::ESRCH
        {
            return Err(PlatformError::Io(std::io::Error::from_raw_os_error(
                error as i32,
            )));
        }
    }
    Ok(())
}

pub fn terminate_process_group_instance(
    expected_root: &ProcessSnapshot,
    force: bool,
) -> Result<(), PlatformError> {
    #[cfg(target_os = "windows")]
    {
        terminate_process_instance(expected_root, force)
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let current = match process_snapshot(expected_root.id) {
            Ok(current) => current,
            Err(PlatformError::NotFound(_)) => return Ok(()),
            Err(error) => return Err(error),
        };
        if !same_process_instance(expected_root, &current) {
            return Ok(());
        }
        let group_members = process_snapshots()?
            .into_iter()
            .filter(|process| {
                process.process_group_id == current.process_group_id
                    && process.started_at_micros >= current.started_at_micros
            })
            .collect::<Vec<_>>();
        let signal = if force {
            nix::sys::signal::Signal::SIGKILL
        } else {
            nix::sys::signal::Signal::SIGTERM
        };
        ObservedProcessTree::new_with_process_group(
            current.clone(),
            Some(current.process_group_id),
            Some(current.started_at_micros),
        )
        .signal_processes(&group_members, signal)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (expected_root, force);
        Err(PlatformError::Unsupported(
            "exact process-group termination requires Windows, macOS, or Linux",
        ))
    }
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn rollback_spares_same_group_service() {
    use nix::sys::signal::Signal;
    use std::os::unix::{fs::MetadataExt, process::CommandExt};
    use std::process::{Command, Stdio};

    let mut child = Command::new("/bin/cat")
        .process_group(0)
        .env(crate::CODEX_SERVICE_OWNER_ENV, "new-service")
        .env(crate::CODEX_DESKTOP_MANAGED_ENV, "desktop-rollback")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let snapshot = process_snapshot(child.id()).unwrap();
    let inode = std::fs::metadata(format!("/proc/{}/stat", child.id()))
        .unwrap()
        .ino();
    signal_verified_linux_instance(
        &snapshot,
        inode,
        Some(child.id()),
        Some("desktop-rollback"),
        Signal::SIGKILL,
    )
    .unwrap();
    // Closing stdin lets a spared cat exit successfully.
    let status = child.wait().unwrap();
    assert!(
        status.success(),
        "same-group service was signaled: {status}"
    );
}

#[cfg(all(test, target_os = "windows"))]
mod windows_tests {
    use super::terminate_process_instance;
    use crate::process_snapshot;

    #[test]
    fn refuses_to_terminate_a_reused_windows_process_id() {
        let mut recycled = process_snapshot(std::process::id()).expect("current process snapshot");
        recycled.started_at_micros = recycled.started_at_micros.saturating_add(1);
        terminate_process_instance(&recycled, true).expect("reject recycled process instance");
        assert!(process_snapshot(std::process::id()).is_ok());
    }
}
