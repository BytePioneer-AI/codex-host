use std::path::{Component, Path, PathBuf};

use tauri::{
    Manager,
    webview::{DownloadEvent, Webview},
};
use url::Url;

use crate::{Page, Shell};

/// Handles downloads requested by the web UI (e.g. `<a download>` links).
/// WKWebView/WebView2 never surface these without a shell-side handler, so
/// without this the download button silently does nothing.
pub(crate) fn handler(webview: Webview, event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            match target_path(&webview, &url, destination) {
                Some(path) => {
                    *destination = path;
                    true
                }
                None => {
                    // Don't log the URL: it can carry tokens or credentials.
                    eprintln!("CodexHost: rejected download request");
                    false
                }
            }
        }
        DownloadEvent::Finished { success, .. } => {
            if !success {
                eprintln!("CodexHost: download failed");
            }
            true
        }
        _ => true,
    }
}

/// Picks the user download directory (falling back to home), preferring the
/// sanitized suggested destination name and deduplicating against existing
/// files with a numeric suffix.
fn target_path(webview: &Webview, url: &Url, destination: &Path) -> Option<PathBuf> {
    let app = webview.app_handle();
    let current_url = webview.url().ok()?;
    let shell = app.state::<Shell>();
    let view = shell.view.lock().ok()?;
    if !allows_download(&view.page, view.last_login.as_ref(), &current_url, url) {
        return None;
    }
    drop(view);

    let resolver = app.path();
    let home = resolver.home_dir().ok()?;
    let dir = select_download_dir(resolver.download_dir().ok(), home);
    let name = download_name(destination, url)?;
    unique_path(&dir, &name)
}

/// Prefer Tauri's platform download directory when it exists or can be
/// created; otherwise keep the previous home-directory fallback.
fn select_download_dir(preferred: Option<PathBuf>, fallback: PathBuf) -> PathBuf {
    if let Some(dir) = preferred
        && (dir.is_dir() || std::fs::create_dir_all(&dir).is_ok())
    {
        return dir;
    }
    fallback
}

/// Prefers a sanitized `destination.file_name()` (Content-Disposition or
/// `<a download>`). Falls back to a decoded URL basename only when that name
/// is missing.
fn download_name(destination: &Path, url: &Url) -> Option<String> {
    match destination.file_name().and_then(|value| value.to_str()) {
        Some(name) => validated_name(name).map(str::to_owned),
        None => suggested_name(url)
            .as_deref()
            .and_then(validated_name)
            .map(str::to_owned),
    }
}

fn suggested_name(url: &Url) -> Option<String> {
    // `Url::path()` already excludes the query string, so the last path
    // segment is the bare filename (no `?`/`&` suffix handling needed).
    let raw = url
        .path()
        .rsplit('/')
        .next()
        .filter(|value| !value.is_empty())?;
    decode_url_basename(raw)
}

fn decode_url_basename(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                index += 3;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(out).ok().filter(|name| !name.is_empty())
}

/// Only accepts a plain relative filename: a single `Component::Normal`, no
/// separators, dot-segments, or Windows drive prefixes (`C:report.txt` would
/// otherwise make `dir.join()` drop the download directory).
fn validated_name(name: &str) -> Option<&str> {
    let path = Path::new(name);
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Some(name),
        _ => None,
    }
}

fn unique_path(dir: &Path, name: &str) -> Option<PathBuf> {
    let stem = dir.join(name);
    let extension = stem.extension().map(|value| value.to_owned());
    let base = stem.with_extension("");
    let mut candidate = stem.clone();
    let mut counter = 1u32;
    while candidate.exists() {
        let suffix = extension
            .as_ref()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        let dotted = if suffix.is_empty() {
            String::new()
        } else {
            format!(".{suffix}")
        };
        candidate = dir.join(format!(
            "{} ({counter}){dotted}",
            base.file_name()?.to_string_lossy()
        ));
        counter += 1;
    }
    candidate.is_absolute().then_some(candidate)
}

/// A download may write to disk only when the window is on the live Web page
/// and the download URL is that same origin, or an intentionally allowed
/// same-origin `blob:` / `data:` URL.
fn allows_download(
    page: &Page,
    last_login: Option<&Url>,
    current_url: &Url,
    download_url: &Url,
) -> bool {
    is_live_web_page(page, last_login, current_url)
        && last_login.is_some_and(|login| download_url_permitted(login, download_url))
}

fn is_live_web_page(page: &Page, last_login: Option<&Url>, current_url: &Url) -> bool {
    matches!(page, Page::Web)
        && current_url.username().is_empty()
        && current_url.password().is_none()
        && last_login.is_some_and(|login| current_url.origin() == login.origin())
}

fn download_url_permitted(login: &Url, download_url: &Url) -> bool {
    if !download_url.username().is_empty() || download_url.password().is_some() {
        return false;
    }
    match download_url.scheme() {
        // rust-url's `Origin` for `blob:` is the inner http(s) origin.
        "http" | "https" | "blob" => download_url.origin() == login.origin(),
        // `data:` has an opaque origin; allow only after the window itself
        // has already been confirmed as the live Web origin.
        "data" => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Page, Status};

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    fn login() -> Url {
        url("http://127.0.0.1:4400/?token=fixture")
    }

    fn live_page() -> Url {
        url("http://127.0.0.1:4400/workspace")
    }

    #[test]
    fn prefers_destination_filename_over_url_basename() {
        let workspace = url("http://127.0.0.1:4400/api/workspace-file/download?id=1");
        assert_eq!(
            download_name(Path::new("/tmp/notes.pdf"), &workspace).as_deref(),
            Some("notes.pdf")
        );
        let blob = url("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        assert_eq!(
            download_name(Path::new("/tmp/screenshot.png"), &blob).as_deref(),
            Some("screenshot.png")
        );
    }

    #[test]
    fn falls_back_to_decoded_url_basename_when_destination_name_is_missing() {
        let named = url("http://127.0.0.1:4400/files/report%20final.txt");
        assert_eq!(
            download_name(Path::new(""), &named).as_deref(),
            Some("report final.txt")
        );
        assert_eq!(
            download_name(Path::new("/"), &named).as_deref(),
            Some("report final.txt")
        );
    }

    #[test]
    fn rejects_path_traversal_and_invalid_filenames() {
        assert_eq!(validated_name("report.txt"), Some("report.txt"));
        assert_eq!(validated_name("screenshot.png"), Some("screenshot.png"));
        assert_eq!(validated_name("../secret.txt"), None);
        assert_eq!(validated_name("foo/bar.txt"), None);
        assert_eq!(validated_name("/etc/passwd"), None);
        assert_eq!(validated_name("."), None);
        assert_eq!(validated_name(".."), None);
        assert_eq!(validated_name(""), None);
        #[cfg(windows)]
        {
            assert_eq!(validated_name("..\\secret.txt"), None);
            assert_eq!(validated_name("C:report.txt"), None);
        }

        let fallback = url("http://127.0.0.1:4400/files/ok.txt");
        // Directory components in the suggested destination are stripped; only
        // the sanitized basename is used, so the file stays in the download dir.
        assert_eq!(
            download_name(Path::new("../secret.txt"), &fallback).as_deref(),
            Some("secret.txt")
        );
        // A decoded URL basename that still traverses must be rejected.
        assert_eq!(
            download_name(
                Path::new(""),
                &url("http://127.0.0.1:4400/files/..%2fsecret.txt")
            ),
            None
        );
    }

    #[test]
    fn suffixes_duplicate_filenames_in_the_download_directory() {
        let dir = tempfile::tempdir().unwrap();
        let first = unique_path(dir.path(), "report.txt").unwrap();
        assert_eq!(first, dir.path().join("report.txt"));
        std::fs::write(&first, b"one").unwrap();
        let second = unique_path(dir.path(), "report.txt").unwrap();
        assert_eq!(second, dir.path().join("report (1).txt"));
        std::fs::write(&second, b"two").unwrap();
        assert_eq!(
            unique_path(dir.path(), "report.txt").unwrap(),
            dir.path().join("report (2).txt")
        );

        let plain = unique_path(dir.path(), "notes").unwrap();
        assert_eq!(plain, dir.path().join("notes"));
        std::fs::write(&plain, b"plain").unwrap();
        assert_eq!(
            unique_path(dir.path(), "notes").unwrap(),
            dir.path().join("notes (1)")
        );

        assert_eq!(unique_path(Path::new("relative-dir"), "report.txt"), None);
    }

    #[test]
    fn allows_same_origin_http_and_same_origin_blob_or_data() {
        let login = login();
        let current = live_page();
        assert!(allows_download(
            &Page::Web,
            Some(&login),
            &current,
            &url("http://127.0.0.1:4400/api/workspace-file/download?id=1"),
        ));
        assert!(allows_download(
            &Page::Web,
            Some(&login),
            &current,
            &url("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
        ));
        assert!(allows_download(
            &Page::Web,
            Some(&login),
            &current,
            &url("data:image/png;base64,abcd"),
        ));
    }

    #[test]
    fn rejects_downloads_unless_the_window_is_on_the_live_web_origin() {
        let login = login();
        let current = live_page();
        let download = url("http://127.0.0.1:4400/api/workspace-file/download?id=1");
        assert!(!allows_download(
            &Page::Onboarding,
            Some(&login),
            &current,
            &download
        ));
        assert!(!allows_download(
            &Page::Dormant,
            Some(&login),
            &current,
            &download
        ));
        assert!(!allows_download(
            &Page::Loading(Status::Starting, None),
            Some(&login),
            &current,
            &download
        ));
        assert!(!allows_download(&Page::Web, None, &current, &download));
        assert!(!allows_download(
            &Page::Web,
            Some(&login),
            &url("http://127.0.0.1:4401/workspace"),
            &download
        ));
        assert!(!allows_download(
            &Page::Web,
            Some(&login),
            &url("tauri://localhost/loading.html"),
            &download
        ));
        assert!(!allows_download(
            &Page::Web,
            Some(&login),
            &url("http://user@127.0.0.1:4400/workspace"),
            &download
        ));
    }

    #[test]
    fn rejects_external_http_https_and_file_download_urls() {
        let login = login();
        let current = live_page();
        for download in [
            "https://example.com/malware.exe",
            "http://127.0.0.1:4401/file.bin",
            "http://localhost:4400/file.bin",
            "https://127.0.0.1:4400/file.bin",
            "file:///etc/passwd",
            "blob:https://example.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "http://user@127.0.0.1:4400/file.bin",
        ] {
            assert!(
                !allows_download(&Page::Web, Some(&login), &current, &url(download)),
                "{download}"
            );
        }
    }

    #[test]
    fn uses_preferred_download_dir_when_available_and_falls_back_to_home() {
        let home = tempfile::tempdir().unwrap();
        let downloads = tempfile::tempdir().unwrap();
        assert_eq!(
            select_download_dir(Some(downloads.path().to_owned()), home.path().to_owned()),
            downloads.path()
        );
        assert_eq!(
            select_download_dir(None, home.path().to_owned()),
            home.path()
        );

        let missing = home.path().join("Downloads");
        let selected = select_download_dir(Some(missing.clone()), home.path().to_owned());
        assert_eq!(selected, missing);
        assert!(missing.is_dir());
    }
}
