use std::{error::Error, io, path::Path};

#[cfg(windows)]
pub(super) fn exclusive(from: &Path, to: &Path) -> io::Result<()> {
    use windows::{
        Win32::Storage::FileSystem::{MOVE_FILE_FLAGS, MoveFileExW},
        core::HSTRING,
    };
    // SAFETY: both wide paths live through the call. No copy or replacement flags.
    unsafe { MoveFileExW(&HSTRING::from(from), &HSTRING::from(to), MOVE_FILE_FLAGS(0)) }
        .map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xffff))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn exclusive(from: &Path, to: &Path) -> io::Result<()> {
    use nix::libc;
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: both strings are NUL terminated and outlive the syscall.
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn exclusive(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

fn status(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::AlreadyExists => "exists",
        io::ErrorKind::CrossesDevices => "crossDevice",
        io::ErrorKind::Unsupported => "unsupported",
        #[cfg(windows)]
        _ if matches!(error.raw_os_error(), Some(1 | 50 | 120)) => "unsupported",
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        _ if matches!(
            error.raw_os_error(),
            Some(nix::libc::EINVAL | nix::libc::ENOSYS | nix::libc::ENOTSUP)
        ) =>
        {
            "unsupported"
        }
        _ => "failed",
    }
}

pub fn computer_files(args: &[String]) -> Result<(), Box<dyn Error>> {
    if let [op, from, to] = args
        && op == "move-exclusive"
    {
        let (from, to) = (Path::new(from), Path::new(to));
        if !from.is_absolute() || !to.is_absolute() || !from.symlink_metadata()?.is_file() {
            return Err("Expected an absolute regular-file source and absolute destination".into());
        }
        return exclusive(from, to).map_err(|err| {
            eprintln!(
                "computer-files:{}:{}",
                status(&err),
                err.raw_os_error().unwrap_or_default()
            );
            err.into()
        });
    }
    #[cfg(windows)]
    return crate::computer_files::windows_command(args);
    #[cfg(not(windows))]
    Err("Unknown computer storage operation".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn exclusive_move_preserves_existing_destination() -> io::Result<()> {
        let dir = std::env::temp_dir().join(format!("codexhost-move-{}", std::process::id()));
        fs::create_dir(&dir)?;
        struct Cleanup<'a>(&'a Path);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(self.0);
            }
        }
        let _cleanup = Cleanup(&dir);
        let from = dir.join("源 file");
        let to = dir.join("目标");
        fs::write(&from, b"one")?;
        exclusive(&from, &to)?;
        assert!(!from.exists());
        fs::write(&from, b"two")?;
        assert_eq!(status(&exclusive(&from, &to).unwrap_err()), "exists");
        assert_eq!(fs::read(to)?, b"one");
        assert_eq!(fs::read(from)?, b"two");
        Ok(())
    }
}
