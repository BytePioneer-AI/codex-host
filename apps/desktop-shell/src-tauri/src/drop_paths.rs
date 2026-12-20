//! Shared pieces of the native drop hooks that tell the page the absolute
//! paths of dropped folders. The page's bridge lives in `init_script.js`; the
//! Host checks every path before a chip uses it, so nothing here touches the disk.

use std::path::{Path, PathBuf};

/// Most entries one drop reports.
const MAX_ENTRIES: usize = 256;
/// Longest path the Host's resolve request accepts, in UTF-16 code units as zod counts.
const MAX_PATH_UNITS: usize = 4096;

/// Whether a page URL matches the exact registered local home origin
/// (scheme + host + exact port, without userinfo). SSH loopback tunnels use
/// different ports and must not receive local desktop paths.
pub(crate) fn matches_home_origin(url: &str, home_login: Option<&url::Url>) -> bool {
    let (Ok(parsed), Some(home)) = (url::Url::parse(url), home_login) else {
        return false;
    };
    crate::navigation::is_same_web_origin(&parsed, home)
}

/// A path the resolve request can carry: absolute, UTF-8, named, and within
/// the request schema's own limits (length in UTF-16 units, no C0 control or DEL).
fn carried(path: &Path) -> Option<&str> {
    let text = path.to_str()?;
    (path.is_absolute()
        && path.file_name().is_some()
        && text.encode_utf16().count() <= MAX_PATH_UNITS
        && !text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'))
    .then_some(text)
}

/// Script that hands the page this drag's entries ahead of its drop event;
/// an empty list withdraws them.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn dropped_entries_script(paths: impl IntoIterator<Item = PathBuf>) -> String {
    let entries: Vec<_> = paths
        .into_iter()
        .filter_map(|path| {
            let text = carried(&path)?;
            let name = path.file_name()?.to_str()?;
            Some(serde_json::json!({ "name": name, "path": text }))
        })
        .take(MAX_ENTRIES)
        .collect();
    format!(
        "window.__codexhostReportDroppedPaths?.({});",
        serde_json::Value::Array(entries)
    )
}

/// Answer to one WebView2 path request; empty when the File carried no usable path.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn settle_path_script(id: u64, path: Option<PathBuf>) -> String {
    let path = path
        .as_deref()
        .and_then(carried)
        .unwrap_or_default()
        .to_owned();
    format!(
        "window.__codexhostSettleDroppedPath?.({id}, {});",
        serde_json::Value::String(path)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_only_to_the_exact_home_origin() {
        let home = url::Url::parse("http://127.0.0.1:4400/?token=x").unwrap();
        for (url, expected) in [
            ("http://127.0.0.1:4400/?token=x", true),
            ("http://127.0.0.1:4400/workspace", true),
            ("http://127.0.0.1:54321/", false),
            ("http://localhost:4400/", false),
            ("http://[::1]:4400/", false),
            ("https://127.0.0.1:4400/", false),
            ("http://user@127.0.0.1:4400/", false),
            ("https://example.com/", false),
            ("http://192.168.1.2:4400/", false),
            ("tauri://localhost/loading.html", false),
            ("not a url", false),
        ] {
            assert_eq!(matches_home_origin(url, Some(&home)), expected, "{url}");
        }
        assert!(!matches_home_origin("http://127.0.0.1:4400/", None));
    }

    #[test]
    fn carries_only_paths_the_resolve_request_accepts() {
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        let folder = PathBuf::from(format!("{root}Payload \"x\""));
        // U+0085 is a Unicode control character the request schema still accepts.
        let next_line = PathBuf::from(format!("{root}a\u{85}b"));
        let script = dropped_entries_script([
            folder.clone(),
            next_line.clone(),
            PathBuf::from("relative"),
            PathBuf::from(format!("{root}line\nbreak")),
            PathBuf::from(root),
        ]);
        let json = script
            .strip_prefix("window.__codexhostReportDroppedPaths?.(")
            .and_then(|rest| rest.strip_suffix(");"))
            .unwrap();
        let entries: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(
            entries,
            serde_json::json!([
                { "name": "Payload \"x\"", "path": folder.to_str().unwrap() },
                { "name": "a\u{85}b", "path": next_line.to_str().unwrap() },
            ])
        );

        let answer = |path: Option<PathBuf>| {
            let script = settle_path_script(7, path);
            let json = script
                .strip_prefix("window.__codexhostSettleDroppedPath?.(7, ")
                .and_then(|rest| rest.strip_suffix(");"))
                .unwrap()
                .to_owned();
            serde_json::from_str::<String>(&json).unwrap()
        };
        assert_eq!(answer(Some(folder.clone())), folder.to_str().unwrap());
        assert_eq!(answer(Some(PathBuf::from("relative"))), "");
        assert_eq!(answer(None), "");
    }
}
