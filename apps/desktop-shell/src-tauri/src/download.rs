use std::path::{Component, Path, PathBuf};

use tauri::{
    webview::{DownloadEvent, Webview},
    Manager,
};

/// Handles downloads requested by the web UI (e.g. `<a download>` links).
/// WKWebView/WebView2 never surface these without a shell-side handler, so
/// without this the download button silently does nothing.
pub(crate) fn handler(webview: Webview, event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            match target_path(&webview, &url, &destination) {
                Some(path) => {
                    *destination = path;
                    true
                }
                None => {
                    eprintln!(
                        "CodexHost: rejected download request for {url} (no usable target path)"
                    );
                    false
                }
            }
        }
        DownloadEvent::Finished { success, url, .. } => {
            if !success {
                eprintln!("CodexHost: download of {url} failed");
            }
            true
        }
        _ => true,
    }
}

/// Picks `<home>/Downloads/<filename>`, deriving the filename from the URL
/// (falling back to the suggested destination's name) and deduplicating
/// against existing files with a numeric suffix.
fn target_path(webview: &Webview, url: &tauri::Url, destination: &Path) -> Option<PathBuf> {
    let home = webview.app_handle().path().home_dir().ok()?;
    let mut dir = home.join("Downloads");
    if !dir.is_dir() && std::fs::create_dir_all(&dir).is_err() {
        // Fall back to the home directory when Downloads cannot be created.
        dir = home;
    }
    let name = suggested_name(url).or_else(|| {
        // WKWebView/WebView2 may already carry a usable suggested filename in
        // the destination when the URL itself has none (e.g. an `/export/` path).
        destination.file_name()?.to_str().map(str::to_owned)
    })?;
    let stem = dir.join(validated_name(&name)?);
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
    if !candidate.is_absolute() {
        return None;
    }
    Some(candidate)
}

fn suggested_name(url: &tauri::Url) -> Option<String> {
    // `Url::path()` already excludes the query string, so the last path
    // segment is the bare filename (no `?`/`&` suffix handling needed).
    url.path()
        .rsplit('/')
        .next()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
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
