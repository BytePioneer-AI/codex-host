use std::borrow::Cow;
use std::path::{Path, PathBuf};

/// Returns true when `path` is or sits inside an `@codexhost/cli-*` npm platform package directory.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn is_npm_platform_package_path(path: &Path) -> bool {
    let text = path.to_string_lossy();
    let mut previous: Option<&str> = None;
    for segment in text
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
    {
        if let Some(parent) = previous
            && parent.eq_ignore_ascii_case("@codexhost")
            && is_platform_package_segment(segment)
        {
            return true;
        }
        previous = Some(segment);
    }
    false
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn is_platform_package_segment(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    lower.strip_prefix("cli-").is_some_and(|target| {
        !target.is_empty()
            && target
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    })
}

/// Chooses a shortcut `WorkingDirectory` that will not be renamed during npm updates.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn windows_shortcut_working_directory(
    install_root: &Path,
    is_npm: bool,
    stable_dir: &Path,
) -> PathBuf {
    if is_npm || is_npm_platform_package_path(install_root) {
        stable_dir.to_path_buf()
    } else {
        install_root.to_path_buf()
    }
}

fn strip_windows_verbatim_prefix(path: &str) -> Cow<'_, str> {
    if let Some(rest) = path.strip_prefix(r"\\?\") {
        if rest
            .as_bytes()
            .get(..4)
            .is_some_and(|prefix| prefix[..3].eq_ignore_ascii_case(b"unc") && prefix[3] == b'\\')
        {
            return Cow::Owned(format!(r"\\{}", &rest[4..]));
        }
        if rest.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && rest.as_bytes().get(1) == Some(&b':')
        {
            return Cow::Borrowed(rest);
        }
    }
    Cow::Borrowed(path)
}

fn normalize_windows_dir(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('/', "\\");
    let normalized = strip_windows_verbatim_prefix(&normalized);
    let trimmed = normalized.trim_end_matches('\\');
    if trimmed.is_empty() && !normalized.is_empty() {
        "\\".to_owned()
    } else if trimmed.len() == 2 && trimmed.as_bytes()[1] == b':' {
        format!("{}\\", trimmed.to_ascii_lowercase())
    } else {
        trimmed.to_ascii_lowercase()
    }
}

/// Compares Windows directory paths ignoring slash style, trailing separators, and ASCII case.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn windows_working_directory_matches(actual: &Path, expected: &Path) -> bool {
    normalize_windows_dir(actual) == normalize_windows_dir(expected)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::{
        is_npm_platform_package_path, windows_shortcut_working_directory,
        windows_working_directory_matches,
    };

    #[test]
    fn detects_npm_platform_package_paths() {
        for path in [
            r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost\cli-win32-x64",
            r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost\cli-win32-x64\bin\codexhost.exe",
            r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost\cli-win32-arm64",
            r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost\cli\node_modules\@codexhost\cli-win32-x64",
            r"\\?\C:\npm\node_modules\@CodexHost\CLI-Win32-X64\bin",
        ] {
            assert!(
                is_npm_platform_package_path(Path::new(path)),
                "expected npm platform package path: {path}"
            );
        }
        for path in [
            r"C:\Users\alice\AppData\Local\Programs\codexhost",
            r"C:\Users\alice\AppData\Local\codexhost",
            r"C:\Users\alice\AppData\Roaming\npm",
            r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost",
            r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost\cli",
        ] {
            assert!(
                !is_npm_platform_package_path(Path::new(path)),
                "did not expect npm platform package path: {path}"
            );
        }
    }

    #[test]
    fn avoids_npm_platform_dir_as_shortcut_working_directory() {
        let stable = Path::new(r"C:\Users\alice\AppData\Local\codexhost");
        let npm_root =
            Path::new(r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost\cli-win32-x64");
        let nested_root = Path::new(
            r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost\cli\node_modules\@codexhost\cli-win32-x64",
        );
        let installer_root = Path::new(r"C:\Users\alice\AppData\Local\Programs\codexhost");

        assert_eq!(
            windows_shortcut_working_directory(npm_root, true, stable),
            stable
        );
        assert_eq!(
            windows_shortcut_working_directory(npm_root, false, stable),
            stable
        );
        assert_eq!(
            windows_shortcut_working_directory(nested_root, false, stable),
            stable
        );
        assert_eq!(
            windows_shortcut_working_directory(Path::new(r"D:\custom\install"), true, stable),
            stable
        );
        assert_eq!(
            windows_shortcut_working_directory(installer_root, false, stable),
            installer_root
        );
    }

    #[test]
    fn compares_windows_working_directories_with_normalization() {
        let stable = Path::new(r"C:\Users\alice\AppData\Local\codexhost");
        let old_npm =
            Path::new(r"C:\Users\alice\AppData\Roaming\npm\node_modules\@codexhost\cli-win32-x64");

        assert!(!windows_working_directory_matches(old_npm, stable));
        assert!(!windows_working_directory_matches(Path::new(""), stable));
        assert!(windows_working_directory_matches(
            Path::new(r"c:/users/alice/appdata/local/codexhost\"),
            stable
        ));
        assert!(windows_working_directory_matches(
            Path::new(r"\\?\C:\Users\alice\AppData\Local\codexhost\"),
            stable
        ));
        assert!(windows_working_directory_matches(
            Path::new(r"\\?\UNC\Server\Share\codexhost\"),
            Path::new(r"\\server\share\codexhost")
        ));
        assert!(windows_working_directory_matches(
            Path::new(r"\\?\unc\server\share\codexhost"),
            Path::new(r"\\server\share\codexhost\")
        ));
        assert!(windows_working_directory_matches(
            Path::new(r"\\?\C:\"),
            Path::new(r"c:/")
        ));
        assert!(windows_working_directory_matches(
            Path::new(r"C:\"),
            Path::new(r"c:/")
        ));
        assert!(!windows_working_directory_matches(
            Path::new(r"C:\"),
            Path::new(r"C:\codexhost")
        ));
    }
}
