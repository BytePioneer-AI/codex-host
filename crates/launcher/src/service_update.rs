//! Bind a prepared update to the installation and services owned by this supervisor.
use std::fs;
use std::io;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn bind_request(
    request: &mut Value,
    data: &Path,
    desktop_running: bool,
    desktop_shell_running: bool,
) -> io::Result<()> {
    if request["service_managed"] != true {
        return Err(invalid(
            "The Host supervisor requires a service-managed update",
        ));
    }
    let requested_data = request["data_directory"]
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| invalid("The update data directory must be absolute"))?;
    if requested_data.canonicalize()? != data.canonicalize()? {
        return Err(invalid(
            "The update belongs to a different Host data directory",
        ));
    }
    let object = request
        .as_object_mut()
        .ok_or_else(|| invalid("The update request must be a JSON object"))?;
    let requested_target = match object.get("restart_target") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if value == "desktop" || value == "web" => Some(value.as_str()),
        Some(_) => return Err(invalid("The update restart target must be desktop or web")),
    };
    let restart_desktop = match requested_target {
        Some("desktop") => desktop_running,
        Some("web") => false,
        None => desktop_running && !desktop_shell_running,
        Some(_) => unreachable!(),
    };
    let restart_desktop_shell = desktop_shell_running
        || object
            .get("restart_desktop_shell")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    object.insert(
        "restart_target".into(),
        Value::String(if restart_desktop { "desktop" } else { "web" }.into()),
    );
    if restart_desktop_shell {
        object.insert("restart_desktop_shell".into(), Value::Bool(true));
    } else {
        object.remove("restart_desktop_shell");
    }
    Ok(())
}

pub(super) fn prepare_request(path: &Path, data: &Path) -> io::Result<()> {
    let mut request: Value = serde_json::from_slice(&fs::read(path)?)?;
    let desktop_running = crate::desktop_attachment::running_for_update(data)
        .map_err(|error| invalid(error.to_string()))?;
    let desktop_shell_running = crate::desktop_shell::running(data)?;
    bind_request(&mut request, data, desktop_running, desktop_shell_running)?;
    crate::host_service::publish_status(path, &format!("{}\n", serde_json::to_string(&request)?))
        .map_err(|error| invalid(error.to_string()))
}

pub(super) fn record_failure(path: &Path, error: &io::Error) -> io::Result<()> {
    let mut status: Value = serde_json::from_slice(&fs::read(path)?)?;
    if status["phase"].as_str() == Some("failed")
        && status["error"]
            .as_str()
            .is_some_and(|message| !message.trim().is_empty())
    {
        return Ok(());
    }
    status["phase"] = Value::String("failed".into());
    status["error"] = Value::String(error.to_string().chars().take(500).collect());
    status["updatedAt"] = Value::from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_secs(),
    );
    crate::host_service::publish_status(path, &format!("{}\n", serde_json::to_string(&status)?))
        .map_err(|error| invalid(error.to_string()))
}

fn read_state(path: &Path) -> io::Result<Option<Value>> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
        Ok(metadata)
            if metadata.is_file()
                && !metadata.file_type().is_symlink()
                && metadata.len() <= 16 * 1024 =>
        {
            Ok(Some(serde_json::from_slice(&fs::read(path)?)?))
        }
        Ok(_) => Err(invalid("Update state must be a bounded regular file")),
    }
}

#[derive(Debug)]
pub(super) struct UpdateInProgress;

impl std::fmt::Display for UpdateInProgress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("An update is installing; wait for it to restore the services")
    }
}

impl std::error::Error for UpdateInProgress {}

// The Updater restores its own services. Other clients must wait until installation ends.
pub(super) fn ensure_start_allowed(data: &Path) -> io::Result<()> {
    let directory = crate::active_update::update_state_directory()?;
    let Some(lock) = read_state(&directory.join("active-update-v1.lock"))? else {
        return Ok(());
    };
    let Some(status_path) = lock["statusPath"].as_str().map(Path::new) else {
        return Ok(());
    };
    let Some(status) = read_state(status_path)? else {
        return Ok(());
    };
    if !matches!(
        status["phase"].as_str(),
        Some("waiting-for-exit" | "installing" | "restarting")
    ) {
        return Ok(());
    }
    let Some(operation) = status_path.parent() else {
        return Ok(());
    };
    let Some(request) = read_state(&operation.join("request-v1.json"))? else {
        return Ok(());
    };
    if let Some(request_data) = request["data_directory"].as_str()
        && Path::new(request_data).canonicalize()? != data.canonicalize()?
    {
        return Ok(());
    }
    let Some(owner) = lock["ownerPid"]
        .as_u64()
        .and_then(|pid| u32::try_from(pid).ok())
    else {
        return Ok(());
    };
    let Ok(owner_process) = codexhost_platform::process_snapshot(owner) else {
        return Ok(());
    };
    let helper = operation.join(format!("codexhost-updater{}", std::env::consts::EXE_SUFFIX));
    if owner_process.executable.canonicalize()? == helper.canonicalize()? {
        let mut current = std::process::id();
        for _ in 0..16 {
            if current == owner {
                return Ok(());
            }
            let Ok(process) = codexhost_platform::process_snapshot(current) else {
                break;
            };
            if process.parent_id <= 1 || process.parent_id == current {
                break;
            }
            current = process.parent_id;
        }
    }
    Err(io::Error::new(io::ErrorKind::WouldBlock, UpdateInProgress))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn service_request_respects_originating_restart_target_and_shell_state() {
        let data = std::env::temp_dir().canonicalize().unwrap();
        for (
            requested_target,
            requested_shell,
            desktop_running,
            shell_running,
            target,
            expect_shell,
        ) in [
            // Official Codex Desktop entrypoint keeps "desktop" when Codex Desktop is running.
            (Some("desktop"), false, true, false, "desktop", false),
            (Some("desktop"), false, true, true, "desktop", true),
            (Some("desktop"), false, false, false, "web", false),
            (Some("desktop"), false, false, true, "web", true),
            // CodexHost Web / Desktop Shell / Console entrypoints never force official Codex Desktop.
            (Some("web"), false, true, false, "web", false),
            (Some("web"), false, true, true, "web", true),
            (Some("web"), true, true, false, "web", true),
            (Some("web"), false, false, false, "web", false),
            (Some("web"), false, false, true, "web", true),
            // Legacy request without restart_target only restarts Codex Desktop when shell is not running.
            (None, false, true, false, "desktop", false),
            (None, false, true, true, "web", true),
            (None, false, false, false, "web", false),
            (None, false, false, true, "web", true),
        ] {
            let mut request = json!({
                "service_managed": true,
                "data_directory": data,
                "status_path": "original-status",
            });
            if let Some(requested) = requested_target {
                request["restart_target"] = Value::String(requested.into());
            }
            if requested_shell {
                request["restart_desktop_shell"] = Value::Bool(true);
            }
            bind_request(&mut request, &data, desktop_running, shell_running).unwrap();
            assert_eq!(
                request["restart_target"], target,
                "requested_target={requested_target:?}, requested_shell={requested_shell}, desktop_running={desktop_running}, shell_running={shell_running}"
            );
            if expect_shell {
                assert_eq!(request["restart_desktop_shell"], true);
            } else {
                assert!(request.get("restart_desktop_shell").is_none());
            }
            assert_eq!(request["status_path"], "original-status");
        }
    }

    #[test]
    fn service_request_rejects_invalid_restart_target_values() {
        let data = std::env::temp_dir().canonicalize().unwrap();
        let mut request = json!({
            "service_managed": true,
            "data_directory": data,
            "restart_target": "other",
        });
        assert!(bind_request(&mut request, &data, true, false).is_err());
    }

    #[test]
    fn service_request_rejects_a_different_owner_or_data_directory() {
        let data = std::env::temp_dir().canonicalize().unwrap();
        let mut request = json!({"data_directory":data});
        assert!(bind_request(&mut request, &data, false, false).is_err());
        request["service_managed"] = Value::Bool(true);
        request["data_directory"] = Value::String("relative".into());
        assert!(bind_request(&mut request, &data, false, false).is_err());
        request["data_directory"] = Value::String(data.to_string_lossy().into_owned());
        assert!(bind_request(&mut request, data.parent().unwrap(), false, false).is_err());
    }

    #[test]
    fn record_failure_preserves_existing_failed_error_and_writes_otherwise() {
        let root =
            std::env::temp_dir().join(format!("codexhost-record-failure-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let status_path = root.join("status-v1.json");

        fs::write(
            &status_path,
            serde_json::to_vec(&json!({
                "schemaVersion": 1,
                "version": "1.2.3",
                "installation": "npm",
                "phase": "failed",
                "error": "npm prefix mismatch",
                "updatedAt": 10,
            }))
            .unwrap(),
        )
        .unwrap();
        record_failure(&status_path, &invalid("generic handoff failure")).unwrap();
        let preserved: Value = serde_json::from_slice(&fs::read(&status_path).unwrap()).unwrap();
        assert_eq!(preserved["phase"], "failed");
        assert_eq!(preserved["error"], "npm prefix mismatch");
        assert_eq!(preserved["updatedAt"], 10);

        for initial in [
            json!({"schemaVersion": 1, "phase": "prepared", "updatedAt": 10}),
            json!({"schemaVersion": 1, "phase": "failed", "error": "   ", "updatedAt": 10}),
        ] {
            fs::write(&status_path, serde_json::to_vec(&initial).unwrap()).unwrap();
            record_failure(&status_path, &invalid("launcher handoff error")).unwrap();
            let updated: Value = serde_json::from_slice(&fs::read(&status_path).unwrap()).unwrap();
            assert_eq!(updated["phase"], "failed");
            assert_eq!(updated["error"], "launcher handoff error");
        }
        fs::remove_dir_all(root).unwrap();
    }
}
