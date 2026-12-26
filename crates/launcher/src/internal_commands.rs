//! Read-only queries the desktop shell asks the Launcher for, under
//! `codexhost internal`. They print JSON on stdout and change nothing.
use std::error::Error;

use serde_json::json;

const PROCESS_IDENTITY_USAGE: &str = "usage: codexhost internal process-identity [--pid <u32>]";

/// `codexhost internal process-identity [--pid <u32>]`: the exact start time of
/// a process, defaulting to the caller (the Launcher's parent).
pub fn process_identity(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let process_id = match arguments {
        [] => codexhost_platform::parent_process_id(std::process::id())?
            .filter(|&parent| parent != 0)
            .unwrap_or_else(std::process::id),
        [flag, value] if flag == "--pid" => {
            value.parse::<u32>().map_err(|_| PROCESS_IDENTITY_USAGE)?
        }
        _ => return Err(PROCESS_IDENTITY_USAGE.into()),
    };
    println!("{}", identity_json(process_id)?);
    Ok(())
}

fn identity_value(
    identity: &codexhost_platform::ProcessIdentity,
    executable: &std::path::Path,
) -> serde_json::Value {
    json!({
        "pid": identity.id,
        "parentPid": identity.parent_id,
        "startedAtMicros": identity.started_at_micros,
        "startedAtMicrosStr": identity.started_at_micros.to_string(),
        "executable": executable.to_string_lossy(),
    })
}

fn identity_json(process_id: u32) -> Result<serde_json::Value, Box<dyn Error>> {
    // The start time must match what `desktop-shell-ready.json` owners are
    // later compared against, so it comes from the same identity source.
    let identity = codexhost_platform::process_identity(process_id)?;
    let executable = codexhost_platform::process_snapshot(process_id)?.executable;
    Ok(identity_value(&identity, &executable))
}

/// `codexhost internal list-fonts`: normalized system font families.
pub fn list_fonts(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    if !arguments.is_empty() {
        return Err("usage: codexhost internal list-fonts".into());
    }
    let families = codexhost_platform::list_system_font_families()?;
    println!("{}", serde_json::to_string(&families)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_identity_reports_the_exact_instance_used_by_ready_records() {
        let current = codexhost_platform::process_identity(std::process::id()).unwrap();
        let reported = identity_json(std::process::id()).unwrap();
        assert_eq!(reported["pid"], current.id);
        assert_eq!(reported["parentPid"], current.parent_id);
        assert_eq!(reported["startedAtMicros"], current.started_at_micros);
        assert_eq!(
            reported["startedAtMicrosStr"],
            current.started_at_micros.to_string()
        );
        assert!(
            codexhost_platform::process_instance(
                current.id,
                reported["startedAtMicros"].as_u64().unwrap()
            )
            .is_some()
        );
        assert!(!reported["executable"].as_str().unwrap().is_empty());
    }

    #[test]
    fn process_identity_preserves_windows_filetime_precision_above_js_safe_integer() {
        let windows_filetime_micros = 13_411_000_000_000_001_u64;
        let identity = codexhost_platform::ProcessIdentity {
            id: 4242,
            parent_id: 100,
            started_at_micros: windows_filetime_micros,
        };
        let reported = identity_value(&identity, std::path::Path::new("C:\\codexhost\\shell.exe"));
        assert_eq!(reported["startedAtMicros"], windows_filetime_micros);
        assert_eq!(reported["startedAtMicrosStr"], "13411000000000001");
        let serialized = reported.to_string();
        assert!(serialized.contains("\"startedAtMicros\":13411000000000001"));
        assert!(serialized.contains("\"startedAtMicrosStr\":\"13411000000000001\""));
    }

    #[test]
    fn rejects_malformed_arguments() {
        for arguments in [
            vec!["--pid"],
            vec!["--pid", "-1"],
            vec!["--pid", "abc"],
            vec!["--other", "1"],
        ] {
            let arguments = arguments.into_iter().map(String::from).collect::<Vec<_>>();
            assert!(process_identity(&arguments).is_err());
        }
        assert!(list_fonts(&["extra".into()]).is_err());
    }
}
