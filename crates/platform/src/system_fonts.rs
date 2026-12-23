//! Installed system font families for CSS `font-family` selection.
use std::collections::BTreeMap;

/// Enumerates installed system font family names and normalizes them into a
/// deduplicated, sorted list safe for CSS `font-family` selection.
pub fn list_system_font_families() -> Result<Vec<String>, String> {
    enumerate_raw_font_families().map(normalize_font_families)
}

/// Normalizes raw font family entries across platforms:
/// - splits comma-separated aliases (such as `fc-list : family` output)
/// - rejects entries containing control characters
/// - trims surrounding whitespace and skips empty entries
/// - filters hidden internal fonts prefixed with `.` (such as `.AppleSystemUIFont`)
/// - deduplicates case-insensitively and sorts in case-insensitive order
pub fn normalize_font_families<I, S>(raw: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut by_key: BTreeMap<String, String> = BTreeMap::new();
    for entry in raw {
        for part in entry.as_ref().split(',') {
            if part.chars().any(char::is_control) {
                continue;
            }
            let trimmed = part.trim();
            if trimmed.is_empty() || trimmed.starts_with('.') {
                continue;
            }
            by_key
                .entry(trimmed.to_lowercase())
                .or_insert_with(|| trimmed.to_owned());
        }
    }
    by_key.into_values().collect()
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn enumerate_raw_font_families() -> Result<Vec<String>, String> {
    use std::ffi::{CStr, c_char, c_void};

    type CFTypeRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFIndex = isize;
    type CFStringEncoding = u32;

    const K_CF_STRING_ENCODING_UTF8: CFStringEncoding = 0x0800_0100;

    #[link(name = "CoreText", kind = "framework")]
    unsafe extern "C" {
        fn CTFontManagerCopyAvailableFontFamilyNames() -> CFArrayRef;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(cf: CFTypeRef);
        fn CFArrayGetCount(the_array: CFArrayRef) -> CFIndex;
        fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: CFIndex) -> *const c_void;
        fn CFStringGetLength(the_string: CFStringRef) -> CFIndex;
        fn CFStringGetMaximumSizeForEncoding(
            length: CFIndex,
            encoding: CFStringEncoding,
        ) -> CFIndex;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: CFIndex,
            encoding: CFStringEncoding,
        ) -> u8;
    }

    struct CfArrayGuard(CFArrayRef);

    impl Drop for CfArrayGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: the array came from a CoreText Copy function and is released once.
                unsafe { CFRelease(self.0) };
            }
        }
    }

    // SAFETY: CoreText returns a retained CFArray of CFStrings or null.
    let array = CfArrayGuard(unsafe { CTFontManagerCopyAvailableFontFamilyNames() });
    if array.0.is_null() {
        return Err("CoreText returned no available font family list".to_owned());
    }
    // SAFETY: `array.0` is a valid CFArray for the guard's lifetime.
    let count = unsafe { CFArrayGetCount(array.0) };
    let mut families = Vec::with_capacity(usize::try_from(count).unwrap_or(0));
    for index in 0..count.max(0) {
        // SAFETY: `index` is within `0..count`; elements are borrowed CFStrings.
        let string = unsafe { CFArrayGetValueAtIndex(array.0, index) };
        if string.is_null() {
            continue;
        }
        // SAFETY: `string` is a valid CFString borrowed from the retained array.
        let utf16_length = unsafe { CFStringGetLength(string) };
        if utf16_length <= 0 {
            continue;
        }
        // SAFETY: pure size computation.
        let maximum =
            unsafe { CFStringGetMaximumSizeForEncoding(utf16_length, K_CF_STRING_ENCODING_UTF8) };
        let Ok(maximum) = usize::try_from(maximum) else {
            continue;
        };
        let mut buffer = vec![0_u8; maximum.saturating_add(1)];
        // SAFETY: the buffer is writable for `buffer.len()` bytes, including the terminator.
        let copied = unsafe {
            CFStringGetCString(
                string,
                buffer.as_mut_ptr().cast::<c_char>(),
                buffer.len() as CFIndex,
                K_CF_STRING_ENCODING_UTF8,
            )
        };
        if copied != 0
            && let Ok(name) = CStr::from_bytes_until_nul(&buffer)
            && let Ok(name) = name.to_str()
        {
            families.push(name.to_owned());
        }
    }
    Ok(families)
}

#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
fn enumerate_raw_font_families() -> Result<Vec<String>, String> {
    use windows::Win32::Foundation::LPARAM;
    use windows::Win32::Graphics::Gdi::{
        DEFAULT_CHARSET, EnumFontFamiliesExW, GetDC, HDC, LOGFONTW, ReleaseDC, TEXTMETRICW,
    };

    struct ScreenDc(HDC);

    impl Drop for ScreenDc {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: the screen DC was acquired with GetDC(None) and is released once.
                unsafe { ReleaseDC(None, self.0) };
            }
        }
    }

    unsafe extern "system" fn collect_family(
        font: *const LOGFONTW,
        _metrics: *const TEXTMETRICW,
        _font_type: u32,
        families: LPARAM,
    ) -> i32 {
        if font.is_null() || families.0 == 0 {
            return 1;
        }
        // SAFETY: GDI passes a valid LOGFONTW for the duration of the callback.
        let face = unsafe { &(*font).lfFaceName };
        let length = face
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(face.len());
        let family = String::from_utf16_lossy(&face[..length]);
        // GDI vertical-writing aliases such as `@Microsoft YaHei` are not CSS families.
        if !family.starts_with('@') {
            // SAFETY: LPARAM carries the `Vec<String>` owned by the enumerating frame.
            unsafe { &mut *(families.0 as *mut Vec<String>) }.push(family);
        }
        1
    }

    // SAFETY: GetDC(None) returns the screen DC or an invalid handle.
    let dc = ScreenDc(unsafe { GetDC(None) });
    if dc.0.is_invalid() {
        return Err("Could not acquire the Windows screen device context".to_owned());
    }
    let font = LOGFONTW {
        lfCharSet: DEFAULT_CHARSET,
        ..LOGFONTW::default()
    };
    let mut families = Vec::<String>::new();
    // SAFETY: `families` outlives the synchronous enumeration that receives its address.
    unsafe {
        EnumFontFamiliesExW(
            dc.0,
            &font,
            Some(collect_family),
            LPARAM(&mut families as *mut Vec<String> as isize),
            0,
        );
    }
    Ok(families)
}

#[cfg(any(target_os = "linux", test))]
fn run_fc_list(program: &str) -> Result<Vec<String>, String> {
    let output = std::process::Command::new(program)
        .args([":", "family"])
        .output()
        .map_err(|error| format!("Could not run {program}: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim();
        return Err(if detail.is_empty() {
            format!("{program} exited with status {}", output.status)
        } else {
            format!("{program} exited with status {}: {detail}", output.status)
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::to_owned)
        .collect())
}

#[cfg(target_os = "linux")]
fn enumerate_raw_font_families() -> Result<Vec<String>, String> {
    run_fc_list("fc-list")
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn enumerate_raw_font_families() -> Result<Vec<String>, String> {
    Err("System font enumeration is not supported on this platform".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_trims_splits_filters_deduplicates_and_sorts_font_families() {
        let raw = [
            "  PingFang SC  ",
            ".AppleSystemUIFont",
            "  .SF NS Rounded  ",
            "Noto Sans CJK SC, Noto Sans CJK SC Regular, noto sans cjk sc",
            "",
            "   ",
            "Menlo",
            "menlo",
            "MENLO",
            "Inter\nInjected",
            "Bad\x00Font",
            "Tab\tFont",
            "Esc\x1bFont",
            "Del\x7fFont",
            "avenir",
            "Helvetica",
            "Fira Code, JetBrains Mono, ",
            "苹方-简",
        ];
        assert_eq!(
            normalize_font_families(raw),
            vec![
                "avenir",
                "Fira Code",
                "Helvetica",
                "JetBrains Mono",
                "Menlo",
                "Noto Sans CJK SC",
                "Noto Sans CJK SC Regular",
                "PingFang SC",
                "苹方-简",
            ]
        );
        assert!(normalize_font_families(["", ", ,", ".Hidden", "Bad\r\nFont"]).is_empty());
    }

    #[test]
    fn fc_list_reports_missing_or_failing_commands_instead_of_an_empty_list() {
        let missing = run_fc_list("codexhost-missing-fc-list-binary").unwrap_err();
        assert!(missing.contains("Could not run"));
        #[cfg(unix)]
        assert!(
            run_fc_list("false")
                .unwrap_err()
                .contains("exited with status")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_enumerates_visible_sorted_font_families() {
        let families = list_system_font_families().unwrap();
        assert!(!families.is_empty());
        assert!(families.iter().all(|name| !name.starts_with('.')
            && name.trim() == name
            && !name.chars().any(char::is_control)));
        for pair in families.windows(2) {
            assert!(pair[0].to_lowercase() < pair[1].to_lowercase(), "{pair:?}");
        }
    }
}
