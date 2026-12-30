//! Runs from the new installer's temporary directory before existing files are replaced.

use std::error::Error;
use std::io;
use std::path::{Path, PathBuf};

const EXECUTABLES: &[&str] = &[
    "bin/codexhost.exe",
    "bin/codexhost-start.exe",
    "runtime/node.exe",
    "libexec/codexhost-shim.exe",
    "libexec/codexhost-shell.exe",
    "libexec/codexhost-chrome-host.exe",
    "libexec/codexhost-node-repl.exe",
    "libexec/codexhost-screenshot.exe",
    "libexec/codexhost-updater.exe",
];

/// The Electron desktop shell directory. Its main executable, crash handler and
/// any other helper image can hold files open, so every `.exe` below it is a
/// shutdown target.
const DESKTOP_SHELL_DIRECTORY: &str = "libexec/codexhost-shell";

fn installation_executables(root: &Path) -> Result<Vec<PathBuf>, Box<dyn Error>> {
    if !root.is_absolute() {
        return Err("installation directory must be absolute".into());
    }
    let root = match root.canonicalize() {
        Ok(root) => root,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    if !root.is_dir() {
        return Err("installation path is not a directory".into());
    }
    let mut executables = Vec::new();
    for relative in EXECUTABLES {
        let candidate = root.join(relative);
        let executable = match candidate.canonicalize() {
            Ok(executable) => executable,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !executable.starts_with(&root) || !executable.is_file() {
            return Err(format!(
                "installer executable is not a file inside the installation: {}",
                candidate.display()
            )
            .into());
        }
        executables.push(executable);
    }
    desktop_shell_executables(&root, &root.join(DESKTOP_SHELL_DIRECTORY), &mut executables)?;
    executables.sort();
    executables.dedup();
    Ok(executables)
}

/// Collects every `.exe` below `directory`. Links are resolved and must stay
/// inside the installation; linked directories are not descended into.
fn desktop_shell_executables(
    root: &Path,
    directory: &Path,
    executables: &mut Vec<PathBuf>,
) -> Result<(), Box<dyn Error>> {
    let resolved_dir = match directory.canonicalize() {
        Ok(resolved_dir) => resolved_dir,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if !resolved_dir.starts_with(root) {
        return Err(format!(
            "desktop shell directory links outside the installation: {}",
            directory.display()
        )
        .into());
    }
    let entries = match std::fs::read_dir(&resolved_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let path = entry?.path();
        let metadata = std::fs::symlink_metadata(&path)?;
        if metadata.is_dir() {
            desktop_shell_executables(root, &path, executables)?;
            continue;
        }
        let linked = metadata.file_type().is_symlink();
        let is_exe = path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"));
        if !linked && !is_exe {
            continue;
        }
        let resolved = match path.canonicalize() {
            Ok(resolved) => resolved,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !resolved.starts_with(root) {
            return Err(format!(
                "desktop shell file links outside the installation: {}",
                path.display()
            )
            .into());
        }
        if is_exe && resolved.is_file() {
            executables.push(resolved);
        }
    }
    Ok(())
}

pub(crate) fn prepare(root: &Path) -> Result<(), Box<dyn Error>> {
    let executables = installation_executables(root)?;
    #[cfg(target_os = "windows")]
    {
        codexhost_platform::shutdown_processes_for_executables(&executables)?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = executables;
        Err("installer process shutdown is supported on Windows only".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT_DIRECTORY: AtomicUsize = AtomicUsize::new(0);

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "codexhost-prepare-install-{}-{}",
                std::process::id(),
                NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn file(&self, relative: &str) -> PathBuf {
            let file = self.0.join(relative);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, "fixture").unwrap();
            file.canonicalize().unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn first_install_has_no_process_targets() {
        let fixture = Fixture::new();
        assert!(
            installation_executables(&fixture.0.join("missing"))
                .unwrap()
                .is_empty()
        );
        assert!(installation_executables(&fixture.0).unwrap().is_empty());
    }

    #[test]
    fn dispatches_the_installer_command_without_requiring_an_existing_installation() {
        let fixture = Fixture::new();
        let result = crate::run(&[
            "prepare-install".into(),
            "--install-root".into(),
            fixture.0.join("new").to_string_lossy().into_owned(),
        ]);
        if cfg!(target_os = "windows") {
            result.unwrap();
        } else {
            assert!(
                result
                    .unwrap_err()
                    .to_string()
                    .contains("supported on Windows only")
            );
        }
    }

    #[test]
    fn selects_only_known_executables_in_the_requested_installation() {
        assert!(EXECUTABLES.contains(&"libexec/codexhost-chrome-host.exe"));
        let fixture = Fixture::new();
        let mut expected = EXECUTABLES
            .iter()
            .map(|file| fixture.file(&format!("target/{file}")))
            .collect::<Vec<_>>();
        expected.sort();
        fixture.file("other/runtime/node.exe");
        fixture.file("target/runtime/other.exe");
        fixture.file("target/app/plugins/other/node.exe");
        assert_eq!(
            installation_executables(&fixture.0.join("target")).unwrap(),
            expected
        );
    }

    #[test]
    fn includes_every_executable_below_the_desktop_shell_directory() {
        let fixture = Fixture::new();
        let mut expected = vec![
            fixture.file("libexec/codexhost-shell/codexhost-shell.exe"),
            fixture.file("libexec/codexhost-shell/chrome_crashpad_handler.EXE"),
            fixture.file("libexec/codexhost-shell/resources/helpers/helper.exe"),
            fixture.file("libexec/codexhost-shell.exe"),
        ];
        expected.sort();
        fixture.file("libexec/codexhost-shell/resources/app/main.cjs");
        fixture.file("libexec/codexhost-shell/ffmpeg.dll");
        fs::create_dir_all(fixture.0.join("libexec/codexhost-shell/locales.exe")).unwrap();
        assert_eq!(installation_executables(&fixture.0).unwrap(), expected);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_desktop_shell_links_that_escape_the_installation() {
        let fixture = Fixture::new();
        let outside = fixture.file("outside/evil.exe");
        let installation = fixture.0.join("target");
        let shell = installation.join("libexec/codexhost-shell");
        fs::create_dir_all(&shell).unwrap();
        let inside = fixture.file("target/libexec/codexhost-shell/codexhost-shell.exe");
        // A link to an executable inside the installation is followed once.
        std::os::unix::fs::symlink(&inside, shell.join("alias.exe")).unwrap();
        assert_eq!(
            installation_executables(&installation).unwrap(),
            vec![inside.clone()]
        );

        std::os::unix::fs::symlink(&outside, shell.join("escape.exe")).unwrap();
        assert!(installation_executables(&installation).is_err());
        fs::remove_file(shell.join("escape.exe")).unwrap();

        std::os::unix::fs::symlink(outside.parent().unwrap(), shell.join("linked-dir")).unwrap();
        assert!(installation_executables(&installation).is_err());
        fs::remove_file(shell.join("linked-dir")).unwrap();

        // A dangling symlink cannot refer to a running executable and must not abort scanning.
        std::os::unix::fs::symlink(shell.join("missing.exe"), shell.join("dangling.exe")).unwrap();
        assert_eq!(
            installation_executables(&installation).unwrap(),
            vec![inside.clone()]
        );
        fs::remove_file(shell.join("dangling.exe")).unwrap();

        // The shell directory itself may not be a link out of the installation.
        fs::remove_dir_all(&shell).unwrap();
        std::os::unix::fs::symlink(outside.parent().unwrap(), &shell).unwrap();
        assert!(installation_executables(&installation).is_err());
    }

    #[test]
    fn includes_the_optional_desktop_shell_as_a_shutdown_target() {
        let fixture = Fixture::new();
        let shell = fixture.file("libexec/codexhost-shell.exe");
        assert_eq!(installation_executables(&fixture.0).unwrap(), vec![shell]);
    }

    #[test]
    fn rejects_relative_roots_and_non_directory_roots() {
        assert!(installation_executables(Path::new("relative")).is_err());
        let fixture = Fixture::new();
        assert!(installation_executables(&fixture.file("not-a-directory")).is_err());
    }

    #[test]
    fn rejects_an_executable_path_that_is_a_directory() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.0.join("runtime/node.exe")).unwrap();
        assert!(installation_executables(&fixture.0).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_executable_links_outside_the_installation() {
        let fixture = Fixture::new();
        let other = fixture.file("other/node.exe");
        let installation = fixture.0.join("target");
        fs::create_dir_all(installation.join("runtime")).unwrap();
        std::os::unix::fs::symlink(other, installation.join("runtime/node.exe")).unwrap();
        assert!(installation_executables(&installation).is_err());
    }
}
