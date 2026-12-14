use std::collections::BTreeMap;

/// Enumerates installed system font family names on demand and normalizes them
/// into a deduplicated, sorted list safe for CSS `font-family` selection.
pub(crate) fn list_system_font_families() -> Result<Vec<String>, String> {
    enumerate_raw_font_families().map(normalize_font_families)
}

/// Normalizes raw font family entries across platforms:
/// - splits comma-separated aliases (such as `fc-list : family` output)
/// - rejects entries containing control characters
/// - trims surrounding whitespace and skips empty entries
/// - filters hidden internal fonts prefixed with `.` (such as `.AppleSystemUIFont`)
/// - deduplicates case-insensitively and sorts in case-insensitive order
pub(crate) fn normalize_font_families<I, S>(raw: I) -> Vec<String>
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
            let key = trimmed.to_lowercase();
            by_key.entry(key).or_insert_with(|| trimmed.to_owned());
        }
    }
    by_key.into_values().collect()
}

#[cfg(target_os = "macos")]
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
                unsafe {
                    CFRelease(self.0);
                }
            }
        }
    }

    let array = CfArrayGuard(unsafe { CTFontManagerCopyAvailableFontFamilyNames() });
    if array.0.is_null() {
        return Err("CoreText returned no available font family list".to_owned());
    }

    let count = unsafe { CFArrayGetCount(array.0) };
    if count <= 0 {
        return Ok(Vec::new());
    }

    let mut families = Vec::with_capacity(count as usize);
    for idx in 0..count {
        let cf_str = unsafe { CFArrayGetValueAtIndex(array.0, idx) };
        if cf_str.is_null() {
            continue;
        }
        let utf16_len = unsafe { CFStringGetLength(cf_str) };
        if utf16_len <= 0 {
            continue;
        }
        let max_utf8_len =
            unsafe { CFStringGetMaximumSizeForEncoding(utf16_len, K_CF_STRING_ENCODING_UTF8) };
        if max_utf8_len < 0 {
            continue;
        }
        let mut buffer = vec![0u8; (max_utf8_len as usize).saturating_add(1)];
        let ok = unsafe {
            CFStringGetCString(
                cf_str,
                buffer.as_mut_ptr().cast::<c_char>(),
                buffer.len() as CFIndex,
                K_CF_STRING_ENCODING_UTF8,
            )
        };
        if ok != 0
            && let Ok(c_str) = CStr::from_bytes_until_nul(&buffer)
            && let Ok(name) = c_str.to_str()
        {
            families.push(name.to_owned());
        }
    }
    Ok(families)
}

#[cfg(target_os = "windows")]
fn enumerate_raw_font_families() -> Result<Vec<String>, String> {
    use windows_sys::Win32::Foundation::LPARAM;
    use windows_sys::Win32::Graphics::Gdi::{
        DEFAULT_CHARSET, EnumFontFamiliesExW, GetDC, HDC, LOGFONTW, ReleaseDC, TEXTMETRICW,
    };

    struct ScreenDc(HDC);

    impl Drop for ScreenDc {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ReleaseDC(std::ptr::null_mut(), self.0);
                }
            }
        }
    }

    unsafe extern "system" fn enum_font_proc(
        lpelfe: *const LOGFONTW,
        _lpntme: *const TEXTMETRICW,
        _font_type: u32,
        lparam: LPARAM,
    ) -> i32 {
        if lpelfe.is_null() || lparam == 0 {
            return 1;
        }
        let face = unsafe { &(*lpelfe).lfFaceName };
        let len = face
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(face.len());
        let family = String::from_utf16_lossy(&face[..len]);
        // Skip GDI vertical-writing `@`-prefixed aliases (e.g. `@Microsoft YaHei`).
        if !family.starts_with('@') {
            let families = unsafe { &mut *(lparam as *mut Vec<String>) };
            families.push(family);
        }
        1
    }

    let dc = ScreenDc(unsafe { GetDC(std::ptr::null_mut()) });
    if dc.0.is_null() {
        return Err("Could not acquire Windows screen device context".to_owned());
    }

    let logfont = LOGFONTW {
        lfCharSet: DEFAULT_CHARSET,
        ..LOGFONTW::default()
    };
    let mut families = Vec::new();
    unsafe {
        EnumFontFamiliesExW(
            dc.0,
            &logfont,
            Some(enum_font_proc),
            (&mut families as *mut Vec<String>) as LPARAM,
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
        return if detail.is_empty() {
            Err(format!("{program} exited with status {}", output.status))
        } else {
            Err(format!(
                "{program} exited with status {}: {detail}",
                output.status
            ))
        };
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
            "Bell\x07Font",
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
    }

    #[test]
    fn normalizes_empty_and_filtered_only_inputs_to_empty_vec() {
        let empty: [&str; 0] = [];
        assert!(normalize_font_families(empty).is_empty());
        assert!(
            normalize_font_families([
                "",
                "   ",
                ", ,",
                ".AppleSystemUIFont",
                "Bad\r\nFont",
                "\u{0000}",
            ])
            .is_empty()
        );
    }

    #[test]
    fn fc_list_returns_error_when_command_is_missing_or_exits_non_zero() {
        let missing = run_fc_list("codexhost-missing-fc-list-binary")
            .expect_err("missing fc-list executable must return Err instead of empty list");
        assert!(missing.contains("Could not run"));

        #[cfg(unix)]
        {
            let failed = run_fc_list("false")
                .expect_err("non-zero fc-list exit status must return Err instead of empty list");
            assert!(failed.contains("exited with status"));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_enumerates_non_empty_visible_font_families() {
        let families = list_system_font_families()
            .expect("macOS CoreText font family enumeration should succeed");
        assert!(
            !families.is_empty(),
            "macOS CoreText should return installed system font families"
        );
        assert!(
            families
                .iter()
                .all(|name| !name.is_empty() && !name.starts_with('.') && name.trim() == name),
            "normalized families must be trimmed, non-empty, and exclude hidden dot-prefixed fonts"
        );
        assert!(
            families
                .iter()
                .all(|name| !name.chars().any(char::is_control)),
            "normalized families must not contain control characters"
        );
        for pair in families.windows(2) {
            assert!(
                pair[0].to_lowercase() < pair[1].to_lowercase(),
                "families must be strictly sorted and case-insensitively deduplicated: {:?}",
                pair
            );
        }
    }
}
