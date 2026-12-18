//! One-shot detached launchd execution in the current user's macOS Aqua GUI session.
//!
//! Spawning through `launchctl bootstrap gui/{uid}` runs the target directly under
//! `launchd` outside the caller's macOS application coalition (unlike `setsid()`,
//! which only creates a new POSIX session and remains inside the parent app's
//! coalition). `AbandonProcessGroup = true` keeps any grandchildren started by the
//! target (such as restarted services or the Desktop Shell) alive after the target
//! exits.
use std::collections::BTreeMap;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::Read;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::macos_native_harness_broker::xml_text;
use crate::{
    CODEX_DESKTOP_MANAGED_ENV, CODEX_SERVICE_OWNER_ENV, PlatformError, ProcessSnapshot,
    process_snapshot, terminate_process_instance,
};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
const STARTUP_POLL: Duration = Duration::from_millis(20);
const TERMINATE_GRACE: Duration = Duration::from_secs(2);
const MAX_LABEL_PREFIX_LEN: usize = 128;

/// Non-secret baseline variables copied from the caller when not overridden on `Command`.
/// Avoids persisting unrelated caller environment secrets into a launchd property list.
const INHERITED_ENV_ALLOWLIST: &[&str] = &[
    "HOME",
    "TMPDIR",
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "CODEXHOST_DATA_DIR",
    "CODEXHOST_WEB_SERVICE",
    "CODEXHOST_INSTALL_ROOT",
    "CODEXHOST_LAUNCHER_EXECUTABLE",
    "NPM_CONFIG_PREFIX",
    "npm_config_prefix",
    "NPM_CONFIG_CACHE",
    "npm_config_cache",
    "NPM_CONFIG_REGISTRY",
    "npm_config_registry",
    "NPM_CONFIG_@CODEXHOST:REGISTRY",
    "npm_config_@codexhost:registry",
    "NPM_CONFIG_USERCONFIG",
    "npm_config_userconfig",
    "NPM_CONFIG_GLOBALCONFIG",
    "npm_config_globalconfig",
];

const STRIPPED_ENV: &[&str] = &[CODEX_DESKTOP_MANAGED_ENV, CODEX_SERVICE_OWNER_ENV];

/// A one-shot process launched directly by `launchd` in the current user's GUI session.
#[derive(Debug)]
pub struct DetachedLaunchdProcess {
    target: String,
    snapshot: ProcessSnapshot,
}

impl DetachedLaunchdProcess {
    #[must_use]
    pub fn pid(&self) -> u32 {
        self.snapshot.id
    }

    #[must_use]
    pub fn snapshot(&self) -> &ProcessSnapshot {
        &self.snapshot
    }

    #[must_use]
    pub fn target(&self) -> &str {
        &self.target
    }

    /// Returns `Ok(None)` while the original process instance is still alive, or
    /// `Ok(Some(summary))` once it has exited (unloading the finished launchd job).
    pub fn try_exit_status(&self) -> Result<Option<String>, PlatformError> {
        match process_snapshot(self.snapshot.id) {
            Ok(current) if current.started_at_micros == self.snapshot.started_at_micros => Ok(None),
            Ok(_) | Err(PlatformError::NotFound(_)) => {
                let observation = query_launchctl_job(&self.target).ok();
                bootout_target(&self.target);
                Ok(Some(format_launchd_exit(
                    observation.as_ref().and_then(|item| item.last_exit_code),
                    observation
                        .as_ref()
                        .and_then(|item| item.last_exit_reason.as_deref()),
                )))
            }
            Err(error) => Err(error),
        }
    }

    /// Terminate the detached process instance and unload its one-shot launchd job.
    pub fn terminate_and_unload(&self) {
        let _ = terminate_process_instance(&self.snapshot, false);
        let deadline = Instant::now() + TERMINATE_GRACE;
        while Instant::now() < deadline {
            match process_snapshot(self.snapshot.id) {
                Ok(current) if current.started_at_micros == self.snapshot.started_at_micros => {
                    thread::sleep(STARTUP_POLL);
                }
                _ => break,
            }
        }
        if let Ok(current) = process_snapshot(self.snapshot.id)
            && current.started_at_micros == self.snapshot.started_at_micros
        {
            let _ = terminate_process_instance(&self.snapshot, true);
        }
        bootout_target(&self.target);
    }
}

/// Result of launching a one-shot detached process through macOS `launchd`.
#[derive(Debug)]
pub enum DetachedLaunchdSpawn {
    Running(DetachedLaunchdProcess),
    /// The target ran and exited before startup observation could capture a live PID.
    /// Its one-shot launchd job has already been unloaded.
    Exited {
        exit_code: Option<i32>,
        exit_reason: Option<String>,
    },
}

#[derive(Debug, Default, PartialEq, Eq)]
struct LaunchctlJobObservation {
    pid: Option<u32>,
    runs: Option<u64>,
    state_running: bool,
    state_not_running: bool,
    last_exit_code: Option<i32>,
    last_exit_reason: Option<String>,
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn invalid(message: impl Into<String>) -> PlatformError {
    PlatformError::Invalid(message.into())
}

fn is_valid_xml_text(value: &str) -> bool {
    value
        .chars()
        .all(|ch| matches!(ch, '\t' | '\n' | '\r') || ch >= '\u{20}')
}

fn validate_label_prefix(prefix: &str) -> Result<(), PlatformError> {
    if prefix.is_empty()
        || prefix.len() > MAX_LABEL_PREFIX_LEN
        || !prefix.as_bytes()[0].is_ascii_lowercase()
        || prefix.ends_with('.')
        || !prefix.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'-')
        })
    {
        return Err(invalid(format!(
            "invalid macOS launchd label prefix: {prefix}"
        )));
    }
    Ok(())
}

/// Returns the current user's UID when an active macOS Aqua GUI session is available,
/// or `PlatformError::Unsupported` when running headless / as root / outside a GUI login.
fn gui_session_uid() -> Result<u32, PlatformError> {
    let uid = nix::unistd::Uid::effective().as_raw();
    if uid == 0 {
        return Err(PlatformError::Unsupported(
            "macOS launchd GUI handoff is unavailable for root",
        ));
    }
    let console_uid = fs::metadata("/dev/console")
        .map(|metadata| metadata.uid())
        .ok();
    if console_uid != Some(uid) {
        return Err(PlatformError::Unsupported(
            "no logged-in macOS GUI console session for the current user",
        ));
    }
    let available = Command::new("/bin/launchctl")
        .args(["print", &format!("gui/{uid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    if !available {
        return Err(PlatformError::Unsupported(
            "the current user's macOS launchd GUI domain is unavailable",
        ));
    }
    Ok(uid)
}

fn prepare_stdio_path(stdio_log: Option<&Path>) -> String {
    let Some(path) = stdio_log else {
        return "/dev/null".to_owned();
    };
    let Some(path_str) = path.to_str() else {
        return "/dev/null".to_owned();
    };
    if !path.is_absolute() || !is_valid_xml_text(path_str) {
        return "/dev/null".to_owned();
    }
    if let Ok(metadata) = fs::symlink_metadata(path)
        && (!metadata.is_file() || metadata.file_type().is_symlink())
    {
        return "/dev/null".to_owned();
    }
    match OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)
    {
        Ok(_) => path_str.to_owned(),
        Err(_) => "/dev/null".to_owned(),
    }
}

fn collect_environment(command: &Command) -> Vec<(String, String)> {
    let mut env = BTreeMap::new();
    for &key in INHERITED_ENV_ALLOWLIST {
        if let Some(value) = std::env::var_os(key)
            && let Some(value) = value.to_str()
            && is_valid_xml_text(value)
        {
            env.insert(key.to_owned(), value.to_owned());
        }
    }
    for (key, value) in command.get_envs() {
        let Some(key_str) = key.to_str() else {
            continue;
        };
        if STRIPPED_ENV.contains(&key_str) || !is_valid_xml_text(key_str) {
            env.remove(key_str);
            continue;
        }
        match value {
            Some(value) => {
                if let Some(value_str) = value.to_str()
                    && is_valid_xml_text(value_str)
                {
                    env.insert(key_str.to_owned(), value_str.to_owned());
                }
            }
            None => {
                env.remove(key_str);
            }
        }
    }
    for &stripped in STRIPPED_ENV {
        env.remove(stripped);
    }
    env.into_iter().collect()
}

fn build_plist(
    label: &str,
    program_arguments: &[String],
    stdio_path: &str,
    working_directory: Option<&str>,
    environment: &[(String, String)],
) -> String {
    let mut xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<plist version=\"1.0\"><dict>\n\
<key>Label</key><string>{}</string>\n\
<key>ProgramArguments</key><array>\n",
        xml_text(label),
    );
    for argument in program_arguments {
        xml.push_str(&format!("<string>{}</string>\n", xml_text(argument)));
    }
    xml.push_str("</array>\n");
    xml.push_str("<key>LimitLoadToSessionType</key><string>Aqua</string>\n");
    xml.push_str("<key>RunAtLoad</key><true/>\n");
    xml.push_str("<key>KeepAlive</key><false/>\n");
    xml.push_str("<key>AbandonProcessGroup</key><true/>\n");
    xml.push_str(&format!(
        "<key>StandardOutPath</key><string>{}</string>\n\
<key>StandardErrorPath</key><string>{}</string>\n",
        xml_text(stdio_path),
        xml_text(stdio_path),
    ));
    if let Some(directory) = working_directory {
        xml.push_str(&format!(
            "<key>WorkingDirectory</key><string>{}</string>\n",
            xml_text(directory)
        ));
    }
    if !environment.is_empty() {
        xml.push_str("<key>EnvironmentVariables</key><dict>\n");
        for (key, value) in environment {
            xml.push_str(&format!(
                "<key>{}</key><string>{}</string>\n",
                xml_text(key),
                xml_text(value)
            ));
        }
        xml.push_str("</dict>\n");
    }
    xml.push_str("</dict></plist>\n");
    xml
}

fn parse_launchctl_print(stdout: &str) -> LaunchctlJobObservation {
    let mut observation = LaunchctlJobObservation::default();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(raw) = trimmed.strip_prefix("pid = ")
            && let Ok(pid) = raw.trim().parse::<u32>()
            && pid > 0
        {
            observation.pid = Some(pid);
        } else if let Some(raw) = trimmed.strip_prefix("runs = ")
            && let Ok(runs) = raw.trim().parse::<u64>()
        {
            observation.runs = Some(runs);
        } else if trimmed == "state = running" {
            observation.state_running = true;
        } else if trimmed == "state = not running" {
            observation.state_not_running = true;
        } else if let Some(raw) = trimmed.strip_prefix("last exit code = ")
            && let Ok(code) = raw.trim().parse::<i32>()
        {
            observation.last_exit_code = Some(code);
        } else if let Some(raw) = trimmed.strip_prefix("last exit reason = ") {
            let reason = raw.trim();
            if !reason.is_empty() {
                observation.last_exit_reason = Some(reason.to_owned());
            }
        }
    }
    observation
}

fn query_launchctl_job(target: &str) -> Result<LaunchctlJobObservation, PlatformError> {
    let output = Command::new("/bin/launchctl")
        .args(["print", target])
        .stdin(Stdio::null())
        .output()?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(invalid(if detail.is_empty() {
            format!("launchctl print {target} failed with {}", output.status)
        } else {
            format!("launchctl print {target} failed: {detail}")
        }));
    }
    Ok(parse_launchctl_print(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

fn bootout_target(target: &str) {
    let _ = Command::new("/bin/launchctl")
        .args(["bootout", target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub fn format_launchd_exit(exit_code: Option<i32>, exit_reason: Option<&str>) -> String {
    match (exit_code, exit_reason) {
        (Some(code), Some(reason)) => format!("exit status: {code} ({reason})"),
        (Some(code), None) => format!("exit status: {code}"),
        (None, Some(reason)) => format!("exited ({reason})"),
        (None, None) => "exited".to_owned(),
    }
}

fn random_nonce() -> Result<String, PlatformError> {
    let mut random = [0_u8; 8];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn program_arguments_from_command(command: &Command) -> Result<Vec<String>, PlatformError> {
    let program = Path::new(command.get_program()).canonicalize()?;
    let program_str = program
        .to_str()
        .filter(|value| is_valid_xml_text(value))
        .ok_or_else(|| invalid("launchd program path must be valid UTF-8"))?
        .to_owned();
    let mut arguments = Vec::with_capacity(command.get_args().len() + 1);
    arguments.push(program_str);
    for arg in command.get_args() {
        let arg_str = arg
            .to_str()
            .filter(|value| is_valid_xml_text(value))
            .ok_or_else(|| invalid("launchd command arguments must be valid UTF-8"))?;
        arguments.push(arg_str.to_owned());
    }
    Ok(arguments)
}

fn is_xpcproxy(executable: &Path) -> bool {
    executable
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name == "xpcproxy")
}

/// Spawn `command` as a one-shot `launchd` job in the current user's macOS Aqua GUI
/// session, redirecting stdout and stderr to `stdio_log` (or `/dev/null` when absent
/// or unopenable).
///
/// Returns `Err(PlatformError::Unsupported(_))` when no macOS GUI session is active,
/// allowing callers to fall back to `setsid()`.
pub fn spawn_detached_in_gui_session(
    command: &Command,
    stdio_log: Option<&Path>,
    label_prefix: &str,
) -> Result<DetachedLaunchdSpawn, PlatformError> {
    validate_label_prefix(label_prefix)?;
    let uid = gui_session_uid()?;
    let program_arguments = program_arguments_from_command(command)?;
    let working_directory = match command.get_current_dir() {
        Some(dir) => Some(
            dir.to_str()
                .filter(|value| is_valid_xml_text(value))
                .ok_or_else(|| invalid("launchd working directory must be valid UTF-8"))?
                .to_owned(),
        ),
        None => None,
    };
    let stdio_path = prepare_stdio_path(stdio_log);
    let environment = collect_environment(command);

    let nonce = random_nonce()?;
    let label = format!("{label_prefix}.{nonce}");
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{label}");
    let xml = build_plist(
        &label,
        &program_arguments,
        &stdio_path,
        working_directory.as_deref(),
        &environment,
    );

    let temp_dir = TempDirGuard(std::env::temp_dir().join(format!("ch-launchd-{nonce}")));
    DirBuilder::new().mode(0o700).create(&temp_dir.0)?;
    let plist_path = temp_dir.0.join("launch.plist");
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&plist_path)?
        .write_all(xml.as_bytes())?;

    let bootstrap = Command::new("/bin/launchctl")
        .args(["bootstrap", &domain])
        .arg(&plist_path)
        .stdin(Stdio::null())
        .output()?;
    // launchd has already loaded the plist into memory; delete the temporary directory immediately.
    drop(temp_dir);

    if !bootstrap.status.success() {
        let detail = String::from_utf8_lossy(&bootstrap.stderr).trim().to_owned();
        return Err(invalid(if detail.is_empty() {
            format!(
                "launchctl bootstrap {domain} failed with {}",
                bootstrap.status
            )
        } else {
            format!("launchctl bootstrap {domain} failed: {detail}")
        }));
    }

    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        if let Ok(observation) = query_launchctl_job(&target) {
            if observation.state_running
                && let Some(pid) = observation.pid
            {
                match process_snapshot(pid) {
                    Ok(snapshot)
                        if snapshot.parent_id == 1 && !is_xpcproxy(&snapshot.executable) =>
                    {
                        return Ok(DetachedLaunchdSpawn::Running(DetachedLaunchdProcess {
                            target,
                            snapshot,
                        }));
                    }
                    Ok(_) | Err(PlatformError::NotFound(_)) => {
                        // Still transitioning out of xpcproxy or exited before snapshot;
                        // poll again to capture the live target or its exit status.
                    }
                    Err(error) => {
                        bootout_target(&target);
                        return Err(error);
                    }
                }
            }
            if observation.runs.is_some_and(|runs| runs > 0) && observation.state_not_running {
                bootout_target(&target);
                return Ok(DetachedLaunchdSpawn::Exited {
                    exit_code: observation.last_exit_code,
                    exit_reason: observation.last_exit_reason,
                });
            }
        }
        if Instant::now() >= deadline {
            bootout_target(&target);
            return Err(invalid(
                "macOS launchd detached process did not start before timeout",
            ));
        }
        thread::sleep(STARTUP_POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temporary_directory;

    #[test]
    fn plist_sets_abandon_process_group_stdio_log_and_filtered_environment() {
        let xml = build_plist(
            "ai.bytepioneer.codexhost.updater.deadbeef",
            &[
                "/Applications/codexhost.app/Contents/Resources/libexec/codexhost-updater"
                    .to_owned(),
                "apply".to_owned(),
                "--request".to_owned(),
                "/tmp/req & path/request-v1.json".to_owned(),
            ],
            "/tmp/update & dir/updater.log",
            Some("/tmp/work"),
            &[("HTTPS_PROXY".to_owned(), "http://127.0.0.1:7890".to_owned())],
        );
        let value = plist::Value::from_reader_xml(xml.as_bytes()).expect("valid plist XML");
        let dict = value.as_dictionary().expect("root dictionary");
        assert_eq!(
            dict.get("LimitLoadToSessionType")
                .and_then(plist::Value::as_string),
            Some("Aqua")
        );
        assert_eq!(
            dict.get("RunAtLoad").and_then(plist::Value::as_boolean),
            Some(true)
        );
        assert_eq!(
            dict.get("KeepAlive").and_then(plist::Value::as_boolean),
            Some(false)
        );
        assert_eq!(
            dict.get("AbandonProcessGroup")
                .and_then(plist::Value::as_boolean),
            Some(true)
        );
        assert_eq!(
            dict.get("StandardOutPath")
                .and_then(plist::Value::as_string),
            Some("/tmp/update & dir/updater.log")
        );
        assert_eq!(
            dict.get("StandardErrorPath")
                .and_then(plist::Value::as_string),
            Some("/tmp/update & dir/updater.log")
        );
        assert_eq!(
            dict.get("WorkingDirectory")
                .and_then(plist::Value::as_string),
            Some("/tmp/work")
        );
        let env_dict = dict
            .get("EnvironmentVariables")
            .and_then(plist::Value::as_dictionary)
            .expect("EnvironmentVariables dict");
        assert_eq!(
            env_dict
                .get("HTTPS_PROXY")
                .and_then(plist::Value::as_string),
            Some("http://127.0.0.1:7890")
        );
    }

    #[test]
    fn collect_environment_strips_managed_vars_and_keeps_explicit_overrides() {
        let mut command = Command::new("/usr/bin/true");
        command
            .env(CODEX_DESKTOP_MANAGED_ENV, "1")
            .env(CODEX_SERVICE_OWNER_ENV, "launcher")
            .env("HTTPS_PROXY", "http://127.0.0.1:8080")
            .env_remove("PATH");
        let env = collect_environment(&command);
        assert!(!env.iter().any(|(key, _)| key == CODEX_DESKTOP_MANAGED_ENV));
        assert!(!env.iter().any(|(key, _)| key == CODEX_SERVICE_OWNER_ENV));
        assert!(!env.iter().any(|(key, _)| key == "PATH"));
        assert!(env.contains(&("HTTPS_PROXY".to_owned(), "http://127.0.0.1:8080".to_owned())));
    }

    #[test]
    fn parses_launchctl_print_running_and_exited_observations() {
        let xpcproxy = "\
\tstate = xpcproxy
\truns = 1
\tpid = 42423
\tlast exit code = (never exited)
";
        assert_eq!(
            parse_launchctl_print(xpcproxy),
            LaunchctlJobObservation {
                pid: Some(42423),
                runs: Some(1),
                state_running: false,
                state_not_running: false,
                last_exit_code: None,
                last_exit_reason: None,
            }
        );

        let running = "\
\tstate = running
\truns = 1
\tpid = 42424
\tlast exit code = (never exited)
";
        assert_eq!(
            parse_launchctl_print(running),
            LaunchctlJobObservation {
                pid: Some(42424),
                runs: Some(1),
                state_running: true,
                state_not_running: false,
                last_exit_code: None,
                last_exit_reason: None,
            }
        );

        let exited = "\
\tstate = not running
\truns = 1
\tlast exit code = 1
\tlast exit reason = exited
";
        assert_eq!(
            parse_launchctl_print(exited),
            LaunchctlJobObservation {
                pid: None,
                runs: Some(1),
                state_running: false,
                state_not_running: true,
                last_exit_code: Some(1),
                last_exit_reason: Some("exited".to_owned()),
            }
        );
    }

    #[test]
    fn prepare_stdio_path_creates_0600_log_and_falls_back_for_unopenable_paths() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temporary_directory("codexhost-launchd-stdio");
        let log_path = dir.join("updater.log");
        assert_eq!(
            prepare_stdio_path(Some(&log_path)),
            log_path.to_str().unwrap()
        );
        let mode = fs::metadata(&log_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let blocked = dir.join("blocked-dir");
        fs::create_dir(&blocked).unwrap();
        assert_eq!(prepare_stdio_path(Some(&blocked)), "/dev/null");
        assert_eq!(prepare_stdio_path(None), "/dev/null");

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn spawns_detached_process_in_gui_session_with_stdio_log_when_available() {
        if matches!(gui_session_uid(), Err(PlatformError::Unsupported(_))) {
            return;
        }
        let dir = temporary_directory("codexhost-launchd-spawn");
        let log_path = dir.join("updater.log");
        let ready_path = dir.join("ready.txt");
        let script = format!(
            "echo \"stdout-ok ppid=$(ps -o ppid= -p $$ | tr -d ' ')\"; \
             echo \"stderr-ok managed=${{{CODEX_DESKTOP_MANAGED_ENV}:-unset}} proxy=${{HTTPS_PROXY:-unset}}\" >&2; \
             printf 'ready\\n' > '{}'; \
             sleep 15",
            ready_path.display()
        );
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", &script])
            .env(CODEX_DESKTOP_MANAGED_ENV, "1")
            .env(CODEX_SERVICE_OWNER_ENV, "launcher")
            .env("HTTPS_PROXY", "http://127.0.0.1:7890");

        let spawned = spawn_detached_in_gui_session(
            &command,
            Some(&log_path),
            "ai.bytepioneer.codexhost.test-detached",
        )
        .expect("spawn detached launchd process");
        let process = match spawned {
            DetachedLaunchdSpawn::Running(process) => process,
            DetachedLaunchdSpawn::Exited {
                exit_code,
                exit_reason,
            } => panic!(
                "expected running detached process, got early exit: {}",
                format_launchd_exit(exit_code, exit_reason.as_deref())
            ),
        };

        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready_path.is_file() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        let ready = ready_path.is_file();
        let log = fs::read_to_string(&log_path).unwrap_or_default();
        process.terminate_and_unload();
        let _ = fs::remove_dir_all(&dir);

        assert!(ready, "detached launchd process did not run; log: {log}");
        assert!(
            log.contains("stdout-ok ppid=1"),
            "launchd process must be directly parented by launchd (ppid=1): {log}"
        );
        assert!(
            log.contains("stderr-ok managed=unset proxy=http://127.0.0.1:7890"),
            "launchd process must strip managed env and preserve proxy env: {log}"
        );
    }
}
