//! Stop the services using the installation being replaced.
use std::error::Error;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use codexhost_platform::{
    configure_background_command, process_snapshot, terminate_process_group_instance,
};

use crate::request::UpdateRequest;

pub(crate) const STOP_TIMEOUT: Duration = Duration::from_secs(60);
const STOP_POLL: Duration = Duration::from_millis(25);
const MAX_CAPTURE_BYTES: u64 = 64 * 1024;
const MAX_TIMEOUT_DETAIL_CHARS: usize = 300;

static NEXT_CAPTURE_ID: AtomicU64 = AtomicU64::new(0);

struct TempOutputFile {
    path: PathBuf,
    file: File,
}

impl TempOutputFile {
    fn create(directory: &Path, label: &str) -> io::Result<Self> {
        let base = if directory.is_dir() {
            directory.to_path_buf()
        } else {
            std::env::temp_dir()
        };
        let path = base.join(format!(
            ".stop-for-update-{label}-{}-{}.tmp",
            std::process::id(),
            NEXT_CAPTURE_ID.fetch_add(1, Ordering::Relaxed),
        ));
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&path)?;
        Ok(Self { path, file })
    }

    fn read_lossy(&mut self) -> String {
        if self.file.seek(SeekFrom::Start(0)).is_err() {
            return String::new();
        }
        let mut bytes = Vec::new();
        let _ = (&self.file).take(MAX_CAPTURE_BYTES).read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

impl Drop for TempOutputFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn format_timeout(timeout: Duration) -> String {
    if timeout.as_secs() > 0 && timeout.subsec_millis() == 0 {
        format!("{}s", timeout.as_secs())
    } else {
        format!("{}ms", timeout.as_millis())
    }
}

fn summarize_timeout_output(stdout: &str, stderr: &str) -> String {
    let mut parts = Vec::new();
    for text in [stderr, stdout] {
        let compact = text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join(" | ");
        if !compact.is_empty() {
            parts.push(compact);
        }
    }
    let combined = parts.join(" | ");
    if combined.chars().count() <= MAX_TIMEOUT_DETAIL_CHARS {
        combined
    } else {
        let truncated: String = combined.chars().take(MAX_TIMEOUT_DETAIL_CHARS).collect();
        format!("{truncated}...")
    }
}

fn stop_command(request: &UpdateRequest) -> Command {
    let mut command = Command::new(request.installation.launcher_path());
    command
        .arg("stop-for-update")
        .arg("--node")
        .arg(request.installation.node_path());
    if let Some(data) = &request.data_directory {
        command
            .arg("--data")
            .arg(data)
            .env("CODEXHOST_DATA_DIR", data);
    }
    configure_background_command(&mut command);
    command
}

fn run_stop_command(
    mut command: Command,
    capture_dir: &Path,
    timeout: Duration,
) -> Result<Option<String>, Box<dyn Error>> {
    #[cfg(unix)]
    command.process_group(0);

    let mut stdout_capture = TempOutputFile::create(capture_dir, "stdout")?;
    let mut stderr_capture = TempOutputFile::create(capture_dir, "stderr")?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_capture.file.try_clone()?))
        .stderr(Stdio::from(stderr_capture.file.try_clone()?));

    let mut child = command.spawn()?;
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if started.elapsed() >= timeout {
            break None;
        }
        thread::sleep(STOP_POLL.min(timeout.saturating_sub(started.elapsed())));
    };

    let Some(status) = status else {
        if let Ok(snapshot) = process_snapshot(child.id()) {
            let _ = terminate_process_group_instance(&snapshot, true);
        }
        let _ = child.kill();
        let _ = child.wait();
        let stdout = stdout_capture.read_lossy();
        let stderr = stderr_capture.read_lossy();
        if !stdout.trim().is_empty() {
            eprintln!("codexhost updater: stop-for-update stdout before timeout:\n{stdout}");
        }
        if !stderr.trim().is_empty() {
            eprintln!("codexhost updater: stop-for-update stderr before timeout:\n{stderr}");
        }
        let detail = summarize_timeout_output(&stdout, &stderr);
        let window = format_timeout(timeout);
        if detail.is_empty() {
            return Err(format!("pre-update service shutdown timed out after {window}").into());
        }
        return Err(
            format!("pre-update service shutdown timed out after {window}: {detail}").into(),
        );
    };

    let stdout = stdout_capture.read_lossy();
    let stderr = stderr_capture.read_lossy();
    if !status.success() {
        if !stdout.trim().is_empty() {
            eprintln!("codexhost updater: stop-for-update stdout:\n{stdout}");
        }
        if !stderr.trim().is_empty() {
            eprintln!("codexhost updater: stop-for-update stderr:\n{stderr}");
        }
        return Err(
            format!("pre-update service shutdown failed ({status}): {stdout}{stderr}").into(),
        );
    }
    Ok((!stdout.is_empty()).then_some(stdout))
}

pub(crate) fn stop_with_timeout(
    request: &UpdateRequest,
    timeout: Duration,
) -> Result<Option<String>, Box<dyn Error>> {
    let capture_dir = request
        .status_path
        .parent()
        .unwrap_or_else(|| Path::new(""));
    run_stop_command(stop_command(request), capture_dir, timeout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::env;

    #[test]
    fn locates_the_old_launcher_and_node_from_each_existing_installation_request() {
        let root = std::env::temp_dir().join("codexhost-update-command");
        let executable = format!("codexhost{}", env::consts::EXE_SUFFIX);
        for (installation, launcher, node) in [
            (
                json!({"kind":"npm", "node_path":root.join("npm-node"), "npm_cli_path":root.join("npm.js"), "npm_launcher_path":root.join("wrapper.js"), "npm_package_root":root.join("package")}),
                root.join("package/bin").join(&executable),
                root.join("npm-node"),
            ),
            (
                json!({"kind":"windows-installer", "install_root":root.join("installed"), "installer_path":root.join("setup.exe"), "artifact_sha256":"a".repeat(64)}),
                root.join("installed/bin").join(&executable),
                root.join("installed/runtime/node.exe"),
            ),
            (
                json!({"kind":"macos-dmg", "app_path":root.join("installed.app"), "dmg_path":root.join("setup.dmg"), "artifact_sha256":"a".repeat(64)}),
                root.join("installed.app/Contents/MacOS").join(&executable),
                root.join("installed.app/Contents/Resources/runtime/node"),
            ),
            (
                json!({"kind":"linux-archive", "install_root":root.join("linux-installed"), "archive_path":root.join("update.tar.gz"), "artifact_sha256":"a".repeat(64)}),
                root.join("linux-installed/bin").join(&executable),
                root.join("linux-installed/runtime/node"),
            ),
        ] {
            let request: UpdateRequest = serde_json::from_value(json!({
                "schema_version":1, "version":"1.2.3", "wait_pid":12,
                "wait_executable":root.join("console-node"), "runtime_descriptor_path":root.join("runtime.json"),
                "status_path":root.join("status.json"), "installation":installation,
            })).unwrap();
            let command = stop_command(&request);
            assert_eq!(command.get_program(), launcher);
            let arguments = command.get_args().collect::<Vec<_>>();
            assert_eq!(arguments.len(), 3);
            assert_eq!(
                &arguments[..2],
                [
                    std::ffi::OsStr::new("stop-for-update"),
                    std::ffi::OsStr::new("--node"),
                ]
            );
            assert_eq!(std::path::Path::new(arguments[2]), node);
        }
    }

    #[cfg(unix)]
    #[test]
    fn stop_times_out_kills_process_group_and_collects_partial_output() {
        let directory = std::env::temp_dir().join(format!(
            "codexhost-stop-timeout-{}-{:?}",
            std::process::id(),
            thread::current().id()
        ));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        let child_pid_path = directory.join("grandchild.pid");
        let script = format!(
            "sleep 30 & echo $! > '{}'; echo 'stopping host'; echo 'still waiting for host' >&2; wait",
            child_pid_path.display()
        );
        let mut command = Command::new("/bin/sh");
        command.args(["-c", &script]);

        let started = Instant::now();
        let error = run_stop_command(command, &directory, Duration::from_millis(600))
            .unwrap_err()
            .to_string();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "timeout must not wait for hung child: {error}"
        );
        assert!(
            error.starts_with("pre-update service shutdown timed out"),
            "unexpected timeout error prefix: {error}"
        );
        assert!(
            error.contains("stopping host"),
            "missing partial stdout in timeout error: {error}"
        );
        assert!(
            error.contains("still waiting for host"),
            "missing partial stderr in timeout error: {error}"
        );

        if let Ok(pid_text) = fs::read_to_string(&child_pid_path)
            && let Ok(grandchild_pid) = pid_text.trim().parse::<u32>()
        {
            let deadline = Instant::now() + Duration::from_secs(2);
            while codexhost_platform::process_exists(grandchild_pid) && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            assert!(
                !codexhost_platform::process_exists(grandchild_pid),
                "hung grandchild PID {grandchild_pid} must be terminated on timeout"
            );
        }

        fs::remove_dir_all(&directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stop_returns_stdout_on_success_and_error_on_nonzero_exit() {
        let directory = std::env::temp_dir().join(format!(
            "codexhost-stop-normal-{}-{:?}",
            std::process::id(),
            thread::current().id()
        ));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();

        let mut ok_command = Command::new("/bin/sh");
        ok_command.args(["-c", "printf 'Host stopped\\n'"]);
        let output = run_stop_command(ok_command, &directory, Duration::from_secs(5)).unwrap();
        assert_eq!(output.as_deref(), Some("Host stopped\n"));

        let mut err_command = Command::new("/bin/sh");
        err_command.args(["-c", "echo 'stop failed detail' >&2; exit 2"]);
        let error = run_stop_command(err_command, &directory, Duration::from_secs(5))
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with("pre-update service shutdown failed"),
            "unexpected failure prefix: {error}"
        );
        assert!(error.contains("stop failed detail"), "{error}");

        fs::remove_dir_all(&directory).unwrap();
    }
}
