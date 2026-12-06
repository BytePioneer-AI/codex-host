//! Shared pieces of the native drop hooks that tell the page the absolute
//! paths of dropped folders. The page's bridge lives in `init_script.js`.

use std::path::{Path, PathBuf};

/// Most entries one drop reports.
const MAX_ENTRIES: usize = 256;

/// Whether a page URL is the loopback Web page, whose Host runs on this machine.
pub(crate) fn is_loopback_page(url: &str) -> bool {
    let Ok(url) = url::Url::parse(url) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https")
        && match url.host() {
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
            None => false,
        }
}

/// One dropped entry as the page bridge reads it, or None for a path it cannot carry.
fn entry(path: &Path) -> Option<serde_json::Value> {
    let name = path.file_name()?.to_str()?;
    let text = path.to_str()?;
    if !path.is_absolute() || text.chars().any(char::is_control) {
        return None;
    }
    Some(serde_json::json!({ "name": name, "path": text, "directory": path.is_dir() }))
}

/// Script that hands the page this drop's entries ahead of its drop event.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn dropped_entries_script(paths: impl IntoIterator<Item = PathBuf>) -> String {
    let entries: Vec<_> = paths
        .into_iter()
        .filter_map(|path| entry(&path))
        .take(MAX_ENTRIES)
        .collect();
    format!(
        "window.__codexhostReportDroppedPaths?.({});",
        serde_json::Value::Array(entries)
    )
}

/// Answer to one WebView2 path request, for a folder whose name matches the dropped File's.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn settle_path_script(id: u64, name: &str, path: Option<PathBuf>) -> String {
    let path = path
        .filter(|path| path.is_dir() && path.file_name().and_then(|n| n.to_str()) == Some(name))
        .and_then(|path| entry(&path))
        .and_then(|entry| entry["path"].as_str().map(str::to_owned))
        .unwrap_or_default();
    format!(
        "window.__codexhostSettleDroppedPath?.({id}, {});",
        serde_json::Value::String(path)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_only_to_the_loopback_web_page() {
        for (url, expected) in [
            ("http://127.0.0.1:4400/?token=x", true),
            ("http://localhost:4400/", true),
            ("http://[::1]:4400/", true),
            ("https://example.com/", false),
            ("http://192.168.1.2:4400/", false),
            ("tauri://localhost/loading.html", false),
            ("not a url", false),
        ] {
            assert_eq!(is_loopback_page(url), expected, "{url}");
        }
    }

    #[test]
    fn describes_dropped_entries_and_answers_only_matching_folders() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("Payload \"x\"");
        std::fs::create_dir(&folder).unwrap();
        let file = dir.path().join("notes.md");
        std::fs::write(&file, "").unwrap();

        let script = dropped_entries_script([folder.clone(), file.clone(), PathBuf::from("rel")]);
        let json = script
            .strip_prefix("window.__codexhostReportDroppedPaths?.(")
            .and_then(|rest| rest.strip_suffix(");"))
            .unwrap();
        let entries: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(
            entries,
            serde_json::json!([
                { "name": "Payload \"x\"", "path": folder.to_str().unwrap(), "directory": true },
                { "name": "notes.md", "path": file.to_str().unwrap(), "directory": false },
            ])
        );

        let answer = |name: &str, path: &Path| {
            let script = settle_path_script(7, name, Some(path.to_path_buf()));
            let json = script
                .strip_prefix("window.__codexhostSettleDroppedPath?.(7, ")
                .and_then(|rest| rest.strip_suffix(");"))
                .unwrap()
                .to_owned();
            serde_json::from_str::<String>(&json).unwrap()
        };
        assert_eq!(answer("Payload \"x\"", &folder), folder.to_str().unwrap());
        assert_eq!(answer("Other", &folder), "");
        assert_eq!(answer("notes.md", &file), "");
    }
}
