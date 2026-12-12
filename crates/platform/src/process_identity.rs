//! Process-instance identity is independent of the executable's on-disk lifetime.
use crate::{PlatformError, ProcessSnapshot};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessIdentity {
    pub id: u32,
    pub parent_id: u32,
    pub started_at_micros: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProcessIdentityExpectation<'a> {
    pub parent_id: Option<u32>,
    pub executable_name: Option<&'a str>,
}

pub fn process_instance(process_id: u32, started_at_micros: u64) -> Option<ProcessIdentity> {
    process_identity(process_id)
        .ok()
        .filter(|live| live.started_at_micros == started_at_micros)
}

/// Distinguishes a confirmed absent PID from a process that could not be inspected.
/// This does not pin a PID for signal delivery.
#[cfg(target_os = "linux")]
pub fn observe_process_identity(process_id: u32) -> Result<Option<ProcessIdentity>, PlatformError> {
    match process_identity(process_id) {
        Ok(identity) => Ok(Some(identity)),
        Err(PlatformError::NotFound(_)) => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(target_os = "windows")]
pub fn observe_process_identity(process_id: u32) -> Result<Option<ProcessIdentity>, PlatformError> {
    let result = process_identity(process_id);
    // Enumeration and GetProcessTimes can still succeed while another process
    // holds an open handle to the exited instance.
    if super::windows_process::process_has_exited(process_id) {
        return Ok(None);
    }
    match result {
        Ok(identity) => Ok(Some(identity)),
        Err(PlatformError::NotFound(_)) => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn observe_process_identity(
    _process_id: u32,
) -> Result<Option<ProcessIdentity>, PlatformError> {
    Err(PlatformError::Unsupported(
        "process identities require Windows, macOS, or Linux",
    ))
}

impl From<&ProcessSnapshot> for ProcessIdentity {
    fn from(process: &ProcessSnapshot) -> Self {
        Self {
            id: process.id,
            parent_id: process.parent_id,
            started_at_micros: process.started_at_micros,
        }
    }
}

#[cfg(target_os = "macos")]
pub fn process_identity(process_id: u32) -> Result<ProcessIdentity, PlatformError> {
    let native_id = i32::try_from(process_id)
        .map_err(|_| PlatformError::Invalid(format!("PID {process_id} exceeds i32::MAX")))?;
    macos_identity(native_id)
        .map(|(identity, _)| identity)
        .map_err(|error| {
            PlatformError::NotFound(format!("cannot inspect PID {process_id}: {error}"))
        })
}

/// BSDInfo errors do not establish absence; ESRCH or a zombie state do.
#[cfg(target_os = "macos")]
pub fn observe_process_identity(process_id: u32) -> Result<Option<ProcessIdentity>, PlatformError> {
    use nix::{errno::Errno, sys::signal::kill, unistd::Pid};

    let native_id = i32::try_from(process_id)
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(|| PlatformError::Invalid(format!("PID {process_id} is invalid")))?;
    match macos_identity(native_id) {
        Ok((identity, zombie)) => Ok((!zombie).then_some(identity)),
        // proc_pidinfo can report ESRCH for an unreaped child while kill(pid, 0) still succeeds.
        Err(error) if error.contains(&format!(", errno = {},", Errno::ESRCH as i32)) => Ok(None),
        Err(_) if kill(Pid::from_raw(native_id), None) == Err(Errno::ESRCH) => Ok(None),
        Err(error) => Err(PlatformError::Invalid(format!(
            "process presence is unconfirmed for PID {process_id}: {error}"
        ))),
    }
}

#[cfg(target_os = "macos")]
fn macos_identity(process_id: i32) -> Result<(ProcessIdentity, bool), String> {
    use libproc::libproc::bsd_info::BSDInfo;
    use libproc::libproc::proc_pid::pidinfo;
    let info = pidinfo::<BSDInfo>(process_id, 0)?;
    Ok((
        ProcessIdentity {
            id: info.pbi_pid,
            parent_id: info.pbi_ppid,
            started_at_micros: info
                .pbi_start_tvsec
                .saturating_mul(1_000_000)
                .saturating_add(info.pbi_start_tvusec),
        },
        info.pbi_status == nix::libc::SZOMB,
    ))
}

#[cfg(target_os = "linux")]
pub fn process_identity(process_id: u32) -> Result<ProcessIdentity, PlatformError> {
    let (parent_id, _, started_at_micros) =
        super::linux_process_stat::linux_stat_fields(process_id)?;
    Ok(ProcessIdentity {
        id: process_id,
        parent_id,
        started_at_micros,
    })
}

#[cfg(target_os = "windows")]
pub fn process_identity(process_id: u32) -> Result<ProcessIdentity, PlatformError> {
    const ERROR_INVALID_PARAMETER: i32 = 87;

    let parent_id = super::process::parent_process_id(process_id)?
        .ok_or_else(|| PlatformError::NotFound(format!("cannot inspect PID {process_id}")))?;
    // OpenProcess reports ERROR_INVALID_PARAMETER when a non-zero PID exits after enumeration.
    let started_at_micros =
        super::process::process_started_at_micros(process_id).map_err(|error| match &error {
            PlatformError::ProcessInspection { source, .. }
                if process_id != 0 && source.raw_os_error() == Some(ERROR_INVALID_PARAMETER) =>
            {
                PlatformError::NotFound(format!("cannot inspect PID {process_id}: {source}"))
            }
            _ => error,
        })?;
    Ok(ProcessIdentity {
        id: process_id,
        parent_id,
        started_at_micros,
    })
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn process_identity(_process_id: u32) -> Result<ProcessIdentity, PlatformError> {
    Err(PlatformError::Unsupported(
        "process identities require Windows, macOS, or Linux",
    ))
}

#[cfg(any(target_os = "windows", test))]
fn windows_executable_name_matches(observed: &str, expected: &str) -> bool {
    fn strip_exe(name: &str) -> Option<&str> {
        let i = name.len().checked_sub(4)?;
        (name.is_char_boundary(i) && name[i..].eq_ignore_ascii_case(".exe")).then(|| &name[..i])
    }
    observed.eq_ignore_ascii_case(expected)
        || (strip_exe(expected).is_none()
            && strip_exe(observed).is_some_and(|stem| stem.eq_ignore_ascii_case(expected)))
}

#[cfg(any(target_os = "windows", test))]
fn observe_expected_windows_process_with<T>(
    process_id: u32,
    expected: ProcessIdentityExpectation<'_>,
    attempts: usize,
    mut lookup_entry: impl FnMut(u32) -> Result<Option<(u32, String)>, PlatformError>,
    mut inspect: impl FnMut(u32, u32) -> Result<Option<T>, PlatformError>,
    mut has_exited: impl FnMut(u32) -> bool,
    mut wait: impl FnMut(),
) -> Result<Option<T>, PlatformError> {
    assert!(
        attempts > 0,
        "process observation attempts must be positive"
    );
    for attempt in 0..attempts {
        let (parent_id, exe) = match lookup_entry(process_id) {
            Ok(Some(entry)) => entry,
            Ok(None) => return Ok(None),
            Err(_) if attempt + 1 < attempts => {
                wait();
                continue;
            }
            Err(error) => return Err(error),
        };
        let observed = inspect(process_id, parent_id);
        if has_exited(process_id) {
            return Ok(None);
        }
        let error = match observed {
            Ok(observed) => return Ok(observed),
            Err(PlatformError::NotFound(_)) => return Ok(None),
            Err(error) => error,
        };
        let code = match &error {
            PlatformError::ProcessInspection { source, .. } | PlatformError::Io(source) => {
                source.raw_os_error()
            }
            _ => None,
        };
        let disproved = || {
            expected.parent_id.is_some_and(|p| parent_id != p)
                || expected
                    .executable_name
                    .filter(|n| !n.is_empty())
                    .is_some_and(|n| !exe.is_empty() && !windows_executable_name_matches(&exe, n))
        };
        match code {
            Some(87) if process_id != 0 => return Ok(None),
            // Toolhelp parent PID and image name are immutable on Windows: a mismatch on
            // ERROR_ACCESS_DENIED (5) proves PID reuse; a matching process fails closed.
            Some(5) if disproved() => return Ok(None),
            Some(5 | 31) if attempt + 1 < attempts => wait(),
            _ => return Err(error),
        }
    }
    unreachable!("positive process observation attempts always return")
}

#[cfg(target_os = "windows")]
fn observe_expected_windows_process<T>(
    process_id: u32,
    expected: ProcessIdentityExpectation<'_>,
    inspect: impl FnMut(u32, u32) -> Result<Option<T>, PlatformError>,
) -> Result<Option<T>, PlatformError> {
    observe_expected_windows_process_with(
        process_id,
        expected,
        5,
        |pid| {
            Ok(super::windows_process::process_entries()?
                .into_iter()
                .find(|p| p.id == pid)
                .map(|p| (p.parent_id, p.executable_name())))
        },
        inspect,
        super::windows_process::process_has_exited,
        || std::thread::sleep(std::time::Duration::from_millis(20)),
    )
}

/// Observes a full Windows process snapshot, optionally requiring a recorded start time.
/// `None` means confirmed absence, a different start time, or a Toolhelp mismatch on
/// `ERROR_ACCESS_DENIED`. Matching metadata alone never supplies a snapshot.
#[cfg(target_os = "windows")]
pub fn observe_expected_process_snapshot(
    process_id: u32,
    expected: ProcessIdentityExpectation<'_>,
    expected_started_at_micros: Option<u64>,
) -> Result<Option<ProcessSnapshot>, PlatformError> {
    observe_expected_windows_process(process_id, expected, |id, parent_id| {
        // A recorded PID can be disproved without trying to read its executable path.
        if let Some(expected) = expected_started_at_micros
            && super::process::process_started_at_micros(id)? != expected
        {
            return Ok(None);
        }
        let snapshot = super::process::windows_process_snapshot(id, parent_id)?;
        Ok(expected_started_at_micros
            .is_none_or(|expected| snapshot.started_at_micros == expected)
            .then_some(snapshot))
    })
}

/// On Windows, uses immutable Toolhelp metadata to prove PID reuse on `ERROR_ACCESS_DENIED`
/// while failing closed if the inaccessible process still matches `expected`.
pub fn observe_expected_process_identity(
    process_id: u32,
    expected: ProcessIdentityExpectation<'_>,
) -> Result<Option<ProcessIdentity>, PlatformError> {
    #[cfg(target_os = "windows")]
    {
        observe_expected_windows_process(process_id, expected, |id, parent_id| {
            Ok(Some(ProcessIdentity {
                id,
                parent_id,
                started_at_micros: super::process::process_started_at_micros(id)?,
            }))
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = expected;
        observe_process_identity(process_id)
    }
}

#[cfg(test)]
#[path = "process_identity_tests.rs"]
mod tests;
