#![forbid(unsafe_code)]
#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(target_os = "windows")]
const CONSOLE_ARGUMENT: &str = "--console";

#[cfg(any(target_os = "windows", test))]
fn resolve_launcher_path_with(
    executable: &std::path::Path,
    canonicalize_file: impl FnOnce(
        &std::path::Path,
    ) -> Result<std::path::PathBuf, Box<dyn std::error::Error>>,
    normalize: impl FnOnce(&std::path::Path) -> std::path::PathBuf,
) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
    let directory = executable
        .parent()
        .ok_or("codexhost Start Menu executable has no parent directory")?;
    let canonical = canonicalize_file(&directory.join("codexhost.exe"))?;
    Ok(normalize(&canonical))
}

#[cfg(target_os = "windows")]
fn launcher_command() -> Result<std::process::Command, Box<dyn std::error::Error>> {
    use std::env;
    use std::process::Command;

    use codexhost_platform::{
        canonical_existing_file, configure_background_command, node_entrypoint_path,
    };

    let executable = env::current_exe()?;
    let launcher = resolve_launcher_path_with(
        &executable,
        |path| canonical_existing_file(path).map_err(Into::into),
        node_entrypoint_path,
    )?;
    let mut command = Command::new(launcher);
    configure_background_command(&mut command);
    Ok(command)
}

#[cfg(target_os = "windows")]
fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut command = launcher_command()?;
    command.arg("--start-menu");
    command.spawn()?;
    Ok(())
}

/// Opens the codexhost console without flashing a terminal window.
#[cfg(target_os = "windows")]
fn run_console() -> Result<(), Box<dyn std::error::Error>> {
    let output = launcher_command()?.arg("console").output()?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(stderr.trim().to_owned().into())
}

#[cfg(target_os = "windows")]
fn run_autostart() -> Result<std::process::ExitStatus, Box<dyn std::error::Error>> {
    Ok(launcher_command()?.args(["web", "--background"]).status()?)
}

#[cfg(target_os = "windows")]
fn main() {
    let argument = std::env::args().nth(1);
    if argument.as_deref() == Some("--autostart") {
        // Login startup has no UI, including on failure. The Launcher records
        // background startup failures for `codexhost status`.
        std::process::exit(run_autostart().map_or(1, |status| status.code().unwrap_or(1)));
    }
    if argument.as_deref() == Some(CONSOLE_ARGUMENT) {
        if let Err(error) = run_console() {
            codexhost_platform::show_error_dialog(&format!(
                "codexhost console could not open: {error}"
            ));
        }
        return;
    }
    if let Err(error) = run() {
        codexhost_platform::show_error_dialog(&format!("codexhost could not start: {error}"));
    }
}

#[cfg(not(target_os = "windows"))]
fn main() {}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::resolve_launcher_path_with;

    #[test]
    fn launcher_path_strips_safe_verbatim_prefix_after_canonicalization() {
        let normalize = |path: &Path| {
            PathBuf::from(codexhost_platform::strip_windows_verbatim_prefix_str(
                &path.to_string_lossy(),
            ))
        };

        let resolved = resolve_launcher_path_with(
            Path::new("bin/codexhost-start.exe"),
            |candidate| {
                assert_eq!(candidate, Path::new("bin/codexhost.exe"));
                Ok(PathBuf::from(
                    r"\\?\D:\Programs\codexhost\bin\codexhost.exe",
                ))
            },
            normalize,
        )
        .unwrap();
        assert_eq!(
            resolved,
            PathBuf::from(r"D:\Programs\codexhost\bin\codexhost.exe")
        );

        let unc = resolve_launcher_path_with(
            Path::new("bin/codexhost-start.exe"),
            |_| {
                Ok(PathBuf::from(
                    r"\\?\UNC\server\share\codexhost\bin\codexhost.exe",
                ))
            },
            normalize,
        )
        .unwrap();
        assert_eq!(
            unc,
            PathBuf::from(r"\\server\share\codexhost\bin\codexhost.exe")
        );

        let verbatim_only = resolve_launcher_path_with(
            Path::new("bin/codexhost-start.exe"),
            |_| {
                Ok(PathBuf::from(
                    r"\\?\D:\Programs \codexhost\bin\codexhost.exe",
                ))
            },
            normalize,
        )
        .unwrap();
        assert_eq!(
            verbatim_only,
            PathBuf::from(r"\\?\D:\Programs \codexhost\bin\codexhost.exe")
        );
    }
}
