//! Opt-in Start menu entry for the unpackaged Desktop taskbar group.
//! No window properties or changes to the independent shell's shortcut.
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use windows::Win32::Storage::EnhancedStorage::PKEY_AppUserModel_ID;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, IPersistFile};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{
    IShellLinkW, SHCNE_CREATE, SHCNE_DELETE, SHCNF_PATHW, SHChangeNotify, ShellLink,
};
use windows::core::{HSTRING, Interface};

use super::{ComApartment, PlatformError, windows_error};
use crate::installation::{registered_desktop_icon, sha256_file};
use crate::node_entrypoint_path;

pub struct WindowsTaskbarShortcut {
    link: PathBuf,
    target: PathBuf,
    cache: PathBuf,
}

impl WindowsTaskbarShortcut {
    pub fn new(menu: &Path, target: &Path) -> Result<Self, PlatformError> {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute())
            .ok_or_else(|| PlatformError::Invalid("LOCALAPPDATA is unavailable".into()))?;
        Ok(Self {
            link: menu.join("ChatGPT (codexhost).lnk"),
            target: node_entrypoint_path(target),
            cache: local.join(r"codexhost\desktop-taskbar"),
        })
    }

    pub fn install(&self) -> Result<(), PlatformError> {
        if !self.target.is_file() {
            return Err(PlatformError::NotFound(
                "Requires the Windows installer with codexhost-start.exe".into(),
            ));
        }
        if self.link.try_exists()? && self.icon().try_exists()? {
            return self.verify_ownership();
        }
        self.create(&registered_desktop_icon()?)
    }

    fn icon(&self) -> PathBuf {
        self.cache.join("desktop.ico")
    }

    fn staged_link(&self) -> PathBuf {
        self.cache.join("staged.lnk")
    }

    // A manual workaround can have exactly the same name and AppID. Match the
    // installing launcher and both files, tolerating a manually deleted file.
    fn verify_ownership(&self) -> Result<(), PlatformError> {
        let owner = fs::read_to_string(self.cache.join("owner")).unwrap_or_default();
        let mut lines = owner.lines();
        let staged = self.staged_link();
        if lines.next() == Some(self.target.to_string_lossy().as_ref())
            && lines.next() == Some(self.link.to_string_lossy().as_ref())
            && let (Some(link), Some(icon)) = (lines.next(), lines.next())
            && (!self.link.try_exists()? || sha256_file(&self.link)? == link)
            && (!self.icon().try_exists()? || sha256_file(&self.icon())? == icon)
            && (!staged.try_exists()? || sha256_file(&staged)? == link)
        {
            return Ok(());
        }
        Err(PlatformError::Invalid(format!(
            "Refusing to change an unmanaged or modified shortcut: {}",
            self.link.display()
        )))
    }

    fn create(&self, source: &Path) -> Result<(), PlatformError> {
        let icon = fs::read(source)?;
        if !icon.starts_with(&[0, 0, 1, 0]) {
            return Err(PlatformError::Invalid("Invalid Desktop icon".into()));
        }
        // Recover an incomplete pair only after locating the new package icon.
        self.remove()?;
        fs::create_dir_all(self.link.parent().expect("Start menu directory"))?;
        fs::create_dir_all(self.cache.parent().expect("cache directory"))?;
        fs::create_dir(&self.cache)?;
        let staged = self.staged_link();
        let result = (|| {
            fs::write(self.icon(), icon)?;
            self.save_link(&staged)?;
            let owner = format!(
                "{}\n{}\n{}\n{}",
                self.target.display(),
                self.link.display(),
                sha256_file(&staged)?,
                sha256_file(&self.icon())?
            );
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
            self.notify(true);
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
            self.notify(false);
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

    fn save_link(&self, path: &Path) -> Result<(), PlatformError> {
        let root = self.target.ancestors().nth(2).ok_or_else(|| {
            PlatformError::Invalid("Invalid codexhost installation directory".into())
        })?;
        let _apartment = ComApartment::initialize()?;
        let result = || -> windows::core::Result<()> {
            // SAFETY: COM is initialized and each HSTRING lives through the call.
            unsafe {
                let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
                link.SetPath(&HSTRING::from(self.target.as_os_str()))?;
                // Resolve relative to the final Start menu location, not the staging directory.
                link.SetRelativePath(&HSTRING::from(self.link.as_os_str()), 0)?;
                link.SetWorkingDirectory(&HSTRING::from(root.as_os_str()))?;
                link.SetIconLocation(&HSTRING::from(self.icon().as_os_str()), 0)?;
                let props: IPropertyStore = link.cast()?;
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

    fn notify(&self, created: bool) {
        let path = HSTRING::from(self.link.as_os_str());
        // SAFETY: SHCNF_PATHW takes a null-terminated path valid during this call.
        unsafe {
            SHChangeNotify(
                if created { SHCNE_CREATE } else { SHCNE_DELETE },
                SHCNF_PATHW,
                Some(path.as_ptr().cast()),
                None,
            );
        }
    }
}

#[test]
fn taskbar_shortcut_survives_package_removal_and_preserves_user_edits() {
    let root = crate::temporary_directory("desktop-taskbar");
    let source = root.join("package.ico");
    let shortcut = WindowsTaskbarShortcut {
        link: root.join("menu/ChatGPT (codexhost).lnk"),
        target: std::env::current_exe().unwrap(),
        cache: root.join("cache"),
    };
    let icon = b"\0\0\x01\0fixture";
    fs::write(&source, icon).unwrap();
    shortcut.create(&source).unwrap();
    fs::remove_file(&source).unwrap();
    assert_eq!(fs::read(shortcut.icon()).unwrap(), icon);
    shortcut.verify_ownership().unwrap();

    let other_menu = WindowsTaskbarShortcut {
        link: root.join("other/ChatGPT (codexhost).lnk"),
        target: shortcut.target.clone(),
        cache: shortcut.cache.clone(),
    };
    assert!(other_menu.remove().is_err());
    assert!(shortcut.icon().exists());
    fs::remove_file(&shortcut.link).unwrap();
    assert!(shortcut.remove().unwrap());
    assert!(!shortcut.cache.exists());
    fs::write(&source, icon).unwrap();
    shortcut.create(&source).unwrap();
    let original = fs::read(&shortcut.link).unwrap();
    fs::write(&shortcut.link, b"user edit").unwrap();
    assert!(shortcut.remove().is_err());
    assert_eq!(fs::read(&shortcut.link).unwrap(), b"user edit");
    fs::write(&shortcut.link, original).unwrap();
    fs::remove_file(shortcut.icon()).unwrap();
    assert!(shortcut.remove().unwrap());
    assert!(!shortcut.link.exists() && !shortcut.cache.exists());
    fs::remove_dir_all(root).unwrap();
}
