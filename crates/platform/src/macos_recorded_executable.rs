//! Snapshots of macOS processes whose executable was unlinked after exec.
//!
//! When an app update removes a bundle, `proc_pidpath` fails with `ENOENT` for
//! processes still running from it. The exec path in `KERN_PROCARGS2` survives,
//! but XNU copies it from the target's writable user stack, so a same-user
//! process can rewrite it. This module therefore only serves callers that prove
//! the process identity another way; `process_snapshot` never falls back here.
use std::ffi::OsStr;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;

use libproc::libproc::bsd_info::BSDInfo;
use libproc::libproc::proc_pid::pidinfo;
use nix::libc;

use super::{PlatformError, ProcessSnapshot};

/// Returns a snapshot with the recorded exec path only when the kernel reports
/// the executable as unlinked (`ENOENT`) and the PID kept its start time across
/// both reads. The path is the unnormalized one passed to `execve`; a process
/// started through a symlink reports the symlink path, not its target.
pub(super) fn unlinked_process_snapshot(
    process_id: u32,
) -> Result<Option<ProcessSnapshot>, PlatformError> {
    recorded_snapshot(process_id, true)
}

/// Returns the absolute exec path recorded in `KERN_PROCARGS2` while keeping
/// the same start-time stability check against PID reuse.
///
/// Unlike [`unlinked_process_snapshot`], this also covers live macOS processes
/// whose executable bundle was moved or renamed aside (for example Finder
/// Replace moving an older `.app` to Trash), where `proc_pidpath` still
/// succeeds with the displaced path instead of `ENOENT`. Callers MUST prove
/// process identity another way because `KERN_PROCARGS2` is user-writable.
pub(super) fn recorded_executable_path(process_id: u32) -> Result<Option<PathBuf>, PlatformError> {
    Ok(recorded_snapshot(process_id, false)?.map(|snapshot| snapshot.executable))
}

/// Returns the exec path recorded in `KERN_PROCARGS2` for a live macOS process,
/// even if its executable bundle was displaced rather than unlinked. That path
/// lives on the target's writable user stack, so use this only where process
/// identity is proven independently (for example via `active-update-v1.lock`).
pub fn process_recorded_executable_path(process_id: u32) -> Result<PathBuf, PlatformError> {
    recorded_executable_path(process_id)?.ok_or_else(|| {
        PlatformError::NotFound(format!(
            "recorded executable path unavailable for PID {process_id}"
        ))
    })
}

fn recorded_snapshot(
    process_id: u32,
    require_unlinked: bool,
) -> Result<Option<ProcessSnapshot>, PlatformError> {
    let native_id = i32::try_from(process_id)
        .map_err(|_| PlatformError::Invalid(format!("PID {process_id} exceeds i32::MAX")))?;
    let Some(before) = bsd_info(native_id) else {
        return Ok(None);
    };
    if require_unlinked && !executable_unlinked(native_id) {
        return Ok(None);
    }
    let Some(executable) = recorded_exec_path(native_id) else {
        return Ok(None);
    };
    // Reject a PID reused between the reads instead of mixing two instances.
    let started_at = started_at_micros(&before);
    if bsd_info(native_id).is_none_or(|after| started_at_micros(&after) != started_at) {
        return Ok(None);
    }
    Ok(Some(ProcessSnapshot {
        id: before.pbi_pid,
        parent_id: before.pbi_ppid,
        process_group_id: before.pbi_pgid,
        executable,
        started_at_micros: started_at,
    }))
}

fn bsd_info(native_id: i32) -> Option<BSDInfo> {
    pidinfo::<BSDInfo>(native_id, 0).ok()
}

fn started_at_micros(info: &BSDInfo) -> u64 {
    info.pbi_start_tvsec
        .saturating_mul(1_000_000)
        .saturating_add(info.pbi_start_tvusec)
}

fn executable_unlinked(native_id: i32) -> bool {
    let mut buffer = vec![0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: `buffer` holds `buffer.len()` writable bytes.
    let length =
        unsafe { libc::proc_pidpath(native_id, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    length <= 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT)
}

/// Reads the absolute exec path that `KERN_PROCARGS2` recorded at exec time.
fn recorded_exec_path(native_id: i32) -> Option<PathBuf> {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, native_id];
    let mut size: libc::size_t = 0;
    // SAFETY: a null buffer asks sysctl for the required size only.
    let status = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if status != 0 || size <= std::mem::size_of::<libc::c_int>() {
        return None;
    }
    let mut buffer = vec![0_u8; size];
    // SAFETY: `buffer` holds `size` writable bytes and sysctl updates `size`.
    let status = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            mib.len() as libc::c_uint,
            buffer.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if status != 0 {
        return None;
    }
    // Layout: argc (c_int), then the NUL-terminated exec path.
    let args = buffer.get(std::mem::size_of::<libc::c_int>()..size)?;
    let end = args.iter().position(|byte| *byte == 0)?;
    let path = PathBuf::from(OsStr::from_bytes(&args[..end]));
    path.is_absolute().then_some(path)
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};

    use crate::process::ObservedProcessTree;
    use crate::{
        PlatformError, process_snapshot, process_snapshot_with_recorded_executable,
        process_snapshots,
    };

    const TEST: &str = "macos_recorded_executable::tests::only_the_recorded_snapshot_reports_an_unlinked_executable";
    const HELPER: &str = "CODEXHOST_TEST_UNLINKED_EXECUTABLE";
    const READY: &str = "codexhost-unlinked-executable-ready";

    /// Stops the fixture and removes its directory even when a step panics.
    struct UnlinkedFixture {
        child: Option<Child>,
        dir: PathBuf,
    }

    impl Drop for UnlinkedFixture {
        fn drop(&mut self) {
            if let Some(child) = self.child.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// Runs a copy of this test binary as the helper. Its native slice already
    /// carries the linker signature, so it keeps running once the copy is
    /// unlinked; a re-signed platform binary such as `/bin/cat` does not.
    fn spawn_from_copy(dir: &Path) -> UnlinkedFixture {
        std::fs::create_dir_all(dir).expect("create fixture dir");
        let mut fixture = UnlinkedFixture {
            child: None,
            dir: dir.to_path_buf(),
        };
        fixture.dir = dir.canonicalize().expect("canonical fixture dir");
        let executable = fixture.dir.join("helper");
        std::fs::copy(std::env::current_exe().expect("test binary"), &executable)
            .expect("copy fixture executable");
        let child = fixture.child.insert(
            Command::new(&executable)
                .args(["--exact", TEST, "--nocapture", "--test-threads=1"])
                .env(HELPER, "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("spawn fixture"),
        );
        // The marker proves the image finished loading; unlinking it while dyld
        // still maps it kills the process. libtest prints it after its own
        // unterminated "test ... " prefix, so match the line ending.
        let ready = BufReader::new(child.stdout.take().expect("fixture stdout"))
            .lines()
            .map_while(Result::ok)
            .any(|line| line.ends_with(READY));
        assert!(ready, "fixture never reported readiness");
        fixture
    }

    #[test]
    fn only_the_recorded_snapshot_reports_an_unlinked_executable() {
        if std::env::var_os(HELPER).is_some() {
            println!("{READY}");
            std::io::stdout().flush().expect("flush readiness");
            // Stay alive until the parent closes stdin or kills the helper.
            let _ = std::io::stdin().read_to_end(&mut Vec::new());
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "codexhost-unlinked-exe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut fixture = spawn_from_copy(&dir);
        let pid = fixture.child.as_mut().expect("fixture child").id();
        let live = process_snapshot(pid).expect("snapshot fixture");
        assert_eq!(live.executable, fixture.dir.join("helper"));
        let mut tree = ObservedProcessTree::new(live.clone());

        std::fs::remove_file(&live.executable).expect("unlink fixture executable");

        // Verified views agree that the kernel can no longer name the image.
        assert!(matches!(
            process_snapshot(pid),
            Err(PlatformError::NotFound(_))
        ));
        assert!(process_snapshots().unwrap().iter().all(|p| p.id != pid));
        assert!(!tree.root_is_current().expect("check unlinked root"));
        assert!(tree.observe().unwrap().iter().all(|p| p.id != pid));

        let recorded = process_snapshot_with_recorded_executable(pid).expect("recorded snapshot");
        assert_eq!(recorded.executable, live.executable);
        assert_eq!(recorded.started_at_micros, live.started_at_micros);
    }
}
