use std::env;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

const DESKTOP_SHELL_PATH_ENV: &str = "CODEXHOST_DESKTOP_SHELL_PATH";

#[derive(Debug, PartialEq, Eq)]
pub struct InstalledResources {
    pub shim: PathBuf,
    pub node: PathBuf,
    pub host_runtime: PathBuf,
    pub web_runtime: PathBuf,
    pub desktop_controller: PathBuf,
    pub renderer_extension: PathBuf,
    pub console_server: PathBuf,
    pub desktop_shell: Option<PathBuf>,
    /// Shell code handed to a runtime that does not carry its own: the npm
    /// package's `app/desktop-shell` or the checkout's `apps/desktop-shell`.
    /// `None` when `desktop_shell` is a bundled shell with built-in code.
    pub desktop_shell_app_dir: Option<PathBuf>,
    /// The npm package's `app/desktop-shell-runtime.json`.
    pub desktop_shell_runtime_manifest: Option<PathBuf>,
    pub screenshot_helper: Option<PathBuf>,
}

impl InstalledResources {
    /// A desktop shell is bundled, or an npm package can install its runtime.
    pub fn desktop_shell_available(&self) -> bool {
        self.desktop_shell.is_some()
            || (self.desktop_shell_app_dir.is_some()
                && self.desktop_shell_runtime_manifest.is_some())
    }

    pub fn from_current_executable() -> Result<Self, String> {
        let executable = env::current_exe()
            .map_err(|error| format!("cannot locate the codexhost executable: {error}"))?;
        Self::from_executable(&executable)
    }

    pub fn from_executable(executable: &Path) -> Result<Self, String> {
        Self::from_executable_with_shell_override(
            executable,
            env::var_os(DESKTOP_SHELL_PATH_ENV).map(PathBuf::from),
        )
    }

    fn from_executable_with_shell_override(
        executable: &Path,
        shell_override: Option<PathBuf>,
    ) -> Result<Self, String> {
        if !executable.is_absolute() {
            return Err(format!(
                "codexhost executable path must be absolute: {}",
                executable.display()
            ));
        }

        let mut resources = match Self::from_source_checkout(executable) {
            Some(resources) => resources,
            None => Self::from_installed_layout(executable)?,
        };
        if let Some(path) = shell_override.filter(|path| path.is_absolute() && path.is_file()) {
            resources.desktop_shell = Some(path);
            resources.desktop_shell_app_dir = shell_app_directory(executable);
        }
        Ok(resources)
    }

    fn from_installed_layout(executable: &Path) -> Result<Self, String> {
        let executable_directory = executable.parent().ok_or_else(|| {
            format!(
                "codexhost executable has no installation directory: {}",
                executable.display()
            )
        })?;
        let installation_root = executable_directory.parent().ok_or_else(|| {
            format!(
                "codexhost executable must be installed below an installation root: {}",
                executable.display()
            )
        })?;
        let macos_bundle = executable_directory.file_name() == Some(OsStr::new("MacOS"))
            && installation_root.file_name() == Some(OsStr::new("Contents"));
        let (resource_root, bin) = if macos_bundle {
            (
                installation_root.join("Resources"),
                executable_directory.to_path_buf(),
            )
        } else {
            (
                installation_root.to_path_buf(),
                installation_root.join("bin"),
            )
        };
        let executable_suffix = env::consts::EXE_SUFFIX;
        let shell_name = format!("codexhost-shell{executable_suffix}");
        let desktop_shell = [
            macos_bundle
                .then(|| installation_root.join("Helpers/CodexHost.app/Contents/MacOS/CodexHost")),
            Some(resource_root.join("libexec/CodexHost.app/Contents/MacOS/CodexHost")),
            Some(
                resource_root
                    .join("libexec/codexhost-shell")
                    .join(&shell_name),
            ),
            Some(resource_root.join("libexec").join(&shell_name)),
            Some(bin.join(shell_name)),
        ]
        .into_iter()
        .flatten()
        .find(|path| path.is_file());
        let desktop_shell_app_dir = desktop_shell
            .is_none()
            .then(|| resource_root.join("app/desktop-shell"))
            .filter(|path| path.is_dir());
        let desktop_shell_runtime_manifest =
            Some(resource_root.join(codexhost_platform::RUNTIME_MANIFEST_RELATIVE))
                .filter(|path| path.is_file());

        Ok(Self {
            shim: resource_root
                .join("libexec")
                .join(format!("codexhost-shim{executable_suffix}")),
            node: resource_root
                .join("runtime")
                .join(format!("node{executable_suffix}")),
            host_runtime: resource_root.join("app/host-runtime.mjs"),
            web_runtime: resource_root.join("app/web-server.mjs"),
            desktop_controller: resource_root.join("app/desktop-controller.mjs"),
            renderer_extension: resource_root.join("app/renderer-extension.js"),
            console_server: resource_root.join("app/console-server.mjs"),
            desktop_shell,
            desktop_shell_app_dir,
            desktop_shell_runtime_manifest,
            screenshot_helper: cfg!(target_os = "windows")
                .then(|| resource_root.join("libexec/codexhost-screenshot.exe")),
        })
    }

    fn from_source_checkout(executable: &Path) -> Option<Self> {
        let (repository_root, build_directory) = source_checkout_layout(executable)?;
        let executable_suffix = env::consts::EXE_SUFFIX;

        let shell_name = format!("codexhost-shell{executable_suffix}");
        let profile = build_directory.file_name()?;
        let shell_app = repository_root.join("apps/desktop-shell");
        let development_electron = shell_app.join(DEVELOPMENT_ELECTRON);
        let (desktop_shell, desktop_shell_app_dir) = if development_electron.is_file() {
            (Some(development_electron), Some(shell_app))
        } else {
            let shell = [
                build_directory.join(&shell_name),
                shell_app
                    .join("src-tauri/target")
                    .join(profile)
                    .join(&shell_name),
            ]
            .into_iter()
            .find(|path| path.is_file());
            (shell, None)
        };
        let packed_web_runtime =
            repository_root.join("packages/web-server/dist/codexhost-web/app/server.mjs");
        let web_runtime = if packed_web_runtime.is_file() {
            packed_web_runtime
        } else {
            repository_root.join("packages/web-server/dist/main.js")
        };
        Some(Self {
            shim: build_directory.join(format!("codexhost-shim{executable_suffix}")),
            node: PathBuf::from(format!("node{executable_suffix}")),
            host_runtime: repository_root.join("packages/host-runtime/dist/main.js"),
            web_runtime,
            desktop_controller: repository_root
                .join("packages/desktop-control/dist/release-main.js"),
            renderer_extension: repository_root
                .join("packages/renderer-extension/dist/production.js"),
            console_server: repository_root.join("packages/console-server/dist/main.js"),
            desktop_shell,
            desktop_shell_app_dir,
            desktop_shell_runtime_manifest: None,
            screenshot_helper: cfg!(target_os = "windows")
                .then(|| build_directory.join("codexhost-screenshot.exe")),
        })
    }
}

/// The local Electron that `npm install` places in `apps/desktop-shell`.
const DEVELOPMENT_ELECTRON: &str = if cfg!(target_os = "macos") {
    "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
} else if cfg!(target_os = "windows") {
    "node_modules/electron/dist/electron.exe"
} else {
    "node_modules/electron/dist/electron"
};

/// Shell code for an overriding shell executable: the checkout's
/// `apps/desktop-shell` or the installation's `app/desktop-shell`.
fn shell_app_directory(executable: &Path) -> Option<PathBuf> {
    let directory = match source_checkout_layout(executable) {
        Some((repository_root, _)) => repository_root.join("apps/desktop-shell"),
        None => {
            let executable_directory = executable.parent()?;
            let installation_root = executable_directory.parent()?;
            if executable_directory.file_name() == Some(OsStr::new("MacOS"))
                && installation_root.file_name() == Some(OsStr::new("Contents"))
            {
                installation_root.join("Resources/app/desktop-shell")
            } else {
                installation_root.join("app/desktop-shell")
            }
        }
    };
    directory.is_dir().then_some(directory)
}

pub fn is_source_checkout_build(executable: &Path) -> bool {
    source_checkout_layout(executable).is_some()
}

pub fn current_executable_is_source_checkout_build() -> bool {
    env::current_exe().is_ok_and(|executable| is_source_checkout_build(&executable))
}

pub fn inherited_npm_node() -> Option<OsString> {
    if current_executable_is_source_checkout_build() {
        None
    } else {
        env::var_os(crate::NPM_NODE_PATH_ENV)
    }
}

pub fn resolve_executable_on_path(executable: &Path) -> Option<PathBuf> {
    resolve_executable_in_path(executable, env::var_os("PATH").as_deref())
}

fn resolve_executable_in_path(executable: &Path, path: Option<&OsStr>) -> Option<PathBuf> {
    let path = path?;
    env::split_paths(path).find_map(|directory| {
        let candidate = std::path::absolute(directory.join(executable)).ok()?;
        let metadata = candidate.metadata().ok()?;
        if !metadata.is_file() {
            return None;
        }
        #[cfg(unix)]
        if rustix::fs::access(&candidate, rustix::fs::Access::EXEC_OK).is_err() {
            return None;
        }
        Some(candidate)
    })
}

fn source_checkout_layout(executable: &Path) -> Option<(PathBuf, PathBuf)> {
    let build_directory = executable.parent()?;
    let profile = build_directory.file_name()?;
    if profile != OsStr::new("debug") && profile != OsStr::new("release") {
        return None;
    }
    let target_directory = build_directory.parent()?;
    if target_directory.file_name() != Some(OsStr::new("target")) {
        return None;
    }
    let repository_root = target_directory.parent()?;
    Some((repository_root.to_path_buf(), build_directory.to_path_buf()))
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use super::InstalledResources;
    use crate::{HOST_NODE_PATH_ENV, HOST_RUNTIME_PATH_ENV};

    #[test]
    fn resolves_resources_from_a_release_bin_directory() {
        let root = env::temp_dir().join("codexhost release");
        let executable = root
            .join("bin")
            .join(format!("codexhost{}", env::consts::EXE_SUFFIX));

        assert_eq!(
            InstalledResources::from_installed_layout(&executable).expect("release layout"),
            InstalledResources {
                shim: root
                    .join("libexec")
                    .join(format!("codexhost-shim{}", env::consts::EXE_SUFFIX)),
                node: root
                    .join("runtime")
                    .join(format!("node{}", env::consts::EXE_SUFFIX)),
                host_runtime: root.join("app/host-runtime.mjs"),
                web_runtime: root.join("app/web-server.mjs"),
                desktop_controller: root.join("app/desktop-controller.mjs"),
                renderer_extension: root.join("app/renderer-extension.js"),
                console_server: root.join("app/console-server.mjs"),
                desktop_shell: None,
                desktop_shell_app_dir: None,
                desktop_shell_runtime_manifest: None,
                screenshot_helper: cfg!(target_os = "windows")
                    .then(|| root.join("libexec/codexhost-screenshot.exe")),
            }
        );
    }

    #[test]
    fn resolves_resources_from_a_macos_bundle_contents_directory() {
        let contents = env::temp_dir().join("codexhost.app/Contents");
        let executable = contents
            .join("MacOS")
            .join(format!("codexhost{}", env::consts::EXE_SUFFIX));

        assert_eq!(
            InstalledResources::from_executable(&executable)
                .expect("macOS application layout")
                .host_runtime,
            contents.join("Resources/app/host-runtime.mjs")
        );
    }

    #[test]
    fn resolves_resources_from_a_source_checkout() {
        let root = env::temp_dir().join("codexhost source checkout");
        let executable = root
            .join("target/debug")
            .join(format!("codexhost{}", env::consts::EXE_SUFFIX));

        assert_eq!(
            InstalledResources::from_source_checkout(&executable).expect("source checkout"),
            InstalledResources {
                shim: root
                    .join("target/debug")
                    .join(format!("codexhost-shim{}", env::consts::EXE_SUFFIX)),
                node: PathBuf::from(format!("node{}", env::consts::EXE_SUFFIX)),
                host_runtime: root.join("packages/host-runtime/dist/main.js"),
                web_runtime: root.join("packages/web-server/dist/main.js"),
                desktop_controller: root.join("packages/desktop-control/dist/release-main.js"),
                renderer_extension: root.join("packages/renderer-extension/dist/production.js"),
                console_server: root.join("packages/console-server/dist/main.js"),
                desktop_shell: None,
                desktop_shell_app_dir: None,
                desktop_shell_runtime_manifest: None,
                screenshot_helper: cfg!(target_os = "windows")
                    .then(|| root.join("target/debug/codexhost-screenshot.exe")),
            }
        );
    }

    #[test]
    fn source_checkout_ignores_inherited_host_paths() {
        const CHILD: &str = "CODEXHOST_TEST_SOURCE_HOST_PATHS";
        let root = env::temp_dir().join("codexhost source overrides");
        if env::var_os(CHILD).is_none() {
            let status = Command::new(env::current_exe().unwrap())
                .args([
                    "--exact",
                    "installation_layout::tests::source_checkout_ignores_inherited_host_paths",
                ])
                .env(CHILD, "1")
                .env(HOST_NODE_PATH_ENV, root.join("custom/node"))
                .env(HOST_RUNTIME_PATH_ENV, root.join("custom/host-runtime.mjs"))
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        for profile in ["debug", "release"] {
            let executable = root.join("target").join(profile).join("codexhost");
            let resources = InstalledResources::from_executable(&executable).unwrap();
            assert!(
                resources.host_runtime == root.join("packages/host-runtime/dist/main.js"),
                "source Host Runtime must come from the checkout"
            );
            assert!(
                resources.node == Path::new(&format!("node{}", env::consts::EXE_SUFFIX)),
                "source Node must not use the inherited Host Node"
            );
        }
    }

    #[test]
    fn finds_shell_in_installed_and_source_layouts_and_prefers_a_valid_override() {
        use std::fs;

        let root = env::temp_dir().join(format!("codexhost-shell-layout-{}", std::process::id()));
        let shell = format!("codexhost-shell{}", env::consts::EXE_SUFFIX);
        for (launcher_dir, shell_rel) in [
            ("install/bin", format!("install/bin/{shell}")),
            ("install/bin", format!("install/libexec/{shell}")),
            (
                "install/bin",
                format!("install/libexec/codexhost-shell/{shell}"),
            ),
            (
                "install/bin",
                "install/libexec/CodexHost.app/Contents/MacOS/CodexHost".to_string(),
            ),
            (
                "codexhost.app/Contents/MacOS",
                format!("codexhost.app/Contents/MacOS/{shell}"),
            ),
            (
                "codexhost.app/Contents/MacOS",
                format!("codexhost.app/Contents/Resources/libexec/{shell}"),
            ),
            (
                "codexhost.app/Contents/MacOS",
                "codexhost.app/Contents/Helpers/CodexHost.app/Contents/MacOS/CodexHost".to_string(),
            ),
            ("target/debug", format!("target/debug/{shell}")),
            ("target/release", format!("target/release/{shell}")),
        ] {
            let launcher = root.join(launcher_dir).join("codexhost");
            let candidate = root.join(&shell_rel);
            fs::create_dir_all(candidate.parent().unwrap()).unwrap();
            fs::write(&candidate, "fixture").unwrap();
            let locate = |override_path| {
                InstalledResources::from_executable_with_shell_override(&launcher, override_path)
                    .unwrap()
                    .desktop_shell
            };
            assert_eq!(locate(None), Some(candidate.clone()));
            for invalid in [PathBuf::from(&shell), root.clone(), root.join("missing")] {
                assert_eq!(locate(Some(invalid)), Some(candidate.clone()));
            }
            let custom = root.join("custom-shell");
            fs::write(&custom, "fixture").unwrap();
            assert_eq!(locate(Some(custom.clone())), Some(custom));
            fs::remove_file(candidate).unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn finds_shell_in_the_tauri_workspace_after_checking_the_launcher_build_directory() {
        use std::fs;

        let root = env::temp_dir().join(format!("codexhost-shell-tauri-{}", std::process::id()));
        let shell = format!("codexhost-shell{}", env::consts::EXE_SUFFIX);
        for profile in ["debug", "release"] {
            let build = root.join("target").join(profile);
            let launcher = build.join("codexhost");
            let sibling = build.join(&shell);
            let tauri_shell = root
                .join("apps/desktop-shell/src-tauri/target")
                .join(profile)
                .join(&shell);
            fs::create_dir_all(tauri_shell.parent().unwrap()).unwrap();
            fs::write(&tauri_shell, "fixture").unwrap();
            let locate = || {
                InstalledResources::from_source_checkout(&launcher)
                    .unwrap()
                    .desktop_shell
            };
            assert_eq!(locate(), Some(tauri_shell));
            fs::create_dir_all(build).unwrap();
            fs::write(&sibling, "fixture").unwrap();
            assert_eq!(locate(), Some(sibling));
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn npm_layout_offers_the_runtime_manifest_and_shell_code_until_a_shell_is_bundled() {
        use std::fs;

        let root = env::temp_dir().join(format!("codexhost-npm-shell-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let launcher = root.join("bin/codexhost");
        let manifest = root.join("app/desktop-shell-runtime.json");
        let app = root.join("app/desktop-shell");
        fs::create_dir_all(&app).unwrap();
        fs::write(&manifest, "{}").unwrap();
        let locate = |shell_override| {
            InstalledResources::from_executable_with_shell_override(&launcher, shell_override)
                .unwrap()
        };
        let npm = locate(None);
        assert_eq!(npm.desktop_shell, None);
        assert_eq!(npm.desktop_shell_app_dir, Some(app.clone()));
        assert_eq!(npm.desktop_shell_runtime_manifest, Some(manifest.clone()));
        assert!(npm.desktop_shell_available());

        // A cached skeleton passed as an override still receives the shell code.
        let cached = root.join("cache/codexhost-shell");
        fs::create_dir_all(cached.parent().unwrap()).unwrap();
        fs::write(&cached, "fixture").unwrap();
        let overridden = locate(Some(cached.clone()));
        assert_eq!(overridden.desktop_shell, Some(cached));
        assert_eq!(overridden.desktop_shell_app_dir, Some(app));

        let bundled = root
            .join("libexec/codexhost-shell")
            .join(format!("codexhost-shell{}", env::consts::EXE_SUFFIX));
        fs::create_dir_all(bundled.parent().unwrap()).unwrap();
        fs::write(&bundled, "fixture").unwrap();
        let installer = locate(None);
        assert_eq!(installer.desktop_shell, Some(bundled));
        assert_eq!(installer.desktop_shell_app_dir, None);
        fs::remove_file(&manifest).unwrap();
        fs::remove_dir_all(root.join("libexec")).unwrap();
        assert!(!locate(None).desktop_shell_available());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn source_checkout_prefers_the_development_electron_with_the_shell_app_directory() {
        use std::fs;

        let root = env::temp_dir().join(format!("codexhost-dev-electron-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let launcher = root.join("target/debug/codexhost");
        let legacy = root
            .join("target/debug")
            .join(format!("codexhost-shell{}", env::consts::EXE_SUFFIX));
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, "fixture").unwrap();
        let source = || InstalledResources::from_source_checkout(&launcher).unwrap();
        assert_eq!(source().desktop_shell, Some(legacy));
        assert_eq!(source().desktop_shell_app_dir, None);

        let app = root.join("apps/desktop-shell");
        let electron = app.join(super::DEVELOPMENT_ELECTRON);
        fs::create_dir_all(electron.parent().unwrap()).unwrap();
        fs::write(&electron, "fixture").unwrap();
        assert_eq!(source().desktop_shell, Some(electron));
        assert_eq!(source().desktop_shell_app_dir, Some(app));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn source_checkout_prefers_packed_web_runtime_when_present() {
        use std::fs;

        let root = env::temp_dir().join(format!(
            "codexhost-packed-web-layout-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let executable = root
            .join("target/debug")
            .join(format!("codexhost{}", env::consts::EXE_SUFFIX));
        let fallback = root.join("packages/web-server/dist/main.js");
        let packed = root.join("packages/web-server/dist/codexhost-web/app/server.mjs");

        assert_eq!(
            InstalledResources::from_source_checkout(&executable)
                .unwrap()
                .web_runtime,
            fallback
        );

        fs::create_dir_all(packed.parent().unwrap()).unwrap();
        fs::write(&packed, "fixture").unwrap();
        assert_eq!(
            InstalledResources::from_source_checkout(&executable)
                .unwrap()
                .web_runtime,
            packed
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_a_relative_executable_path() {
        let error = InstalledResources::from_executable(Path::new("bin/codexhost"))
            .expect_err("relative executable must fail");
        assert!(error.contains("must be absolute"));
    }

    #[cfg(unix)]
    #[test]
    fn path_lookup_skips_candidates_without_effective_execute_permission() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        if rustix::process::getuid().as_raw() == 0 {
            return;
        }

        let root = env::temp_dir().join(format!("codexhost-path-exec-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let unexecutable_dir = root.join("first");
        let executable_dir = root.join("second");
        fs::create_dir_all(&unexecutable_dir).unwrap();
        fs::create_dir_all(&executable_dir).unwrap();

        let bad_node = unexecutable_dir.join("node");
        fs::write(&bad_node, "not executable by owner").unwrap();
        fs::set_permissions(&bad_node, fs::Permissions::from_mode(0o641)).unwrap();

        let good_node = executable_dir.join("node");
        fs::write(&good_node, "executable by owner").unwrap();
        fs::set_permissions(&good_node, fs::Permissions::from_mode(0o700)).unwrap();

        let path = env::join_paths([&unexecutable_dir, &executable_dir]).unwrap();
        assert_eq!(
            super::resolve_executable_in_path(Path::new("node"), Some(path.as_os_str())),
            Some(good_node)
        );

        let only_bad = env::join_paths([&unexecutable_dir]).unwrap();
        assert_eq!(
            super::resolve_executable_in_path(Path::new("node"), Some(only_bad.as_os_str())),
            None
        );

        fs::remove_dir_all(root).unwrap();
    }
}
