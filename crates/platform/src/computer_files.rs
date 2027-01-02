//! Private local storage used by the paired computer service.
use crate::computer_move::exclusive;
use std::error::Error;
use std::fs::{self, OpenOptions};
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use std::path::Path;
use std::ptr::{addr_of, null_mut};
use windows::Win32::{
    Foundation::{HANDLE, HLOCAL, LocalFree},
    Globalization::GetOEMCP,
    Security::{
        Authorization::{GetSecurityInfo, SE_FILE_OBJECT, SetSecurityInfo},
        *,
    },
    Storage::FileSystem::*,
    System::{
        SystemServices::ACCESS_ALLOWED_ACE_TYPE,
        Threading::{GetCurrentProcess, OpenProcessToken},
    },
};
use windows::core::HSTRING;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

struct Descriptor(PSECURITY_DESCRIPTOR);
impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: GetSecurityInfo returns a single LocalAlloc allocation.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(self.0.0)));
        }
    }
}

// SAFETY: non-null SIDs must belong to live token buffers or security descriptors.
unsafe fn sid_matches(a: PSID, b: PSID) -> bool {
    // EqualSid reports inequality as FALSE without setting a useful last error.
    !a.0.is_null() && !b.0.is_null() && unsafe { EqualSid(a, b).is_ok() }
}

fn private_acl(path: &Path, directory: bool, create: bool) -> Result<()> {
    let mut rights = READ_CONTROL | FILE_READ_ATTRIBUTES;
    if create {
        rights |= WRITE_DAC | WRITE_OWNER;
    }
    let file = OpenOptions::new()
        .access_mode(rights.0)
        .custom_flags((FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).0)
        .open(path)?;
    let meta = file.metadata()?;
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 || meta.is_dir() != directory {
        return Err("Unexpected computer storage type".into());
    }
    if create
        && (if directory {
            fs::read_dir(path)?.next().is_some()
        } else {
            meta.len() != 0
        })
    {
        return Err("Expected empty computer storage".into());
    }
    let handle = HANDLE(file.as_raw_handle());
    let mut token = HANDLE::default();
    // SAFETY: token is owned until the query completes. Aligned storage holds
    // TOKEN_USER and TOKEN_OWNER and their SIDs throughout the ACL operations.
    let mut user = [0usize; 64];
    let mut acl = [0u32; 64];
    let flags = if directory {
        CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE
    } else {
        ACE_FLAGS(0)
    };
    unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        let _token = OwnedHandle::from_raw_handle(token.0);
        let mut needed = 0;
        GetTokenInformation(
            token,
            TokenUser,
            Some(user.as_mut_ptr().cast()),
            size_of_val(&user) as u32,
            &mut needed,
        )?;
        let user_sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        if create {
            let mut default_owner = [0usize; 64];
            GetTokenInformation(
                token,
                TokenOwner,
                Some(default_owner.as_mut_ptr().cast()),
                size_of_val(&default_owner) as u32,
                &mut needed,
            )?;
            let default_owner_sid = (*default_owner.as_ptr().cast::<TOKEN_OWNER>()).Owner;
            let mut owner = PSID::default();
            let mut descriptor = PSECURITY_DESCRIPTOR::default();
            GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                Some(&mut owner),
                None,
                None,
                None,
                Some(&mut descriptor),
            )
            .ok()?;
            let _descriptor = Descriptor(descriptor);
            if owner.0.is_null() {
                return Err("Missing storage owner".into());
            }
            let mut security = DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
            let new_owner = if sid_matches(owner, user_sid) {
                None
            } else if sid_matches(owner, default_owner_sid) {
                security |= OWNER_SECURITY_INFORMATION;
                Some(user_sid)
            } else {
                return Err(
                    "Storage owner matches neither the current user nor the token default owner"
                        .into(),
                );
            };
            let dacl = acl.as_mut_ptr().cast::<ACL>();
            InitializeAcl(dacl, size_of_val(&acl) as u32, ACL_REVISION)?;
            AddAccessAllowedAceEx(dacl, ACL_REVISION, flags, FILE_ALL_ACCESS.0, user_sid)?;
            SetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                security,
                new_owner,
                None,
                Some(dacl),
                None,
            )
            .ok()?;
        }
        // Owner, ACL and ACE pointers borrow the returned security descriptor.
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        let mut owner = PSID::default();
        let mut actual = null_mut();
        GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            Some(&mut owner),
            None,
            Some(&mut actual),
            None,
            Some(&mut descriptor),
        )
        .ok()?;
        let descriptor = Descriptor(descriptor);
        let mut control = 0;
        let mut revision = 0;
        GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision)?;
        if owner.0.is_null()
            || actual.is_null()
            || control & SE_DACL_PROTECTED.0 == 0
            || (*actual).AceCount != 1
        {
            return Err("Expected a protected single-user DACL".into());
        }
        if !sid_matches(owner, user_sid) {
            return Err("Computer storage is not owned by the current user".into());
        }
        let mut entry = null_mut();
        GetAce(actual, 0, &mut entry)?;
        let ace = entry.cast::<ACCESS_ALLOWED_ACE>();
        if (*ace).Header.AceType != ACCESS_ALLOWED_ACE_TYPE as u8
            || (*ace).Header.AceFlags != flags.0 as u8
            || (*ace).Mask != FILE_ALL_ACCESS.0
        {
            return Err("Unexpected computer storage permissions".into());
        }
        if !sid_matches(PSID(addr_of!((*ace).SidStart).cast_mut().cast()), user_sid) {
            return Err("Computer storage ACL trustee differs from the current user".into());
        }
    }
    Ok(())
}

// Compare the file index and volume together. Never infer identity from names alone.
fn file_id(file: &fs::File) -> Result<(u32, u32, u32)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle remains open for this query.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info)? };
    if info.nNumberOfLinks != 1 || (info.nFileIndexHigh == 0 && info.nFileIndexLow == 0) {
        return Err("Expected a unique file identity".into());
    }
    Ok((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}
fn regular(path: &Path) -> Result<fs::File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err("Expected regular file".into());
    }
    Ok(file)
}
type Permissions = (bool, Vec<Vec<u8>>);

struct FileDacl {
    _descriptor: Descriptor,
    acl: *mut ACL,
    permissions: Permissions,
}

fn dacl(file: &fs::File) -> Result<Permissions> {
    Ok(read_dacl(file)?.permissions)
}

fn read_dacl(file: &fs::File) -> Result<FileDacl> {
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    let mut acl = null_mut();
    // SAFETY: all ACEs borrow the returned descriptor and are copied before it is freed.
    unsafe {
        GetSecurityInfo(
            HANDLE(file.as_raw_handle()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut acl),
            None,
            Some(&mut descriptor),
        )
        .ok()?;
        let descriptor = Descriptor(descriptor);
        if acl.is_null() {
            return Err("Missing file DACL".into());
        }
        let mut control = 0;
        let mut revision = 0;
        GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision)?;
        let mut entries = Vec::new();
        for index in 0..(*acl).AceCount {
            let mut entry = null_mut();
            GetAce(acl, index.into(), &mut entry)?;
            let size = (*entry.cast::<ACE_HEADER>()).AceSize;
            entries.push(std::slice::from_raw_parts(entry.cast::<u8>(), size.into()).to_vec());
        }
        Ok(FileDacl {
            _descriptor: descriptor,
            acl,
            permissions: (control & SE_DACL_PROTECTED.0 != 0, entries),
        })
    }
}

// Some Windows versions prepend explicit copies of the inherited ACEs during
// ReplaceFileW. Leaving those copies in place would defeat later parent edits.
fn duplicated_inheritance(before: &Permissions, after: &Permissions) -> bool {
    let count = before.1.len();
    if before.0 || after.0 || count == 0 || after.1.len() != 2 * count {
        return false;
    }
    let (explicit, inherited) = after.1.split_at(count);
    if inherited != before.1.as_slice() {
        return false;
    }
    let flag = INHERITED_ACE.0 as u8;
    inherited.iter().zip(explicit).all(|(old, new)| {
        old.len() >= 2
            && old.len() == new.len()
            && old[1] & flag != 0
            && new[1] == old[1] & !flag
            && new[0] == old[0]
            && new[2..] == old[2..]
    })
}

fn verify_replacement_dacl(dest: &Path, actual: &fs::File, original: &FileDacl) -> Result<()> {
    let current = dacl(actual)?;
    if current == original.permissions {
        return Ok(());
    }
    if !duplicated_inheritance(&original.permissions, &current) {
        return Err("Unexpected replacement DACL, retaining recovery files".into());
    }

    // Request WRITE_DAC only for repair. Recheck the target on that same handle.
    let file = OpenOptions::new()
        .access_mode((READ_CONTROL | FILE_READ_ATTRIBUTES | WRITE_DAC).0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(dest)?;
    if file_id(&file)? != file_id(actual)? || dacl(&file)? != current {
        return Err("Replacement changed during DACL repair".into());
    }
    // SAFETY: original owns the descriptor backing its non-null ACL for the call.
    unsafe {
        SetSecurityInfo(
            HANDLE(file.as_raw_handle()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(original.acl),
            None,
        )
        .ok()?;
    }
    if dacl(&file)? != original.permissions {
        return Err("DACL restoration failed, retaining recovery files".into());
    }
    Ok(())
}

fn replace(
    dest: &Path,
    source: &Path,
    backup: &Path,
    commit: impl FnOnce() -> std::result::Result<(), u32>,
) -> Result<()> {
    use std::io::Read;
    // No replacement has been attempted if any preparation step fails.
    let prepare = || -> Result<_> {
        if dest == source || backup == dest || backup == source || backup.try_exists()? {
            return Err("Invalid backup path".into());
        }
        let original = regular(dest)?;
        let original_id = file_id(&original)?;
        let permissions = read_dacl(&original)?;
        let staged = regular(source)?;
        let staged_id = file_id(&staged)?;
        let mut data = Vec::new();
        staged.take(262145).read_to_end(&mut data)?;
        if data.len() > 262144 {
            return Err("Staged file too large".into());
        }

        drop(original);
        Ok((original_id, permissions, staged_id, data))
    };
    let (original_id, permissions, staged_id, data) = prepare().inspect_err(|error| {
        let code = error
            .downcast_ref::<std::io::Error>()
            .and_then(std::io::Error::raw_os_error)
            .or_else(|| {
                error
                    .downcast_ref::<windows::core::Error>()
                    .map(|err| err.code().0 & 0xffff)
            })
            .unwrap_or(0);
        eprintln!("computer-files:intact:{code}");
    })?;
    let matches_original =
        |path: &Path| regular(path).and_then(|f| file_id(&f)).ok() == Some(original_id);
    if let Err(code) = commit() {
        // 1175/1176 normally leave both names intact. 1177 may have moved the
        // original to backup. Even in the latter case never replace a newcomer.
        if matches!(code, 1175..=1177)
            && matches_original(backup)
            && dest.try_exists().is_ok_and(|exists| !exists)
        {
            let _ = exclusive(backup, dest);
        }
        let state = if matches_original(dest)
            && backup.try_exists().is_ok_and(|exists| !exists)
            && regular(source).and_then(|f| file_id(&f)).ok() == Some(staged_id)
        {
            "intact"
        } else {
            "unknown"
        };
        eprintln!("computer-files:{state}:{code}");
        return Err(format!("ReplaceFileW failed ({code}), recovery status {state}").into());
    }
    let actual = regular(dest)?;
    let mut committed = Vec::new();
    (&actual).take(262145).read_to_end(&mut committed)?;
    if file_id(&actual)? != staged_id
        || actual.metadata()?.len() != data.len() as u64
        || committed != data
        || !matches_original(backup)
        || source.try_exists()?
    {
        return Err("Replacement not verified, retaining recovery files".into());
    }
    verify_replacement_dacl(dest, &actual, &permissions)?;
    fs::remove_file(backup)?;
    Ok(())
}

pub fn windows_command(args: &[String]) -> Result<()> {
    match args {
        [op] if op == "oem-cp" => {
            println!("{}", unsafe { GetOEMCP() });
            Ok(())
        }
        [op, path] if Path::new(path).is_absolute() => match op.as_str() {
            "private-file" => private_acl(Path::new(path), false, true),
            "private-dir" => private_acl(Path::new(path), true, true),
            "verify-file" => private_acl(Path::new(path), false, false),
            _ => Err("Unknown storage operation".into()),
        },
        [op, dest, source, backup]
            if op == "replace"
                && Path::new(dest).is_absolute()
                && Path::new(dest).parent() == Path::new(source).parent()
                && Path::new(dest).parent() == Path::new(backup).parent() =>
        {
            replace(
                Path::new(dest),
                Path::new(source),
                Path::new(backup),
                || {
                    // SAFETY: all three HSTRINGs live through the call. ACL errors are fatal.
                    unsafe {
                        ReplaceFileW(
                            &HSTRING::from(dest.as_str()),
                            &HSTRING::from(source.as_str()),
                            &HSTRING::from(backup.as_str()),
                            REPLACE_FILE_FLAGS(0),
                            None,
                            None,
                        )
                    }
                    .map_err(|e| e.code().0 as u32 & 0xffff)
                },
            )
        }
        _ => Err("Invalid computer storage arguments".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_explicit_copies_are_repairable() {
        let inherited = vec![0, INHERITED_ACE.0 as u8, 4, 0];
        let before = (false, vec![inherited.clone()]);
        let mut after = (false, vec![vec![0, 0, 4, 0], inherited]);
        assert!(duplicated_inheritance(&before, &after));
        after.0 = true;
        assert!(!duplicated_inheritance(&before, &after));
        after.0 = false;
        after.1[0][2] ^= 1;
        assert!(!duplicated_inheritance(&before, &after));
        after.1.remove(0);
        assert!(!duplicated_inheritance(&before, &after));
    }

    #[test]
    fn private_storage_and_replacement() -> Result<()> {
        let root = std::env::temp_dir().join(format!("codexhost-acl-测试-{}", std::process::id()));
        fs::create_dir(&root)?;
        struct Cleanup<'a>(&'a Path);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(self.0);
            }
        }
        let _cleanup = Cleanup(&root);
        let inherited = root.join("inherited.txt");
        fs::write(&inherited, b"before")?;
        let permissions = dacl(&regular(&inherited)?)?;
        assert!(!permissions.0);
        assert!(!permissions.1.is_empty());
        assert!(
            permissions
                .1
                .iter()
                .all(|ace| ace[1] & INHERITED_ACE.0 as u8 != 0)
        );
        let staged = root.join("private.tmp");
        fs::write(&staged, b"")?;
        private_acl(&staged, false, true)?;
        fs::write(&staged, b"after")?;
        let saved = root.join("inherited.bak");
        let result = windows_command(&[
            "replace".into(),
            inherited.display().to_string(),
            staged.display().to_string(),
            saved.display().to_string(),
        ]);
        assert_eq!(dacl(&regular(&inherited)?)?, permissions);
        result?;
        assert_eq!(fs::read(&inherited)?, b"after");
        assert!(!staged.try_exists()?);
        assert!(!saved.try_exists()?);
        fs::remove_file(inherited)?;

        private_acl(&root, true, true)?;
        private_acl(&root, true, false)?;
        let file = root.join("模拟.txt");
        fs::write(&file, b"")?;
        // Inherited access alone does not qualify as a protected private key.
        assert!(private_acl(&file, false, false).is_err());
        private_acl(&file, false, true)?;
        fs::write(&file, b"before")?;
        assert!(private_acl(&file, false, true).is_err());
        private_acl(&file, false, false)?;
        let temp = root.join("replacement.tmp");
        fs::write(&temp, b"")?;
        private_acl(&temp, false, true)?;
        fs::write(&temp, b"after")?;
        let backup = root.join("original.bak");
        let busy = OpenOptions::new().read(true).share_mode(0).open(&file)?;
        let busy_error = replace(&file, &temp, &backup, || {
            panic!("busy target reached commit")
        })
        .unwrap_err();
        assert_eq!(
            busy_error
                .downcast_ref::<std::io::Error>()
                .unwrap()
                .raw_os_error(),
            Some(32)
        );
        drop(busy);
        assert_eq!(fs::read(&file)?, b"before");
        for code in [1175, 1176, 1177, 32, 9999] {
            assert!(
                replace(&file, &temp, &backup, || {
                    if code == 1177 {
                        fs::rename(&file, &backup).unwrap();
                    }
                    Err(code)
                })
                .is_err()
            );
            assert_eq!(fs::read(&file)?, b"before");
            assert_eq!(fs::read(&temp)?, b"after");
        }
        assert!(
            replace(&file, &temp, &backup, || {
                fs::rename(&file, &backup).unwrap();
                fs::write(&file, b"concurrent").unwrap();
                Err(1177)
            })
            .is_err()
        );
        assert_eq!(fs::read(&file)?, b"concurrent");
        assert_eq!(fs::read(&backup)?, b"before");
        fs::remove_file(&file)?;
        exclusive(&backup, &file)?;
        private_acl(&temp, false, false)?;
        windows_command(&[
            "replace".into(),
            file.display().to_string(),
            temp.display().to_string(),
            backup.display().to_string(),
        ])?;
        assert_eq!(fs::read(&file)?, b"after");
        assert!(!temp.exists());
        assert!(!backup.exists());
        private_acl(&file, false, false)?;
        Ok(())
    }
}
