//! Locate, or install without asking, the desktop shell runtime of an npm
//! installation.
//!
//! npm platform packages ship only the shell code (`app/desktop-shell`) and a
//! runtime manifest. The signed Electron runtime is shared across codexhost
//! versions in the runtime cache. A ready cache is used directly without
//! starting Node; a missing one is installed by `runtime-installer.mjs` under
//! an exclusive lock so concurrent launches download it once. The Launcher
//! itself carries no HTTP, TLS or archive code.
use std::error::Error;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::Command;

use codexhost_platform::{
    DesktopShellRuntimeManifest, RUNTIME_INSTALL_LOCK_FILE, current_runtime_target,
    runtime_cache_root,
};
use fs2::FileExt;

use crate::desktop_shell::ShellLaunch;
use crate::installation_layout::InstalledResources;

const INSTALLER_SCRIPT: &str = "runtime-installer.mjs";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuntimeDemand {
    /// Use an installed runtime only: resident tray and background launches.
    Cached,
    /// Install a missing runtime without asking: foreground graphical launches.
    Install,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedShell {
    pub launch: ShellLaunch,
    pub from_cache: bool,
}

/// The desktop shell to start: a bundled or development shell, or the npm
/// runtime from the shared cache. `Ok(None)` when none is available for this
/// demand; an error when an attempted installation failed.
pub fn desktop_shell(
    installed: &InstalledResources,
    data: &Path,
    demand: RuntimeDemand,
) -> Result<Option<ShellLaunch>, Box<dyn Error>> {
    Ok(desktop_shell_with_origin(installed, data, demand)?.map(|resolved| resolved.launch))
}

/// Resolves the desktop shell and reports whether it came from an existing
/// runtime cache hit (which can be force-repaired on launch failure).
pub fn desktop_shell_with_origin(
    installed: &InstalledResources,
    data: &Path,
    demand: RuntimeDemand,
) -> Result<Option<ResolvedShell>, Box<dyn Error>> {
    resolve_with_origin(
        installed,
        &runtime_cache_root(data),
        demand,
        crate::services::graphical_session(),
        |request, force| run_installer(installed, request, force),
    )
}

/// Forces a one-time reinstall of the npm desktop runtime cache, returning
/// `Ok(None)` when the installation does not use a downloadable runtime or is headless.
pub fn repair_desktop_shell(
    installed: &InstalledResources,
    data: &Path,
) -> Result<Option<ShellLaunch>, Box<dyn Error>> {
    if installed.desktop_shell.is_some() || !crate::services::graphical_session() {
        return Ok(None);
    }
    let Some(request) = RuntimeRequest::from_installation(installed, &runtime_cache_root(data))?
    else {
        return Ok(None);
    };
    request
        .ensure_installed(true, |request, force| {
            run_installer(installed, request, force)
        })
        .map(Some)
}

/// `codexhost app --install-runtime [--force]`.
pub fn install_command(force: bool) -> Result<(), Box<dyn Error>> {
    let installed = InstalledResources::from_current_executable()?;
    if let Some(shell) = &installed.desktop_shell {
        println!(
            "The desktop shell is included in this installation: {}",
            shell.display()
        );
        return Ok(());
    }
    let data =
        crate::startup_record::data_directory().ok_or("User data directory is unavailable")?;
    let request = RuntimeRequest::from_installation(&installed, &runtime_cache_root(&data))?
        .ok_or("This installation does not declare a downloadable desktop runtime")?;
    if !crate::services::graphical_session() {
        return Err("The desktop runtime is installed only from a graphical session".into());
    }
    let launch = match request.cached().filter(|_| !force) {
        Some(launch) => launch,
        None => request.ensure_installed(force, |request, force| {
            run_installer(&installed, request, force)
        })?,
    };
    println!(
        "Desktop runtime {} is ready: {}",
        request.manifest.runtime_version,
        launch.executable.display()
    );
    Ok(())
}

#[cfg(test)]
fn resolve(
    installed: &InstalledResources,
    cache_root: &Path,
    demand: RuntimeDemand,
    graphical: bool,
    install: impl FnOnce(&RuntimeRequest, bool) -> Result<(), Box<dyn Error>>,
) -> Result<Option<ShellLaunch>, Box<dyn Error>> {
    Ok(
        resolve_with_origin(installed, cache_root, demand, graphical, install)?
            .map(|resolved| resolved.launch),
    )
}

fn resolve_with_origin(
    installed: &InstalledResources,
    cache_root: &Path,
    demand: RuntimeDemand,
    graphical: bool,
    install: impl FnOnce(&RuntimeRequest, bool) -> Result<(), Box<dyn Error>>,
) -> Result<Option<ResolvedShell>, Box<dyn Error>> {
    if let Some(executable) = &installed.desktop_shell {
        return Ok(Some(ResolvedShell {
            launch: ShellLaunch {
                executable: executable.clone(),
                app_dir: installed.desktop_shell_app_dir.clone(),
            },
            from_cache: false,
        }));
    }
    let Some(request) = RuntimeRequest::from_installation(installed, cache_root)? else {
        return Ok(None);
    };
    if let Some(launch) = request.cached() {
        return Ok(Some(ResolvedShell {
            launch,
            from_cache: true,
        }));
    }
    // SSH and display-less sessions never download a desktop runtime.
    if demand == RuntimeDemand::Cached || !graphical {
        return Ok(None);
    }
    request.ensure_installed(false, install).map(|launch| {
        Some(ResolvedShell {
            launch,
            from_cache: false,
        })
    })
}

struct RuntimeRequest {
    manifest_path: PathBuf,
    manifest: DesktopShellRuntimeManifest,
    app_dir: PathBuf,
    cache_root: PathBuf,
    version_directory: PathBuf,
}

impl RuntimeRequest {
    fn from_installation(
        installed: &InstalledResources,
        cache_root: &Path,
    ) -> Result<Option<Self>, Box<dyn Error>> {
        let (Some(manifest_path), Some(app_dir)) = (
            &installed.desktop_shell_runtime_manifest,
            &installed.desktop_shell_app_dir,
        ) else {
            return Ok(None);
        };
        let manifest = DesktopShellRuntimeManifest::read(manifest_path)?;
        let target = current_runtime_target().unwrap_or("unsupported");
        if manifest.target != target {
            return Err(format!(
                "the desktop runtime manifest targets {}, but this computer needs {target}",
                manifest.target
            )
            .into());
        }
        Ok(Some(Self {
            version_directory: manifest.cache_directory(cache_root),
            manifest_path: manifest_path.clone(),
            manifest,
            app_dir: app_dir.clone(),
            cache_root: cache_root.to_path_buf(),
        }))
    }

    fn cached(&self) -> Option<ShellLaunch> {
        self.manifest
            .ready_executable(&self.version_directory)
            .map(|executable| ShellLaunch {
                executable,
                app_dir: Some(self.app_dir.clone()),
            })
    }

    /// Installs under `.runtime-install.lock`, rechecking the cache after the
    /// lock is held so a concurrent launch that finished first is reused.
    fn ensure_installed(
        &self,
        force: bool,
        install: impl FnOnce(&Self, bool) -> Result<(), Box<dyn Error>>,
    ) -> Result<ShellLaunch, Box<dyn Error>> {
        fs::create_dir_all(&self.cache_root)?;
        let lock = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(self.cache_root.join(RUNTIME_INSTALL_LOCK_FILE))?;
        if lock.try_lock_exclusive().is_err() {
            eprintln!(
                "codexhost: waiting for another codexhost to finish installing the desktop runtime"
            );
            lock.lock_exclusive()?;
        }
        if !force && let Some(launch) = self.cached() {
            return Ok(launch);
        }
        install(self, force)?;
        self.cached().ok_or_else(|| {
            format!(
                "the desktop runtime installer finished but {} is not a usable runtime",
                self.version_directory.display()
            )
            .into()
        })
    }

    fn installer_command(&self, node: &Path, force: bool) -> Command {
        let mut command = Command::new(node);
        command
            .args(crate::NODE_RUNTIME_ARGS)
            .arg(self.app_dir.join(INSTALLER_SCRIPT))
            .arg("--manifest")
            .arg(&self.manifest_path)
            .arg("--cache-dir")
            .arg(&self.version_directory);
        if force {
            command.arg("--force");
        }
        // Downloads follow the system proxy like every networked Node service.
        command.envs(codexhost_platform::proxy_environment());
        command
    }
}

fn run_installer(
    installed: &InstalledResources,
    request: &RuntimeRequest,
    force: bool,
) -> Result<(), Box<dyn Error>> {
    if !request.app_dir.join(INSTALLER_SCRIPT).is_file() {
        return Err(format!(
            "{INSTALLER_SCRIPT} is missing from {}",
            request.app_dir.display()
        )
        .into());
    }
    let node = crate::resolve_default_node(crate::default_node_with_npm(
        installed.node.clone(),
        crate::installation_layout::inherited_npm_node(),
    ))?;
    eprintln!(
        "codexhost: downloading the desktop runtime {} (first launch only)",
        request.manifest.runtime_version
    );
    let status = request.installer_command(&node, force).status()?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("the desktop runtime installer exited with {status}").into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};
    use std::thread;
    use std::time::Duration;

    use serde_json::json;

    struct Fixture {
        root: PathBuf,
        installed: InstalledResources,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "codexhost-runtime-delivery-{name}-{}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&root);
            let app = root.join("pkg/app/desktop-shell");
            fs::create_dir_all(&app).unwrap();
            let manifest = root.join("pkg/app/desktop-shell-runtime.json");
            fs::write(&manifest, Self::manifest().to_string()).unwrap();
            let installed = installed(&root);
            Self { root, installed }
        }

        fn manifest() -> serde_json::Value {
            json!({
                "schemaVersion": 1, "runtimeVersion": "45.8.2-1", "electronVersion": "45.8.2",
                "target": current_runtime_target().unwrap(),
                "assetName": "runtime.tar.gz", "archiveFormat": "tar.gz",
                "executableRelativePath": "shell/codexhost-shell", "size": 1,
                "sha256": "ab".repeat(32), "mirrors": { "github": "https://example.invalid/r" }
            })
        }

        fn cache(&self) -> PathBuf {
            self.root.join("cache")
        }

        fn request(&self) -> RuntimeRequest {
            RuntimeRequest::from_installation(&self.installed, &self.cache())
                .unwrap()
                .unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn installed(root: &Path) -> InstalledResources {
        InstalledResources {
            shim: root.join("shim"),
            node: root.join("node"),
            host_runtime: root.join("host.mjs"),
            web_runtime: root.join("web.mjs"),
            desktop_controller: root.join("controller.mjs"),
            renderer_extension: root.join("renderer.js"),
            console_server: root.join("console.mjs"),
            desktop_shell: None,
            desktop_shell_app_dir: Some(root.join("pkg/app/desktop-shell")),
            desktop_shell_runtime_manifest: Some(root.join("pkg/app/desktop-shell-runtime.json")),
            screenshot_helper: None,
        }
    }

    /// What `runtime-installer.mjs` leaves behind on success.
    fn install_fixture(request: &RuntimeRequest) {
        let executable = request.version_directory.join("shell/codexhost-shell");
        let bundle_dir = executable.parent().unwrap();
        let app_dir = bundle_dir.join("resources/app");
        fs::create_dir_all(&app_dir).unwrap();
        fs::write(&executable, "runtime").unwrap();
        fs::write(app_dir.join("bootstrap.cjs"), "module.exports = {};").unwrap();
        fs::write(app_dir.join("package.json"), "{\"main\":\"bootstrap.cjs\"}").unwrap();
        fs::write(bundle_dir.join("resources.pak"), "pak").unwrap();
        fs::write(bundle_dir.join("icudtl.dat"), "icu").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(
            request.version_directory.join(".runtime-ready.json"),
            json!({
                "schemaVersion": 1, "runtimeVersion": "45.8.2-1", "electronVersion": "45.8.2",
                "target": current_runtime_target().unwrap(), "sha256": "ab".repeat(32),
                "executableRelativePath": "shell/codexhost-shell",
                "installedAt": "2026-12-23T16:00:00Z"
            })
            .to_string(),
        )
        .unwrap();
    }

    fn never_install(_: &RuntimeRequest, _: bool) -> Result<(), Box<dyn Error>> {
        panic!("the runtime installer must not run");
    }

    #[test]
    fn uses_a_bundled_shell_or_a_ready_cache_without_running_the_installer() {
        let fixture = Fixture::new("hit");
        let cache = fixture.cache();
        let resolve_with = |installed: &InstalledResources, demand, graphical| {
            resolve(installed, &cache, demand, graphical, never_install).unwrap()
        };
        assert_eq!(
            resolve_with(&fixture.installed, RuntimeDemand::Cached, true),
            None
        );
        assert_eq!(
            resolve_with(&fixture.installed, RuntimeDemand::Install, false),
            None,
            "headless sessions never download"
        );

        let request = fixture.request();
        fs::create_dir_all(&request.version_directory).unwrap();
        install_fixture(&request);
        let launch = resolve_with(&fixture.installed, RuntimeDemand::Cached, false).unwrap();
        assert_eq!(
            launch.executable,
            request
                .version_directory
                .join("shell/codexhost-shell")
                .canonicalize()
                .unwrap()
        );
        assert_eq!(launch.app_dir, fixture.installed.desktop_shell_app_dir);

        let mut bundled = installed(&fixture.root);
        bundled.desktop_shell = Some(fixture.root.join("libexec/codexhost-shell"));
        bundled.desktop_shell_app_dir = None;
        assert_eq!(
            resolve_with(&bundled, RuntimeDemand::Install, true),
            Some(ShellLaunch::bundled(
                fixture.root.join("libexec/codexhost-shell")
            ))
        );
    }

    #[test]
    fn concurrent_launches_install_the_runtime_once_under_the_lock() {
        let fixture = Arc::new(Fixture::new("lock"));
        let installs = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(2));
        let workers = (0..2)
            .map(|_| {
                let (fixture, installs, barrier) =
                    (fixture.clone(), installs.clone(), barrier.clone());
                thread::spawn(move || {
                    barrier.wait();
                    resolve(
                        &fixture.installed,
                        &fixture.cache(),
                        RuntimeDemand::Install,
                        true,
                        |request, force| {
                            assert!(!force);
                            installs.fetch_add(1, Ordering::SeqCst);
                            thread::sleep(Duration::from_millis(200));
                            install_fixture(request);
                            Ok(())
                        },
                    )
                    .unwrap()
                    .unwrap()
                })
            })
            .collect::<Vec<_>>();
        let launches = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(installs.load(Ordering::SeqCst), 1);
        assert_eq!(launches[0], launches[1]);
        assert!(fixture.cache().join(".runtime-install.lock").is_file());
    }

    #[test]
    fn failed_or_incomplete_installs_report_errors_and_release_the_lock() {
        let fixture = Fixture::new("failure");
        type Install<'a> = &'a dyn Fn(&RuntimeRequest) -> Result<(), Box<dyn Error>>;
        let attempt = |install: Install| {
            resolve(
                &fixture.installed,
                &fixture.cache(),
                RuntimeDemand::Install,
                true,
                |request, _| install(request),
            )
        };
        let error = attempt(&|_| Err("network unreachable".into())).unwrap_err();
        assert!(error.to_string().contains("network unreachable"));
        let error = attempt(&|_| Ok(())).unwrap_err();
        assert!(error.to_string().contains("not a usable runtime"));
        // The lock was released: a retry installs and succeeds.
        let launch = attempt(&|request| {
            install_fixture(request);
            Ok(())
        })
        .unwrap();
        assert!(launch.is_some());

        let request = fixture.request();
        let reinstalled = AtomicUsize::new(0);
        request
            .ensure_installed(true, |request, force| {
                assert!(force);
                reinstalled.fetch_add(1, Ordering::SeqCst);
                install_fixture(request);
                Ok(())
            })
            .unwrap();
        assert_eq!(reinstalled.load(Ordering::SeqCst), 1, "--force reinstalls");
    }

    #[test]
    fn rejects_a_manifest_for_another_platform() {
        let fixture = Fixture::new("target");
        let mut manifest = Fixture::manifest();
        manifest["target"] = json!("plan9-mips");
        fs::write(
            fixture
                .installed
                .desktop_shell_runtime_manifest
                .as_ref()
                .unwrap(),
            manifest.to_string(),
        )
        .unwrap();
        let error = resolve(
            &fixture.installed,
            &fixture.cache(),
            RuntimeDemand::Install,
            true,
            never_install,
        )
        .unwrap_err();
        assert!(error.to_string().contains("plan9-mips"));
    }

    #[test]
    fn installer_command_runs_the_package_script_with_networked_node_flags() {
        let fixture = Fixture::new("command");
        let request = fixture.request();
        let command = request.installer_command(Path::new("/node"), true);
        assert_eq!(command.get_program(), "/node");
        let args = command.get_args().collect::<Vec<_>>();
        let app = fixture.installed.desktop_shell_app_dir.as_ref().unwrap();
        assert_eq!(
            args,
            [
                std::ffi::OsStr::new("--disable-warning=UNDICI-EHPA"),
                std::ffi::OsStr::new("--use-system-ca"),
                app.join("runtime-installer.mjs").as_os_str(),
                std::ffi::OsStr::new("--manifest"),
                fixture
                    .installed
                    .desktop_shell_runtime_manifest
                    .as_ref()
                    .unwrap()
                    .as_os_str(),
                std::ffi::OsStr::new("--cache-dir"),
                fixture
                    .cache()
                    .join(format!(
                        "electron-45.8.2-1-{}",
                        current_runtime_target().unwrap()
                    ))
                    .as_os_str(),
                std::ffi::OsStr::new("--force"),
            ]
        );
    }
}
