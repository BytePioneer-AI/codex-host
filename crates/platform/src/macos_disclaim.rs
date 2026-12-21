//! In-place macOS TCC responsibility disclaim via `posix_spawn` + `POSIX_SPAWN_SETEXEC`.
//!
//! Replacing the current process image in place keeps PID, PPID, PGID, stdio, exit
//! status, and signal semantics identical to a direct `spawn`, while asking macOS to
//! attribute subsequent TCC permission requests from the replaced process and its
//! descendants to the executed binary instead of an ancestor such as `codexhost-updater`
//! or `codexhost`.
use std::ffi::{CStr, CString, OsStr, OsString};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::ptr;
use std::sync::OnceLock;

use nix::libc;

type SetDisclaimFn = unsafe extern "C" fn(*mut libc::posix_spawnattr_t, libc::c_int) -> libc::c_int;
type GetResponsiblePidFn = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;

unsafe extern "C" {
    fn _NSGetEnviron() -> *mut *mut *mut libc::c_char;
}

struct SpawnAttrGuard {
    attr: libc::posix_spawnattr_t,
}

impl SpawnAttrGuard {
    fn new() -> io::Result<Self> {
        let mut attr: libc::posix_spawnattr_t = ptr::null_mut();
        // SAFETY: `attr` is valid writable storage for `posix_spawnattr_init`.
        let rc = unsafe { libc::posix_spawnattr_init(&mut attr) };
        if rc != 0 {
            return Err(io::Error::from_raw_os_error(rc));
        }
        Ok(Self { attr })
    }

    fn set_exec(&mut self) -> io::Result<()> {
        // SAFETY: `self.attr` was initialized by `posix_spawnattr_init`.
        let rc = unsafe {
            libc::posix_spawnattr_setflags(
                &mut self.attr,
                libc::POSIX_SPAWN_SETEXEC as libc::c_short,
            )
        };
        if rc != 0 {
            return Err(io::Error::from_raw_os_error(rc));
        }
        Ok(())
    }

    fn as_mut_ptr(&mut self) -> *mut libc::posix_spawnattr_t {
        &mut self.attr
    }

    fn as_ptr(&self) -> *const libc::posix_spawnattr_t {
        &self.attr
    }
}

impl Drop for SpawnAttrGuard {
    fn drop(&mut self) {
        // SAFETY: `self.attr` was successfully initialized and has not yet been destroyed.
        unsafe {
            libc::posix_spawnattr_destroy(&mut self.attr);
        }
    }
}

fn resolve_setdisclaim() -> Option<SetDisclaimFn> {
    static SYMBOL: OnceLock<Option<SetDisclaimFn>> = OnceLock::new();
    *SYMBOL.get_or_init(|| {
        // SAFETY: `dlsym` with `RTLD_DEFAULT` and a NUL-terminated static symbol name is safe;
        // if present, Darwin's libquarantine exports `int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *, int)`.
        let ptr = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                c"responsibility_spawnattrs_setdisclaim".as_ptr(),
            )
        };
        if ptr.is_null() {
            None
        } else {
            // SAFETY: non-null symbol pointer matches the Darwin private API signature.
            Some(unsafe { std::mem::transmute::<*mut libc::c_void, SetDisclaimFn>(ptr) })
        }
    })
}

fn resolve_get_responsible_pid() -> Option<GetResponsiblePidFn> {
    static SYMBOL: OnceLock<Option<GetResponsiblePidFn>> = OnceLock::new();
    *SYMBOL.get_or_init(|| {
        // SAFETY: `dlsym` with `RTLD_DEFAULT` and a NUL-terminated static symbol name is safe;
        // if present, Darwin's libquarantine exports `pid_t responsibility_get_pid_responsible_for_pid(pid_t)`.
        let ptr = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                c"responsibility_get_pid_responsible_for_pid".as_ptr(),
            )
        };
        if ptr.is_null() {
            None
        } else {
            // SAFETY: non-null symbol pointer matches the Darwin private API signature.
            Some(unsafe { std::mem::transmute::<*mut libc::c_void, GetResponsiblePidFn>(ptr) })
        }
    })
}

/// Returns the PID macOS TCC considers responsible for `pid`, or `None` when the
/// private Darwin symbol is unavailable or reports no responsible process.
#[must_use]
pub fn responsible_pid(pid: u32) -> Option<u32> {
    let native_pid = libc::pid_t::try_from(pid).ok()?;
    if native_pid <= 0 {
        return None;
    }
    let query = resolve_get_responsible_pid()?;
    // SAFETY: `query` is the resolved `responsibility_get_pid_responsible_for_pid` symbol.
    let responsible = unsafe { query(native_pid) };
    u32::try_from(responsible).ok().filter(|id| *id > 0)
}

fn os_str_to_cstring(value: &OsStr, label: &str) -> io::Result<CString> {
    CString::new(value.as_bytes()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{label} contains an interior NUL byte"),
        )
    })
}

fn build_argv(program: &Path, args: &[OsString]) -> io::Result<(CString, Vec<CString>)> {
    let program_cstr = os_str_to_cstring(program.as_os_str(), "program path")?;
    let mut argv = Vec::with_capacity(args.len() + 1);
    argv.push(program_cstr.clone());
    for arg in args {
        argv.push(os_str_to_cstring(arg.as_os_str(), "argument")?);
    }
    Ok((program_cstr, argv))
}

#[cfg(test)]
fn build_envp(environment: &[(OsString, OsString)]) -> io::Result<Vec<CString>> {
    let mut entries = Vec::with_capacity(environment.len());
    for (key, value) in environment {
        let key_bytes = key.as_bytes();
        let value_bytes = value.as_bytes();
        if key_bytes.is_empty() || key_bytes.contains(&b'=') || key_bytes.contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "environment variable name is empty or contains '=' or NUL",
            ));
        }
        if value_bytes.contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "environment variable value contains an interior NUL byte",
            ));
        }
        let mut combined = Vec::with_capacity(key_bytes.len() + 1 + value_bytes.len());
        combined.extend_from_slice(key_bytes);
        combined.push(b'=');
        combined.extend_from_slice(value_bytes);
        entries.push(CString::new(combined).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "environment entry contains an interior NUL byte",
            )
        })?);
    }
    Ok(entries)
}

fn cstring_ptrs(items: &[CString]) -> Vec<*mut libc::c_char> {
    let mut ptrs = Vec::with_capacity(items.len() + 1);
    for item in items {
        ptrs.push(item.as_ptr().cast_mut());
    }
    ptrs.push(ptr::null_mut());
    ptrs
}

fn current_environ_ptr() -> Option<*const *mut libc::c_char> {
    // SAFETY: `_NSGetEnviron` returns a pointer to the process's `environ` pointer on macOS.
    let environ_slot = unsafe { _NSGetEnviron() };
    if environ_slot.is_null() {
        return None;
    }
    // SAFETY: `environ_slot` is non-null.
    let envp = unsafe { *environ_slot };
    (!envp.is_null()).then_some(envp.cast_const())
}

fn exec_plain(
    program: &CStr,
    argv_ptrs: &[*mut libc::c_char],
    envp_ptr: *const *mut libc::c_char,
) -> io::Error {
    // SAFETY: `program`, `argv_ptrs`, and `envp_ptr` are valid NUL-terminated pointers
    // whose backing storage outlives the `execve` call.
    unsafe {
        libc::execve(program.as_ptr(), argv_ptrs.as_ptr().cast(), envp_ptr.cast());
    }
    io::Error::last_os_error()
}

fn exec_disclaimed_with_envp(
    program: &Path,
    args: &[OsString],
    env_storage: Option<&[CString]>,
    setdisclaim: Option<SetDisclaimFn>,
) -> io::Error {
    if !program.is_absolute() {
        return io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("program path must be absolute: {}", program.display()),
        );
    }

    let (program_cstr, argv_storage) = match build_argv(program, args) {
        Ok(built) => built,
        Err(error) => return error,
    };
    let argv_ptrs = cstring_ptrs(&argv_storage);

    let env_ptrs = env_storage.map(cstring_ptrs);
    let empty_env: [*mut libc::c_char; 1] = [ptr::null_mut()];
    let envp_ptr = env_ptrs
        .as_deref()
        .map(<[*mut libc::c_char]>::as_ptr)
        .or_else(current_environ_ptr)
        .unwrap_or(empty_env.as_ptr());

    let Some(setdisclaim) = setdisclaim else {
        return exec_plain(&program_cstr, &argv_ptrs, envp_ptr);
    };

    let mut attr = match SpawnAttrGuard::new() {
        Ok(attr) => attr,
        Err(error) => return error,
    };
    if let Err(error) = attr.set_exec() {
        return error;
    }

    // SAFETY: `attr` is initialized and `setdisclaim` was dynamically resolved.
    let disclaim_rc = unsafe { setdisclaim(attr.as_mut_ptr(), 1) };
    if disclaim_rc != 0 {
        drop(attr);
        return exec_plain(&program_cstr, &argv_ptrs, envp_ptr);
    }

    // SAFETY: `program_cstr`, `attr`, `argv_ptrs`, and `envp_ptr` remain valid across the
    // `posix_spawn` call. With `POSIX_SPAWN_SETEXEC`, success replaces the process image
    // and never returns; failure returns the positive errno value directly without running
    // the target program.
    let rc = unsafe {
        libc::posix_spawn(
            ptr::null_mut(),
            program_cstr.as_ptr(),
            ptr::null(),
            attr.as_ptr(),
            argv_ptrs.as_ptr(),
            envp_ptr.cast_mut(),
        )
    };
    drop(attr);
    if rc > 0 {
        io::Error::from_raw_os_error(rc)
    } else {
        io::Error::last_os_error()
    }
}

/// Replaces the current process in place with `program` (which must be an absolute path)
/// and `args`, disclaiming TCC responsibility from the parent process.
///
/// Never returns on success. If `responsibility_spawnattrs_setdisclaim` is unavailable or
/// returns a non-zero status, falls back to plain `execve` without running `program` twice.
pub fn exec_disclaimed_absolute(program: &Path, args: &[OsString]) -> io::Error {
    exec_disclaimed_with_envp(program, args, None, resolve_setdisclaim())
}

#[cfg(test)]
fn exec_disclaimed_absolute_with_env(
    program: &Path,
    args: &[OsString],
    environment: &[(OsString, OsString)],
) -> io::Error {
    let env_storage = match build_envp(environment) {
        Ok(built) => built,
        Err(error) => return error,
    };
    exec_disclaimed_with_envp(program, args, Some(&env_storage), resolve_setdisclaim())
}

#[cfg(test)]
mod tests {
    use std::ffi::{OsStr, OsString};
    use std::fs;
    use std::io::{self, BufRead, BufReader, Write};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::ExitStatusExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::thread;
    use std::time::{Duration, Instant};

    use nix::libc;

    use super::{
        exec_disclaimed_absolute, exec_disclaimed_absolute_with_env, exec_disclaimed_with_envp,
        responsible_pid,
    };
    use crate::{configure_detached_service_command, temporary_directory};

    const ROLE_ENV: &str = "CODEXHOST_TEST_DISCLAIM_ROLE";
    const PARENT_RESP_ENV: &str = "CODEXHOST_TEST_DISCLAIM_PARENT_RESP";
    const DIR_ENV: &str = "CODEXHOST_TEST_DISCLAIM_DIR";
    const TEST_PREFIX: &str = "macos_disclaim::tests::";

    fn spawn_disclaimed_root(test_name: &str, role: &str) -> std::process::Output {
        let exe = std::env::current_exe().expect("current test executable");
        let helper_args = vec![
            OsString::from("--exact"),
            OsString::from(format!("{TEST_PREFIX}{test_name}")),
            OsString::from("--nocapture"),
        ];
        Command::new(&exe)
            .args(&helper_args)
            .env(ROLE_ENV, "bootstrap_root")
            .env("CODEXHOST_TEST_DISCLAIM_NEXT_ROLE", role)
            .stdin(Stdio::null())
            .output()
            .expect("spawn bootstrap root")
    }

    fn current_ids() -> (u32, u32, u32, Option<u32>) {
        let pid = std::process::id();
        // SAFETY: `getppid` and `getpgrp` have no preconditions.
        let ppid = unsafe { libc::getppid() } as u32;
        let pgid = unsafe { libc::getpgrp() } as u32;
        let resp = responsible_pid(pid);
        (pid, ppid, pgid, resp)
    }

    fn wait_for_file(path: &Path, timeout: Duration) -> String {
        let deadline = Instant::now() + timeout;
        loop {
            if let Ok(content) = fs::read_to_string(path)
                && !content.is_empty()
            {
                return content;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {}",
                path.display()
            );
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn setexec_disclaim_resets_responsible_pid_and_preserves_process_identity_and_grandchild() {
        let role = std::env::var(ROLE_ENV).ok();
        let exe = std::env::current_exe().expect("current test executable");
        let self_args = || {
            vec![
                OsString::from("--exact"),
                OsString::from(format!(
                    "{TEST_PREFIX}setexec_disclaim_resets_responsible_pid_and_preserves_process_identity_and_grandchild"
                )),
                OsString::from("--nocapture"),
            ]
        };

        match role.as_deref() {
            Some("bootstrap_root") => {
                let next = std::env::var("CODEXHOST_TEST_DISCLAIM_NEXT_ROLE").unwrap();
                let mut env: Vec<(OsString, OsString)> =
                    std::env::vars_os().filter(|(k, _)| k != ROLE_ENV).collect();
                env.push((OsString::from(ROLE_ENV), OsString::from(next)));
                let err = exec_disclaimed_absolute_with_env(&exe, &self_args(), &env);
                panic!("bootstrap_root exec failed: {err}");
            }
            Some("parent_a") => {
                let (a_pid, _, a_pgid, a_resp) = current_ids();
                assert_eq!(a_resp, Some(a_pid), "root A must be responsible for itself");
                let output = Command::new(&exe)
                    .args(self_args())
                    .env(ROLE_ENV, "child_b")
                    .env(PARENT_RESP_ENV, a_pid.to_string())
                    .output()
                    .expect("spawn child B");
                assert_eq!(output.status.code(), Some(42));
                let stdout = String::from_utf8_lossy(&output.stdout);
                let lines: Vec<&str> = stdout
                    .lines()
                    .filter(|line| line.starts_with("PROBE "))
                    .collect();
                assert_eq!(
                    lines.len(),
                    3,
                    "expected B, C, D probe lines; got:\n{stdout}"
                );

                let parse = |line: &str| -> (String, u32, u32, u32, u32) {
                    let parts: Vec<&str> = line.split_whitespace().collect();
                    (
                        parts[1].to_owned(),
                        parts[2].parse().unwrap(),
                        parts[3].parse().unwrap(),
                        parts[4].parse().unwrap(),
                        parts[5].parse().unwrap(),
                    )
                };
                let (b_tag, b_pid, b_ppid, b_pgid, b_resp) = parse(lines[0]);
                let (c_tag, c_pid, c_ppid, c_pgid, c_resp) = parse(lines[1]);
                let (d_tag, d_pid, d_ppid, d_pgid, d_resp) = parse(lines[2]);

                assert_eq!(b_tag, "B");
                assert_eq!(c_tag, "C");
                assert_eq!(d_tag, "D");

                assert_eq!(b_ppid, a_pid);
                assert_eq!(b_pgid, a_pgid);
                assert_eq!(
                    b_resp, a_pid,
                    "before SETEXEC, B must inherit A as responsible"
                );

                assert_eq!(c_pid, b_pid, "SETEXEC must keep PID unchanged");
                assert_eq!(c_ppid, a_pid, "SETEXEC must keep PPID unchanged");
                assert_eq!(c_pgid, b_pgid, "SETEXEC must keep PGID unchanged");
                assert_eq!(
                    c_resp, c_pid,
                    "SETEXEC + disclaim must reset responsible_pid to C"
                );

                assert_eq!(d_ppid, c_pid);
                assert_eq!(d_pgid, c_pgid);
                assert_ne!(d_pid, c_pid);
                assert_eq!(d_resp, c_pid, "grandchild D must inherit C as responsible");
                return;
            }
            Some("child_b") => {
                let (pid, ppid, pgid, resp) = current_ids();
                println!("PROBE B {pid} {ppid} {pgid} {}", resp.unwrap_or(0));
                io::stdout().flush().unwrap();
                let mut env: Vec<(OsString, OsString)> =
                    std::env::vars_os().filter(|(k, _)| k != ROLE_ENV).collect();
                env.push((OsString::from(ROLE_ENV), OsString::from("child_c")));
                let err = exec_disclaimed_absolute_with_env(&exe, &self_args(), &env);
                panic!("child_b exec_disclaimed failed: {err}");
            }
            Some("child_c") => {
                let (pid, ppid, pgid, resp) = current_ids();
                println!("PROBE C {pid} {ppid} {pgid} {}", resp.unwrap_or(0));
                io::stdout().flush().unwrap();
                let status = Command::new(&exe)
                    .args(self_args())
                    .env(ROLE_ENV, "grandchild_d")
                    .status()
                    .expect("spawn grandchild D");
                std::process::exit(status.code().unwrap_or(1));
            }
            Some("grandchild_d") => {
                let (pid, ppid, pgid, resp) = current_ids();
                println!("PROBE D {pid} {ppid} {pgid} {}", resp.unwrap_or(0));
                io::stdout().flush().unwrap();
                std::process::exit(42);
            }
            _ => {}
        }

        let output = spawn_disclaimed_root(
            "setexec_disclaim_resets_responsible_pid_and_preserves_process_identity_and_grandchild",
            "parent_a",
        );
        assert!(
            output.status.success(),
            "parent_a failed: stdout={}\nstderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn setexec_disclaim_preserves_stdio_eof_exit_code_and_signal_termination() {
        let role = std::env::var(ROLE_ENV).ok();
        let exe = std::env::current_exe().expect("current test executable");
        let self_args = || {
            vec![
                OsString::from("--exact"),
                OsString::from(format!(
                    "{TEST_PREFIX}setexec_disclaim_preserves_stdio_eof_exit_code_and_signal_termination"
                )),
                OsString::from("--nocapture"),
            ]
        };

        match role.as_deref() {
            Some("stdio_exec") => {
                let err = exec_disclaimed_absolute(
                    Path::new("/bin/sh"),
                    &[
                        OsString::from("-c"),
                        OsString::from(
                            "body=$(cat); printf 'OUT:%s' \"$body\"; printf 'ERR:%s' \"$body\" >&2; exit 23",
                        ),
                    ],
                );
                panic!("stdio_exec failed: {err}");
            }
            Some("signal_exec") => {
                let err = exec_disclaimed_absolute(
                    Path::new("/bin/sh"),
                    &[
                        OsString::from("-c"),
                        OsString::from("printf 'READY\\n'; exec /bin/sleep 30"),
                    ],
                );
                panic!("signal_exec failed: {err}");
            }
            _ => {}
        }

        // Verify stdin, stdout, stderr, EOF, and non-zero exit code.
        let mut child = Command::new(&exe)
            .args(self_args())
            .env(ROLE_ENV, "stdio_exec")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn stdio child");
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"hello-eof")
            .expect("write stdin");
        let output = child.wait_with_output().expect("wait stdio child");
        assert_eq!(output.status.code(), Some(23));
        assert!(
            String::from_utf8_lossy(&output.stdout).ends_with("OUT:hello-eof"),
            "unexpected stdout: {:?}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert_eq!(String::from_utf8_lossy(&output.stderr), "ERR:hello-eof");

        // Verify signal termination reaches the replaced process directly after READY handshake.
        let mut sleeper = Command::new(&exe)
            .args(self_args())
            .env(ROLE_ENV, "signal_exec")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn signal child");
        let stdout = sleeper.stdout.take().expect("signal child stdout");
        let ready = BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
            .any(|line| line.ends_with("READY"));
        assert!(ready, "signal_exec never emitted READY");
        // SAFETY: `sleeper.id()` is a live child owned by this test.
        unsafe {
            libc::kill(sleeper.id() as libc::pid_t, libc::SIGTERM);
        }
        let status = sleeper.wait().expect("wait signal child");
        assert_eq!(status.signal(), Some(libc::SIGTERM));
    }

    #[test]
    fn rejects_relative_and_non_executable_targets_and_falls_back_when_symbol_missing() {
        let relative_err = exec_disclaimed_absolute(Path::new("bin/echo"), &[]);
        assert_eq!(relative_err.kind(), io::ErrorKind::InvalidInput);

        let missing_err =
            exec_disclaimed_absolute(Path::new("/definitely/missing/codexhost-target"), &[]);
        assert_eq!(missing_err.kind(), io::ErrorKind::NotFound);

        let dir = temporary_directory("codexhost-disclaim-nonexec");
        let non_exec = dir.join("not-executable");
        fs::write(&non_exec, b"#!/bin/sh\nexit 0\n").expect("write non-exec file");
        fs::set_permissions(&non_exec, fs::Permissions::from_mode(0o600)).expect("chmod 0600");
        let perm_err = exec_disclaimed_absolute(&non_exec, &[]);
        assert_eq!(perm_err.kind(), io::ErrorKind::PermissionDenied);
        fs::remove_dir_all(&dir).expect("remove non-exec temp dir");

        let role = std::env::var(ROLE_ENV).ok();
        let exe = std::env::current_exe().expect("current test executable");
        let self_args = || {
            vec![
                OsString::from("--exact"),
                OsString::from(format!(
                    "{TEST_PREFIX}rejects_relative_and_non_executable_targets_and_falls_back_when_symbol_missing"
                )),
                OsString::from("--nocapture"),
            ]
        };
        if role.as_deref() == Some("fallback_missing_symbol") {
            let err = exec_disclaimed_with_envp(
                Path::new("/bin/sh"),
                &[
                    OsString::from("-c"),
                    OsString::from("printf FALLBACK_OK; exit 17"),
                ],
                None,
                None,
            );
            panic!("fallback_missing_symbol failed: {err}");
        }
        if role.as_deref() == Some("fallback_nonzero_disclaim") {
            unsafe extern "C" fn failing_disclaim(
                _attr: *mut libc::posix_spawnattr_t,
                _disclaim: libc::c_int,
            ) -> libc::c_int {
                libc::ENOTSUP
            }
            let err = exec_disclaimed_with_envp(
                Path::new("/bin/sh"),
                &[
                    OsString::from("-c"),
                    OsString::from("printf NONZERO_OK; exit 19"),
                ],
                None,
                Some(failing_disclaim),
            );
            panic!("fallback_nonzero_disclaim failed: {err}");
        }
        for (mode, expected_out, expected_code) in [
            ("fallback_missing_symbol", "FALLBACK_OK", 17),
            ("fallback_nonzero_disclaim", "NONZERO_OK", 19),
        ] {
            let out = Command::new(&exe)
                .args(self_args())
                .env(ROLE_ENV, mode)
                .output()
                .expect("spawn fallback child");
            assert_eq!(out.status.code(), Some(expected_code));
            assert!(
                String::from_utf8_lossy(&out.stdout).ends_with(expected_out),
                "unexpected fallback stdout: {:?}",
                String::from_utf8_lossy(&out.stdout)
            );
        }
    }

    #[test]
    fn preserves_non_utf8_arguments() {
        let role = std::env::var(ROLE_ENV).ok();
        let exe = std::env::current_exe().expect("current test executable");
        let self_args = || {
            vec![
                OsString::from("--exact"),
                OsString::from(format!("{TEST_PREFIX}preserves_non_utf8_arguments")),
                OsString::from("--nocapture"),
            ]
        };

        if role.as_deref() == Some("non_utf8_exec") {
            let raw = OsStr::from_bytes(b"arg-\xff-\xfe-end").to_os_string();
            let err = exec_disclaimed_absolute(
                Path::new("/bin/sh"),
                &[
                    OsString::from("-c"),
                    OsString::from("printf '%s' \"$1\""),
                    OsString::from("--"),
                    raw,
                ],
            );
            panic!("non_utf8_exec failed: {err}");
        }

        let raw_out = Command::new(&exe)
            .args(self_args())
            .env(ROLE_ENV, "non_utf8_exec")
            .output()
            .expect("spawn non-utf8 child");
        assert!(raw_out.status.success());
        assert!(
            raw_out.stdout.ends_with(b"arg-\xff-\xfe-end"),
            "non-UTF-8 bytes were not preserved: {:?}",
            raw_out.stdout
        );
    }

    #[test]
    fn detached_disclaimed_supervisor_keeps_grandchild_attribution_after_short_lived_parent_exits()
    {
        let role = std::env::var(ROLE_ENV).ok();
        let exe = std::env::current_exe().expect("current test executable");
        let self_args = || {
            vec![
                OsString::from("--exact"),
                OsString::from(format!(
                    "{TEST_PREFIX}detached_disclaimed_supervisor_keeps_grandchild_attribution_after_short_lived_parent_exits"
                )),
                OsString::from("--nocapture"),
            ]
        };

        match role.as_deref() {
            Some("bootstrap_root") => {
                let next = std::env::var("CODEXHOST_TEST_DISCLAIM_NEXT_ROLE").unwrap();
                let mut env: Vec<(OsString, OsString)> =
                    std::env::vars_os().filter(|(k, _)| k != ROLE_ENV).collect();
                env.push((OsString::from(ROLE_ENV), OsString::from(next)));
                let err = exec_disclaimed_absolute_with_env(&exe, &self_args(), &env);
                panic!("bootstrap_root exec failed: {err}");
            }
            Some("updater_root") => {
                let (updater_pid, _, _, updater_resp) = current_ids();
                assert_eq!(updater_resp, Some(updater_pid));
                let dir = temporary_directory("codexhost-disclaim-detached");
                let status = Command::new(&exe)
                    .args(self_args())
                    .env(ROLE_ENV, "recovery_entry")
                    .env(DIR_ENV, &dir)
                    .status()
                    .expect("spawn recovery_entry");
                assert!(status.success(), "recovery_entry failed: {status}");

                // Recovery has exited and been reaped; release the grandchild to record its attribution.
                fs::write(dir.join("recovery-exited"), "1").expect("signal recovery-exited");
                let supervisor_info =
                    wait_for_file(&dir.join("supervisor.txt"), Duration::from_secs(5));
                let grandchild_info =
                    wait_for_file(&dir.join("grandchild.txt"), Duration::from_secs(5));
                let recovery_info =
                    wait_for_file(&dir.join("recovery.txt"), Duration::from_secs(5));
                let _ = wait_for_file(&dir.join("supervisor-done"), Duration::from_secs(5));
                fs::remove_dir_all(&dir).expect("remove detached disclaim test dir");

                let recovery_pid: u32 = recovery_info.trim().parse().unwrap();
                let sup_parts: Vec<u32> = supervisor_info
                    .split_whitespace()
                    .map(|part| part.parse().unwrap())
                    .collect();
                let (sup_pid, sup_resp) = (sup_parts[0], sup_parts[1]);
                let gc_parts: Vec<u32> = grandchild_info
                    .split_whitespace()
                    .map(|part| part.parse().unwrap())
                    .collect();
                let (gc_pid, gc_ppid, gc_resp) = (gc_parts[0], gc_parts[1], gc_parts[2]);

                assert_ne!(sup_pid, updater_pid);
                assert_ne!(sup_pid, recovery_pid);
                assert_eq!(
                    sup_resp, sup_pid,
                    "detached supervisor must be responsible for itself"
                );
                assert_eq!(gc_ppid, sup_pid);
                assert_ne!(gc_pid, sup_pid);
                assert_eq!(
                    gc_resp, sup_pid,
                    "after short-lived recovery exits, grandchild must remain attributed to supervisor (not updater {updater_pid}, recovery {recovery_pid}, or itself {gc_pid})"
                );
                return;
            }
            Some("recovery_entry") => {
                let mut env: Vec<(OsString, OsString)> =
                    std::env::vars_os().filter(|(k, _)| k != ROLE_ENV).collect();
                env.push((
                    OsString::from(ROLE_ENV),
                    OsString::from("recovery_disclaimed"),
                ));
                let err = exec_disclaimed_absolute_with_env(&exe, &self_args(), &env);
                panic!("recovery_entry exec failed: {err}");
            }
            Some("recovery_disclaimed") => {
                let dir = PathBuf::from(std::env::var_os(DIR_ENV).unwrap());
                fs::write(
                    dir.join("recovery.txt"),
                    format!("{}\n", std::process::id()),
                )
                .unwrap();
                let mut command = Command::new(&exe);
                command
                    .args(self_args())
                    .env(ROLE_ENV, "supervisor_entry")
                    .env(DIR_ENV, &dir)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                configure_detached_service_command(&mut command).expect("detach supervisor");
                #[allow(clippy::zombie_processes)]
                let _supervisor = command.spawn().expect("spawn detached supervisor");
                // Wait until grandchild has spawned, then exit while supervisor + grandchild stay alive.
                let _ = wait_for_file(&dir.join("grandchild-started"), Duration::from_secs(5));
                return;
            }
            Some("supervisor_entry") => {
                let mut env: Vec<(OsString, OsString)> =
                    std::env::vars_os().filter(|(k, _)| k != ROLE_ENV).collect();
                env.push((
                    OsString::from(ROLE_ENV),
                    OsString::from("supervisor_disclaimed"),
                ));
                let err = exec_disclaimed_absolute_with_env(&exe, &self_args(), &env);
                panic!("supervisor_entry exec failed: {err}");
            }
            Some("supervisor_disclaimed") => {
                let dir = PathBuf::from(std::env::var_os(DIR_ENV).unwrap());
                let (pid, _, _, resp) = current_ids();
                fs::write(
                    dir.join("supervisor.txt"),
                    format!("{pid} {}\n", resp.unwrap_or(0)),
                )
                .unwrap();
                let status = Command::new(&exe)
                    .args(self_args())
                    .env(ROLE_ENV, "grandchild")
                    .env(DIR_ENV, &dir)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .expect("spawn grandchild");
                assert!(status.success());
                fs::write(dir.join("supervisor-done"), "1").unwrap();
                return;
            }
            Some("grandchild") => {
                let dir = PathBuf::from(std::env::var_os(DIR_ENV).unwrap());
                fs::write(dir.join("grandchild-started"), "1").unwrap();
                let _ = wait_for_file(&dir.join("recovery-exited"), Duration::from_secs(5));
                let (pid, ppid, _, resp) = current_ids();
                fs::write(
                    dir.join("grandchild.txt"),
                    format!("{pid} {ppid} {}\n", resp.unwrap_or(0)),
                )
                .unwrap();
                return;
            }
            _ => {}
        }

        let output = spawn_disclaimed_root(
            "detached_disclaimed_supervisor_keeps_grandchild_attribution_after_short_lived_parent_exits",
            "updater_root",
        );
        assert!(
            output.status.success(),
            "updater_root failed: stdout={}\nstderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
