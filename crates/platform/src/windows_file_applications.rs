//! Windows Shell association handlers for one file: listing with icons, and invoking one.
//!
//! Adapted from the PowerShell adapter in DeepSeek Harness `dsh-native-command` (MIT),
//! called natively here so no script host starts.

use std::collections::HashSet;
use std::ffi::c_void;
use std::io::Read;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, DeleteObject, GetDC, GetDIBits,
    GetObjectW, HGDIOBJ, ReleaseDC,
};
use windows::Win32::System::Com::{
    COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize, IDataObject,
};
use windows::Win32::UI::Shell::{
    ASSOC_FILTER_NONE, ASSOCF_NONE, ASSOCSTR, ASSOCSTR_APPID, ASSOCSTR_EXECUTABLE,
    ASSOCSTR_FRIENDLYAPPNAME, AssocQueryStringW, BHID_DataObject, IAssocHandler, IShellItem,
    SHAssocEnumHandlers, SHCreateItemFromParsingName, SHCreateThreadRef, SHDefExtractIconW,
    SHLoadIndirectString, SHSetInstanceExplorer, SHSetThreadRef,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DestroyIcon, DispatchMessageW, GetIconInfo, GetMessageW, HICON, ICONINFO, KillTimer, MSG,
    SetTimer, TranslateMessage,
};
use windows::core::{IUnknown, PCWSTR, PWSTR};

use crate::PlatformError;
use crate::file_applications::FileApplication;

const ICON_SIZE: u32 = 32;
/// Reject malformed or oversized bitmaps before allocating RGBA buffers.
const MAX_ICON_DIMENSION: u32 = 1024;
/// Packaged applications draw from PNG files; larger files are not sent as icons.
const MAX_PNG_ICON_BYTES: u64 = 256 * 1024;
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
/// Bounded below the Web server's launcher timeout so a leaking Shell handler cannot stall exit.
const SHELL_LIFETIME_TIMEOUT: Duration = Duration::from_secs(5);

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

fn platform_error(error: windows::core::Error) -> PlatformError {
    PlatformError::Io(std::io::Error::other(error))
}

/// Take ownership of a Shell-allocated string.
unsafe fn owned(text: PWSTR) -> String {
    if text.is_null() {
        return String::new();
    }
    let value = unsafe { text.to_string() }.unwrap_or_default();
    unsafe { CoTaskMemFree(Some(text.0 as *const c_void)) };
    value
}

struct Apartment;

impl Apartment {
    fn enter() -> Result<Self, PlatformError> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(platform_error)?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn extension(path: &Path) -> Option<Vec<u16>> {
    path.extension()
        .and_then(|value| value.to_str())
        .map(|value| wide(&format!(".{value}")))
}

fn visit(
    extension: &[u16],
    mut each: impl FnMut(&IAssocHandler) -> Result<bool, PlatformError>,
) -> Result<(), PlatformError> {
    let handlers = unsafe { SHAssocEnumHandlers(PCWSTR(extension.as_ptr()), ASSOC_FILTER_NONE) }
        .map_err(platform_error)?;
    loop {
        let mut slot = [None];
        let mut fetched = 0u32;
        unsafe { handlers.Next(&mut slot, Some(&mut fetched)) }.map_err(platform_error)?;
        let Some(handler) = slot[0].take().filter(|_| fetched == 1) else {
            return Ok(());
        };
        if !each(&handler)? {
            return Ok(());
        }
    }
}

fn associated(extension: &[u16], kind: ASSOCSTR) -> Option<String> {
    let mut size = 0u32;
    let _ = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            kind,
            PCWSTR(extension.as_ptr()),
            PCWSTR::null(),
            None,
            &mut size,
        )
    };
    if size == 0 {
        return None;
    }
    let mut buffer = vec![0u16; size as usize];
    unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            kind,
            PCWSTR(extension.as_ptr()),
            PCWSTR::null(),
            Some(PWSTR(buffer.as_mut_ptr())),
            &mut size,
        )
    }
    .ok()
    .ok()?;
    let end = buffer
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..end]))
}

pub(crate) fn list(path: &Path) -> Result<Vec<FileApplication>, PlatformError> {
    let Some(extension) = extension(path) else {
        return Ok(Vec::new());
    };
    let _apartment = Apartment::enter()?;
    let executable = associated(&extension, ASSOCSTR_EXECUTABLE);
    let app_id = associated(&extension, ASSOCSTR_APPID);
    let friendly_name = associated(&extension, ASSOCSTR_FRIENDLYAPPNAME);
    let is_default = |id: &str| {
        [&executable, &app_id]
            .into_iter()
            .flatten()
            .any(|value| value.eq_ignore_ascii_case(id))
    };
    let mut seen = HashSet::new();
    let mut applications = Vec::new();
    visit(&extension, |handler| {
        let Ok(raw_id) = (unsafe { handler.GetName() }) else {
            return Ok(true);
        };
        let id = unsafe { owned(raw_id) };
        if id.is_empty() || !seen.insert(id.to_lowercase()) {
            return Ok(true);
        }
        let name = unsafe { handler.GetUIName() }
            .map(|raw| unsafe { owned(raw) })
            .unwrap_or_default();
        applications.push(FileApplication {
            default: is_default(&id),
            icon: handler_icon(handler, &id),
            name: if name.is_empty() { id.clone() } else { name },
            id,
        });
        Ok(true)
    })?;
    mark_packaged_default(&mut applications, friendly_name.as_deref());
    Ok(applications)
}

/// A packaged (MSIX/AppX) handler names itself by its localized display name, which matches
/// neither the default's executable (empty for packaged apps) nor its AUMID. When no handler
/// matched by identity, the one handler whose display name equals the default's friendly name
/// is the default; several equal names stay unmarked rather than guessing.
fn mark_packaged_default(applications: &mut [FileApplication], friendly_name: Option<&str>) {
    let Some(friendly_name) = friendly_name.filter(|name| !name.is_empty()) else {
        return;
    };
    if applications.iter().any(|app| app.default) {
        return;
    }
    let mut matches = applications
        .iter_mut()
        .filter(|app| app.name.eq_ignore_ascii_case(friendly_name));
    if let (Some(app), None) = (matches.next(), matches.next()) {
        app.default = true;
    }
}

pub(crate) fn open(path: &Path, application: &str) -> Result<(), PlatformError> {
    let Some(extension) = extension(path) else {
        return Err(not_registered());
    };
    let _apartment = Apartment::enter()?;
    // SHCreateItemFromParsingName rejects verbatim `\\?\` paths produced by canonicalize().
    let shell_path = crate::node_entrypoint_path(path);
    let path: Vec<u16> = shell_path.as_os_str().encode_wide().chain([0]).collect();
    let mut opened = false;
    with_shell_lifetime(|| {
        visit(&extension, |handler| {
            let Ok(raw_id) = (unsafe { handler.GetName() }) else {
                return Ok(true);
            };
            let id = unsafe { owned(raw_id) };
            if !id.eq_ignore_ascii_case(application) {
                return Ok(true);
            }
            let item: IShellItem =
                unsafe { SHCreateItemFromParsingName(PCWSTR(path.as_ptr()), None) }
                    .map_err(platform_error)?;
            let data: IDataObject =
                unsafe { item.BindToHandler(None, &BHID_DataObject) }.map_err(platform_error)?;
            unsafe { handler.Invoke(&data) }.map_err(platform_error)?;
            opened = true;
            Ok(false)
        })
    })?;
    if opened {
        Ok(())
    } else {
        Err(not_registered())
    }
}

fn not_registered() -> PlatformError {
    PlatformError::Invalid("the application is not registered for this file".into())
}

/// Shell handlers may return before their asynchronous launch releases this process. The
/// shared Shell thread reference, bounded by a timeout, lets COM work drain cleanly.
fn with_shell_lifetime(
    action: impl FnOnce() -> Result<(), PlatformError>,
) -> Result<(), PlatformError> {
    // Raw AtomicI32 allocation avoids aliasing UB while Shell threads use Interlocked* ops.
    let count_ptr = Box::into_raw(Box::new(AtomicI32::new(0)));
    let mut reference: Option<IUnknown> = None;
    let created = unsafe { SHCreateThreadRef(count_ptr.cast::<i32>(), &mut reference) };
    if let Err(error) = created {
        // SHCreateThreadRef failed so no COM object retains count_ptr.
        unsafe { drop(Box::from_raw(count_ptr)) };
        return Err(platform_error(error));
    }
    let Some(reference) = reference else {
        unsafe { drop(Box::from_raw(count_ptr)) };
        return action();
    };
    unsafe {
        let _ = SHSetThreadRef(&reference);
        SHSetInstanceExplorer(&reference);
    }
    let load_count = || unsafe { (*count_ptr).load(Ordering::Acquire) };
    let owned_count = load_count();
    let result = action();
    if result.is_ok() && load_count() > owned_count {
        // USER_TIMER_MINIMUM wakes the apartment to re-check the count while COM work drains.
        let timer = unsafe { SetTimer(None, 0, 10, None) };
        if timer != 0 {
            let deadline = Instant::now() + SHELL_LIFETIME_TIMEOUT;
            let mut message = MSG::default();
            while load_count() > owned_count && Instant::now() < deadline {
                if unsafe { GetMessageW(&mut message, None, 0, 0) }.0 <= 0 {
                    break;
                }
                unsafe {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
            let _ = unsafe { KillTimer(None, timer) };
        }
    }
    unsafe {
        SHSetInstanceExplorer(None::<&IUnknown>);
        let _ = SHSetThreadRef(None::<&IUnknown>);
    }
    drop(reference);
    // Reclaim the counter once no COM reference remains; otherwise keep it alive with the process.
    if load_count() == 0 {
        unsafe { drop(Box::from_raw(count_ptr)) };
    }
    result
}

fn handler_icon(handler: &IAssocHandler, id: &str) -> Option<String> {
    let mut source = PWSTR::null();
    let mut index = 0i32;
    let located = unsafe { handler.GetIconLocation(&mut source, &mut index) }.is_ok();
    let source = if located {
        unsafe { owned(source) }
    } else {
        String::new()
    };
    if !source.is_empty() {
        let mut source = expand_environment(&source);
        if source.starts_with("@{")
            && source.ends_with('}')
            && let Some(resolved) = indirect_string(&source)
        {
            source = resolved;
        }
        if let Some(icon) = icon_from_source(&source, index) {
            return Some(icon);
        }
        if source.eq_ignore_ascii_case(id) {
            return None;
        }
    }
    icon_from_source(id, 0)
}

fn expand_environment(value: &str) -> String {
    let mut result = String::new();
    let mut rest = value;
    while let Some(start) = rest.find('%') {
        let Some(length) = rest[start + 1..].find('%') else {
            break;
        };
        let name = &rest[start + 1..start + 1 + length];
        result.push_str(&rest[..start]);
        match std::env::var(name) {
            Ok(expanded) if !name.is_empty() => result.push_str(&expanded),
            _ => result.push_str(&rest[start..start + length + 2]),
        }
        rest = &rest[start + length + 2..];
    }
    result.push_str(rest);
    result
}

fn indirect_string(source: &str) -> Option<String> {
    let source = wide(source);
    let mut buffer = vec![0u16; 1024];
    unsafe { SHLoadIndirectString(PCWSTR(source.as_ptr()), &mut buffer, None) }.ok()?;
    let end = buffer
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..end]))
}

struct IconGuard(HICON);

impl Drop for IconGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { DestroyIcon(self.0) };
        }
    }
}

fn icon_from_source(source: &str, index: i32) -> Option<String> {
    let source = source.trim().trim_matches('"');
    let path = Path::new(source);
    if path
        .extension()
        .is_some_and(|value| value.eq_ignore_ascii_case("png"))
    {
        let file = std::fs::File::open(path).ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() || metadata.len() > MAX_PNG_ICON_BYTES {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(MAX_PNG_ICON_BYTES + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > MAX_PNG_ICON_BYTES || !bytes.starts_with(PNG_SIGNATURE) {
            return None;
        }
        return Some(png_data_url(&bytes));
    }
    let source = wide(source);
    let mut large = HICON::default();
    let result = unsafe {
        SHDefExtractIconW(
            PCWSTR(source.as_ptr()),
            index,
            0,
            Some(&mut large),
            None,
            ICON_SIZE,
        )
    };
    let large = IconGuard(large);
    if result.is_err() || large.0.is_invalid() {
        return None;
    }
    let (width, height, rgba) = icon_pixels(large.0)?;
    Some(png_data_url(&crate::png::encode_rgba(width, height, &rgba)))
}

fn png_data_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", crate::png::base64(bytes))
}

/// Read an icon's colour bitmap as straight RGBA, applying the mask to icons without alpha.
fn icon_pixels(icon: HICON) -> Option<(u32, u32, Vec<u8>)> {
    let mut info = ICONINFO::default();
    unsafe { GetIconInfo(icon, &mut info) }.ok()?;
    let color = info.hbmColor;
    let mask = info.hbmMask;
    let result = (|| {
        if color.is_invalid() {
            return None;
        }
        let mut bitmap = BITMAP::default();
        if unsafe {
            GetObjectW(
                HGDIOBJ(color.0),
                size_of::<BITMAP>() as i32,
                Some(&mut bitmap as *mut BITMAP as *mut c_void),
            )
        } == 0
        {
            return None;
        }
        let width = u32::try_from(bitmap.bmWidth).ok()?;
        let height = u32::try_from(bitmap.bmHeight).ok()?;
        if width == 0 || height == 0 || width > MAX_ICON_DIMENSION || height > MAX_ICON_DIMENSION {
            return None;
        }
        let mut bgra = read_bits(color, width, height)?;
        let has_alpha = bgra.chunks_exact(4).any(|pixel| pixel[3] != 0);
        if !has_alpha {
            let mask_bits = read_bits(mask, width, height);
            for (index, pixel) in bgra.chunks_exact_mut(4).enumerate() {
                let transparent = mask_bits.as_ref().is_some_and(|bits| bits[index * 4] != 0);
                pixel[3] = if transparent { 0 } else { 255 };
            }
        }
        for pixel in bgra.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
        Some((width, height, bgra))
    })();
    unsafe {
        if !color.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(color.0));
        }
        if !mask.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(mask.0));
        }
    }
    result
}

fn read_bits(
    bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
    width: u32,
    height: u32,
) -> Option<Vec<u8>> {
    if bitmap.is_invalid()
        || width == 0
        || height == 0
        || width > MAX_ICON_DIMENSION
        || height > MAX_ICON_DIMENSION
    {
        return None;
    }
    let byte_len = (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)?;
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            // Negative height asks for top-down rows.
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = vec![0u8; byte_len];
    let screen = unsafe { GetDC(None) };
    if screen.is_invalid() {
        return None;
    }
    let lines = unsafe {
        GetDIBits(
            screen,
            bitmap,
            0,
            height,
            Some(bits.as_mut_ptr().cast()),
            &mut info,
            DIB_RGB_COLORS,
        )
    };
    unsafe { ReleaseDC(None, screen) };
    (lines == height as i32).then_some(bits)
}

#[cfg(test)]
mod tests {
    use super::{FileApplication, mark_packaged_default};

    fn app(id: &str, name: &str, default: bool) -> FileApplication {
        FileApplication {
            id: id.into(),
            name: name.into(),
            default,
            icon: None,
        }
    }

    #[test]
    fn packaged_default_matches_by_friendly_name_only_when_unambiguous() {
        let mut listed = vec![app("Claude", "Claude", false), app("照片", "照片", false)];
        mark_packaged_default(&mut listed, Some("照片"));
        assert_eq!(
            listed.iter().map(|app| app.default).collect::<Vec<_>>(),
            [false, true]
        );

        let mut identity = vec![app(r"C:\a.exe", "照片", false), app(r"C:\b.exe", "B", true)];
        mark_packaged_default(&mut identity, Some("照片"));
        assert!(!identity[0].default);

        let mut twins = vec![app("a", "Viewer", false), app("b", "Viewer", false)];
        mark_packaged_default(&mut twins, Some("Viewer"));
        assert!(twins.iter().all(|app| !app.default));
    }
}
