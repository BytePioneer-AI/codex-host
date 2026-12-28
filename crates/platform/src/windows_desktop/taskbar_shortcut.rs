//! Managed Start menu entry for the unpackaged Desktop taskbar group.
//! No window properties or changes to the independent shell's shortcut.
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use windows::Win32::Storage::EnhancedStorage::{
    PKEY_AppUserModel_ExcludeFromShowInNewInstall, PKEY_AppUserModel_ID,
};
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, CoCreateInstance, IPersistFile, STGM_READ,
};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{
    IShellLinkW, SHCNE_CREATE, SHCNE_DELETE, SHCNE_ID, SHCNE_UPDATEITEM, SHCNF_PATHW,
    SHChangeNotify, ShellLink,
};
use windows::core::{HSTRING, Interface};

use super::{ComApartment, PlatformError, windows_error};
use crate::installation::sha256_file;
use crate::node_entrypoint_path;
use crate::windows_command_line::windows_command_line;
use crate::windows_shortcut_path::{
    windows_shortcut_working_directory, windows_working_directory_matches,
};

pub struct WindowsTaskbarShortcut {
    link: PathBuf,
    // The native launcher owns the entry even when several npm installs share Node.
    target: PathBuf,
    npm: Option<(PathBuf, PathBuf)>,
    cache: PathBuf,
}

struct ManagedFiles {
    target_changed: bool,
    npm_record: Option<String>,
    link_hash: String,
    icon_hash: Option<String>,
}

impl WindowsTaskbarShortcut {
    pub fn new(
        menu: &Path,
        launcher: &Path,
        npm: Option<(PathBuf, PathBuf)>,
    ) -> Result<Self, PlatformError> {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute())
            .ok_or_else(|| PlatformError::Invalid("LOCALAPPDATA is unavailable".into()))?;
        let launcher = node_entrypoint_path(launcher);
        let start = launcher.with_file_name("codexhost-start.exe");
        let (target, npm) = if start.is_file() {
            (start, None)
        } else {
            (launcher, npm)
        };
        Ok(Self {
            link: menu.join("ChatGPT (codexhost).lnk"),
            target,
            npm,
            cache: local.join(r"codexhost\desktop-taskbar"),
        })
    }

    /// Reuse the resolved executable for both Store and unpacked Desktop layouts.
    pub fn sync(&self, desktop: &Path) -> Result<(), PlatformError> {
        if let Some((node, wrapper)) = &self.npm
            && [node, wrapper]
                .iter()
                .any(|path| !path.is_absolute() || !path.is_file())
        {
            return Err(PlatformError::Invalid("Missing npm Node or wrapper".into()));
        }
        let source = desktop
            .with_file_name("resources")
            .join("chatgpt-app-light.ico");
        let icon = fs::read(source)?;
        if !icon.starts_with(&[0, 0, 1, 0]) {
            return Err(PlatformError::Invalid("Invalid Desktop icon".into()));
        }
        let linked = self.link.try_exists()?;
        if !linked && !self.cache.try_exists()? {
            return self.create(&icon);
        }
        let managed = self.verify_ownership()?;
        // Running the bare npm package binary must not downgrade its managed entry.
        if !managed.target_changed && managed.npm_record.is_some() && self.npm.is_none() {
            return Err(PlatformError::Invalid(
                "Run codexhost through its npm wrapper".into(),
            ));
        }
        let expected_working_dir = self.expected_working_directory()?;
        if !linked
            || managed.target_changed
            || managed.npm_record != self.npm_record()
            || !windows_working_directory_matches(
                &self.read_working_directory(&self.link)?,
                &expected_working_dir,
            )
        {
            return self.create(&icon);
        }
        let hash = format!("sha256:{:x}", Sha256::digest(&icon));
        if managed.icon_hash.as_ref() == Some(&hash) {
            return Ok(());
        }

        // Leave the working link in place. Accept either managed icon during
        // replacement so an interrupted refresh can be retried safely.
        let owner = self.owner_record(&managed.link_hash, &hash);
        if let Some(old) = &managed.icon_hash {
            self.replace("owner", format!("{owner}\n{old}").as_bytes())?;
        } else {
            self.replace("owner", owner.as_bytes())?;
        }
        self.replace("desktop.ico", &icon)?;
        self.notify(SHCNE_UPDATEITEM);
        if managed.icon_hash.is_some() {
            self.replace("owner", owner.as_bytes())?;
        }
        Ok(())
    }

    fn replace(&self, name: &str, bytes: &[u8]) -> io::Result<()> {
        let temp = self
            .cache
            .join(format!("{name}.{}.tmp", std::process::id()));
        let mut file = File::create_new(&temp)?;
        let written = file.write_all(bytes);
        drop(file);
        let result = written.and_then(|()| fs::rename(&temp, self.cache.join(name)));
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }

    fn npm_record(&self) -> Option<String> {
        self.npm
            .as_ref()
            .map(|(node, wrapper)| format!("npm:{}\t{}", node.display(), wrapper.display()))
    }

    fn owner_record(&self, link: &str, icon: &str) -> String {
        let mut record = format!(
            "{}\n{}\n{link}\n{icon}",
            self.target.display(),
            self.link.display()
        );
        if let Some(npm) = self.npm_record() {
            record.push('\n');
            record.push_str(&npm);
        }
        record
    }

    fn icon(&self) -> PathBuf {
        self.cache.join("desktop.ico")
    }

    fn staged_link(&self) -> PathBuf {
        self.cache.join("staged.lnk")
    }

    // A manual workaround can have exactly the same name and AppID. Match the
    // installing launcher and both files, tolerating a manually deleted file.
    fn verify_ownership(&self) -> Result<ManagedFiles, PlatformError> {
        let owner = fs::read_to_string(self.cache.join("owner")).unwrap_or_default();
        let mut lines = owner.lines().peekable();
        let staged = self.staged_link();
        // The GUI helper can appear or disappear during an in-place update.
        // Never take over an entry belonging to another installation.
        let target = Path::new(lines.next().unwrap_or_default());
        let target_changed = target != self.target;
        let same_install = target.parent() == self.target.parent()
            && matches!(
                target.file_name().and_then(|s| s.to_str()),
                Some("codexhost.exe" | "codexhost-start.exe")
            );
        if (!target_changed || same_install)
            && lines.next() == Some(self.link.to_string_lossy().as_ref())
            && let (Some(link), Some(icon)) = (lines.next(), lines.next())
            && (!self.link.try_exists()? || sha256_file(&self.link)? == link)
            && (!staged.try_exists()? || sha256_file(&staged)? == link)
        {
            // An interrupted icon refresh may leave an extra hash after this optional line.
            let npm = lines.next_if(|line| line.starts_with("npm:"));
            let cached = self
                .icon()
                .try_exists()?
                .then(|| sha256_file(&self.icon()))
                .transpose()?;
            if cached
                .as_deref()
                .is_none_or(|value| value == icon || Some(value) == lines.next())
            {
                return Ok(ManagedFiles {
                    target_changed,
                    npm_record: npm.map(str::to_owned),
                    link_hash: link.to_owned(),
                    icon_hash: cached,
                });
            }
        }
        Err(PlatformError::Invalid(format!(
            "Refusing to change an unmanaged or modified shortcut: {}",
            self.link.display()
        )))
    }

    fn create(&self, icon: &[u8]) -> Result<(), PlatformError> {
        // Recover an incomplete pair only after locating the new package icon.
        self.remove()?;
        fs::create_dir_all(self.link.parent().expect("Start menu directory"))?;
        fs::create_dir_all(self.cache.parent().expect("cache directory"))?;
        fs::create_dir(&self.cache)?;
        let staged = self.staged_link();
        let result = (|| {
            fs::write(self.icon(), icon)?;
            self.save_link(&staged)?;
            let owner = self.owner_record(&sha256_file(&staged)?, &sha256_file(&self.icon())?);
            fs::write(self.cache.join("owner"), owner)?;
            let bytes = fs::read(&staged)?;
            let mut dest = File::create_new(&self.link)?;
            if let Err(error) = dest.write_all(&bytes) {
                drop(dest);
                let _ = fs::remove_file(&self.link);
                return Err(PlatformError::Io(error));
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = self.clean_cache();
        } else {
            let _ = fs::remove_file(staged);
            self.notify(SHCNE_CREATE);
        }
        result
    }

    pub fn remove(&self) -> Result<bool, PlatformError> {
        let present = self.link.try_exists()?;
        if !present && !self.cache.try_exists()? {
            return Ok(false);
        }
        self.verify_ownership()?;
        if present {
            fs::remove_file(&self.link)?;
            self.notify(SHCNE_DELETE);
        }
        self.clean_cache()?;
        Ok(true)
    }

    fn clean_cache(&self) -> io::Result<()> {
        // Keep the ownership record until no staged or unrelated files can block cleanup.
        for file in [self.staged_link(), self.icon()] {
            if file.try_exists()? {
                fs::remove_file(file)?;
            }
        }
        let owner = self.cache.join("owner");
        for entry in fs::read_dir(&self.cache)? {
            if entry?.path() != owner {
                return Err(io::ErrorKind::DirectoryNotEmpty.into());
            }
        }
        if owner.try_exists()? {
            fs::remove_file(owner)?;
        }
        fs::remove_dir(&self.cache)
    }

    fn expected_working_directory(&self) -> Result<PathBuf, PlatformError> {
        let bin = self.target.parent().ok_or_else(|| {
            PlatformError::Invalid("Invalid codexhost installation directory".into())
        })?;
        let root = bin.parent().unwrap_or(bin);
        let stable = self.cache.parent().unwrap_or(&self.cache);
        Ok(windows_shortcut_working_directory(
            root,
            self.npm.is_some(),
            stable,
        ))
    }

    fn read_working_directory(&self, path: &Path) -> Result<PathBuf, PlatformError> {
        let _apartment = ComApartment::initialize()?;
        let result = || -> windows::core::Result<PathBuf> {
            // SAFETY: COM is initialized and the HSTRING / buffer live through each call.
            unsafe {
                let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
                link.cast::<IPersistFile>()?
                    .Load(&HSTRING::from(path.as_os_str()), STGM_READ)?;
                let mut buffer = vec![0_u16; 4096];
                link.GetWorkingDirectory(&mut buffer)?;
                let len = buffer
                    .iter()
                    .position(|&unit| unit == 0)
                    .unwrap_or(buffer.len());
                Ok(PathBuf::from(OsString::from_wide(&buffer[..len])))
            }
        };
        result().map_err(|e| windows_error("cannot read Desktop taskbar shortcut", e))
    }

    fn save_link(&self, path: &Path) -> Result<(), PlatformError> {
        let working_dir = self.expected_working_directory()?;
        let _apartment = ComApartment::initialize()?;
        let result = || -> windows::core::Result<()> {
            // SAFETY: COM is initialized and each HSTRING lives through the call.
            unsafe {
                let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
                if let Some((node, wrapper)) = &self.npm {
                    let args = windows_command_line(&[
                        wrapper.as_os_str().to_owned(),
                        "--start-menu".into(),
                    ]);
                    link.SetPath(&HSTRING::from(node.as_os_str()))?;
                    link.SetArguments(&HSTRING::from(args.as_os_str()))?;
                } else {
                    link.SetPath(&HSTRING::from(self.target.as_os_str()))?;
                    if self
                        .target
                        .file_name()
                        .is_some_and(|name| name != "codexhost-start.exe")
                    {
                        link.SetArguments(&HSTRING::from("--start-menu"))?;
                    }
                }
                // Resolve relative to the final Start menu location, not the staging directory.
                link.SetRelativePath(&HSTRING::from(self.link.as_os_str()), 0)?;
                link.SetWorkingDirectory(&HSTRING::from(working_dir.as_os_str()))?;
                link.SetIconLocation(&HSTRING::from(self.icon().as_os_str()), 0)?;
                let props: IPropertyStore = link.cast()?;
                props.SetValue(
                    &PKEY_AppUserModel_ExcludeFromShowInNewInstall,
                    &PROPVARIANT::from(true),
                )?;
                props.SetValue(
                    &PKEY_AppUserModel_ID,
                    &PROPVARIANT::from("com.openai.codex"),
                )?;
                props.Commit()?;
                link.cast::<IPersistFile>()?
                    .Save(&HSTRING::from(path.as_os_str()), true)
            }
        };
        result().map_err(|e| windows_error("cannot create Desktop taskbar shortcut", e))
    }

    fn notify(&self, event: SHCNE_ID) {
        let path = HSTRING::from(self.link.as_os_str());
        // SAFETY: SHCNF_PATHW takes a null-terminated path valid during this call.
        unsafe {
            SHChangeNotify(event, SHCNF_PATHW, Some(path.as_ptr().cast()), None);
        }
    }
}

#[test]
fn taskbar_shortcut_survives_package_removal_and_preserves_user_edits() {
    use std::os::windows::fs::OpenOptionsExt;

    let root = crate::temporary_directory("desktop-taskbar");
    let desktop = root.join("ChatGPT.exe");
    fs::create_dir(root.join("resources")).unwrap();
    let source = root.join("resources/chatgpt-app-light.ico");
    let shortcut = WindowsTaskbarShortcut {
        link: root.join("menu/ChatGPT (codexhost).lnk"),
        target: std::env::current_exe().unwrap(),
        npm: None,
        cache: root.join("cache"),
    };
    let icon = b"\0\0\x01\0fixture";
    fs::write(&source, icon).unwrap();
    shortcut.sync(&desktop).unwrap();
    fs::remove_file(&source).unwrap();
    assert_eq!(fs::read(shortcut.icon()).unwrap(), icon);
    shortcut.verify_ownership().unwrap();

    let other_menu = WindowsTaskbarShortcut {
        link: root.join("other/ChatGPT (codexhost).lnk"),
        target: shortcut.target.clone(),
        npm: None,
        cache: shortcut.cache.clone(),
    };
    assert!(other_menu.remove().is_err());
    assert!(shortcut.icon().exists());
    fs::remove_file(&shortcut.link).unwrap();
    assert!(shortcut.remove().unwrap());
    assert!(!shortcut.cache.exists());
    fs::write(&source, icon).unwrap();
    shortcut.sync(&desktop).unwrap();
    let original = fs::read(&shortcut.link).unwrap();
    let updated = b"\0\0\x01\0updated";
    fs::write(&source, updated).unwrap();
    // A reader denying delete access must not strand a new owner and an old icon.
    let reader = File::options()
        .read(true)
        .share_mode(1)
        .open(shortcut.icon())
        .unwrap();
    assert!(shortcut.sync(&desktop).is_err());
    drop(reader);
    assert_eq!(fs::read(shortcut.icon()).unwrap(), icon);
    shortcut.sync(&desktop).unwrap();
    assert_eq!(fs::read(shortcut.icon()).unwrap(), updated);
    assert_eq!(fs::read(&shortcut.link).unwrap(), original);
    fs::write(shortcut.icon(), b"custom icon").unwrap();
    assert!(shortcut.sync(&desktop).is_err());
    assert_eq!(fs::read(shortcut.icon()).unwrap(), b"custom icon");
    fs::write(shortcut.icon(), updated).unwrap();
    fs::write(&shortcut.link, b"user edit").unwrap();
    assert!(shortcut.sync(&desktop).is_err());
    assert!(shortcut.remove().is_err());
    assert_eq!(fs::read(&shortcut.link).unwrap(), b"user edit");
    fs::write(&shortcut.link, original).unwrap();
    fs::remove_file(shortcut.icon()).unwrap();
    shortcut.sync(&desktop).unwrap();
    assert_eq!(fs::read(shortcut.icon()).unwrap(), updated);
    fs::remove_file(shortcut.icon()).unwrap();
    assert!(shortcut.remove().unwrap());
    assert!(!shortcut.link.exists() && !shortcut.cache.exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn npm_taskbar_shortcut_uses_stable_cwd_and_refreshes_stale_link() {
    let root = crate::temporary_directory("desktop-taskbar-npm-cwd");
    let desktop = root.join("ChatGPT.exe");
    fs::create_dir(root.join("resources")).unwrap();
    let icon = b"\0\0\x01\0fixture";
    fs::write(root.join("resources/chatgpt-app-light.ico"), icon).unwrap();
    let npm_pkg = root.join(r"npm\node_modules\@codexhost\cli-win32-x64");
    let bin = npm_pkg.join("bin");
    let cli_bin = root.join(r"npm\node_modules\@codexhost\cli\bin");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&cli_bin).unwrap();
    let node = root.join("node.exe");
    let wrapper = cli_bin.join("codexhost.js");
    let target = bin.join("codexhost.exe");
    fs::write(&node, b"node").unwrap();
    fs::write(&wrapper, b"wrapper").unwrap();
    fs::write(&target, b"exe").unwrap();
    let stable = root.join(r"local\codexhost");
    let shortcut = WindowsTaskbarShortcut {
        link: root.join("menu/ChatGPT (codexhost).lnk"),
        target,
        npm: Some((node, wrapper)),
        cache: stable.join("desktop-taskbar"),
    };

    shortcut.sync(&desktop).unwrap();
    assert!(windows_working_directory_matches(
        &shortcut.read_working_directory(&shortcut.link).unwrap(),
        &stable
    ));

    // Simulate a pre-fix managed shortcut whose WorkingDirectory still points at cli-win32-x64.
    let _apartment = ComApartment::initialize().unwrap();
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap();
        link.SetWorkingDirectory(&HSTRING::from(npm_pkg.as_os_str()))
            .unwrap();
        link.cast::<IPersistFile>()
            .unwrap()
            .Save(&HSTRING::from(shortcut.link.as_os_str()), true)
            .unwrap();
    }
    let owner = shortcut.owner_record(
        &sha256_file(&shortcut.link).unwrap(),
        &sha256_file(&shortcut.icon()).unwrap(),
    );
    fs::write(shortcut.cache.join("owner"), owner).unwrap();

    shortcut.sync(&desktop).unwrap();
    assert!(windows_working_directory_matches(
        &shortcut.read_working_directory(&shortcut.link).unwrap(),
        &stable
    ));
    let refreshed = fs::read(&shortcut.link).unwrap();
    shortcut.sync(&desktop).unwrap();
    assert_eq!(fs::read(&shortcut.link).unwrap(), refreshed);
    fs::remove_dir_all(root).unwrap();
}
