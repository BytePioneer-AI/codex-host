use std::sync::atomic::{AtomicU64, Ordering};

use tauri::webview::{NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Manager, Theme, WebviewUrl, WebviewWindowBuilder};
use url::Url;

use crate::navigation::{is_app_origin, is_same_web_origin, open_browser};

pub(crate) const PREVIEW_WINDOW_PREFIX: &str = "preview-";

const MAX_PREVIEW_WINDOWS: usize = 12;
const DEFAULT_PREVIEW_WIDTH: f64 = 960.0;
const DEFAULT_PREVIEW_HEIGHT: f64 = 720.0;
const MIN_PREVIEW_WIDTH: f64 = 320.0;
const MIN_PREVIEW_HEIGHT: f64 = 240.0;
const MAX_TITLE_SEGMENT_CHARS: usize = 80;

static NEXT_PREVIEW_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) fn is_preview_window_label(label: &str) -> bool {
    label.starts_with(PREVIEW_WINDOW_PREFIX)
}

#[cfg(target_os = "macos")]
pub(crate) fn has_open_preview_windows(app: &AppHandle) -> bool {
    app.webview_windows()
        .keys()
        .any(|label| is_preview_window_label(label))
}

#[cfg(target_os = "macos")]
pub(crate) fn has_other_preview_windows(app: &AppHandle, excluding: &str) -> bool {
    app.webview_windows()
        .keys()
        .any(|label| label != excluding && is_preview_window_label(label))
}

fn open_preview_window_count(app: &AppHandle) -> usize {
    app.webview_windows()
        .keys()
        .filter(|label| is_preview_window_label(label))
        .count()
}

#[derive(PartialEq, Eq, Debug)]
pub(crate) enum PreviewNavigation {
    Allow,
    Browser,
    Block,
}

pub(crate) fn classify_preview_navigation(
    nav_url: &Url,
    allowed_url: &Url,
    login_url: Option<&Url>,
) -> PreviewNavigation {
    if nav_url.as_str() == "about:blank" || nav_url == allowed_url {
        return PreviewNavigation::Allow;
    }
    if is_app_origin(nav_url) {
        return PreviewNavigation::Block;
    }
    if login_url.is_some_and(|login| is_same_web_origin(nav_url, login)) {
        return PreviewNavigation::Block;
    }
    match nav_url.scheme() {
        "http" | "https" => PreviewNavigation::Browser,
        _ => PreviewNavigation::Block,
    }
}

fn default_preview_title(locale: &str) -> &'static str {
    if locale.to_ascii_lowercase().starts_with("zh") {
        "图片预览 — CodexHost"
    } else {
        "Image Preview — CodexHost"
    }
}

fn sanitize_title_segment(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_TITLE_SEGMENT_CHARS)
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return None;
    }
    Some(cleaned)
}

fn percent_decode_segment(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| segment.to_owned())
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn extract_preview_filename(url: &Url) -> Option<String> {
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let path = url.path();
    if matches!(
        path,
        "/api/file"
            | "/api/remote-peer/file"
            | "/api/workspace-file/media"
            | "/api/workspace-file/video"
    ) {
        let raw_path = url
            .query_pairs()
            .find(|(key, _)| key == "path")
            .map(|(_, value)| value.into_owned())?;
        let leaf = raw_path
            .rsplit(['/', '\\'])
            .find(|segment| !segment.is_empty())?;
        return sanitize_title_segment(leaf);
    }
    if path == "/api/codexhost/groups/image" {
        return None;
    }
    let last_segment = url
        .path_segments()?
        .rev()
        .find(|segment| !segment.is_empty())?;
    let decoded = percent_decode_segment(last_segment);
    sanitize_title_segment(&decoded)
}

pub(crate) fn preview_window_title(url: &Url, locale: &str) -> String {
    match extract_preview_filename(url) {
        Some(name) => format!("{name} — CodexHost"),
        None => default_preview_title(locale).to_owned(),
    }
}

/// Opens a dedicated, closable, JS-disabled preview window for same-origin
/// image/media resources so "Open Image in New Window" never hijacks the main
/// desktop shell window.
pub(crate) fn open(
    app: &AppHandle,
    url: &Url,
    features: NewWindowFeatures,
    login_url: Option<Url>,
    locale: &str,
    theme: Option<Theme>,
) -> NewWindowResponse<tauri::Wry> {
    if open_preview_window_count(app) >= MAX_PREVIEW_WINDOWS {
        eprintln!(
            "CodexHost: refused to open another preview window (limit {MAX_PREVIEW_WINDOWS} reached)"
        );
        return NewWindowResponse::Deny;
    }

    let label = format!(
        "{PREVIEW_WINDOW_PREFIX}{}",
        NEXT_PREVIEW_ID.fetch_add(1, Ordering::Relaxed)
    );
    let title = preview_window_title(url, locale);
    let about_blank = Url::parse("about:blank").expect("valid about:blank URL");
    let has_position = features.position().is_some();

    let allowed_url = url.clone();
    let nav_login = login_url.clone();
    let popup_login = login_url;

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(about_blank))
        .title(&title)
        .user_agent(&crate::desktop_shell_user_agent())
        .inner_size(DEFAULT_PREVIEW_WIDTH, DEFAULT_PREVIEW_HEIGHT)
        .min_inner_size(MIN_PREVIEW_WIDTH, MIN_PREVIEW_HEIGHT)
        .prevent_overflow()
        .zoom_hotkeys_enabled(true)
        .disable_javascript();

    if !has_position {
        builder = builder.center();
    }
    if let Some(theme) = theme {
        builder = builder.theme(Some(theme));
    }

    builder = builder
        .window_features(features)
        .on_navigation(move |nav_url| {
            match classify_preview_navigation(nav_url, &allowed_url, nav_login.as_ref()) {
                PreviewNavigation::Allow => true,
                PreviewNavigation::Browser => {
                    open_browser(nav_url);
                    false
                }
                PreviewNavigation::Block => false,
            }
        })
        .on_new_window(move |popup_url, _| {
            if !is_app_origin(&popup_url)
                && !popup_login
                    .as_ref()
                    .is_some_and(|login| is_same_web_origin(&popup_url, login))
                && matches!(popup_url.scheme(), "http" | "https")
            {
                open_browser(&popup_url);
            }
            NewWindowResponse::Deny
        });

    match builder.build() {
        Ok(window) => {
            #[cfg(target_os = "macos")]
            {
                let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
            }
            NewWindowResponse::Create { window }
        }
        Err(error) => {
            eprintln!("CodexHost: could not open preview window: {error}");
            NewWindowResponse::Deny
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn generates_safe_localized_preview_window_titles() {
        assert_eq!(
            preview_window_title(
                &url("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
                "zh-CN"
            ),
            "图片预览 — CodexHost"
        );
        assert_eq!(
            preview_window_title(
                &url("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
                "en-US"
            ),
            "Image Preview — CodexHost"
        );
        assert_eq!(
            preview_window_title(&url("data:image/png;base64,iVBORw0KGgo="), "zh-Hans"),
            "图片预览 — CodexHost"
        );
        assert_eq!(
            preview_window_title(
                &url(
                    "http://127.0.0.1:4400/api/file?path=%2Ftmp%2Fdemo%2F%E9%A2%84%E8%A7%88.png&token=secret"
                ),
                "zh-CN"
            ),
            "预览.png — CodexHost"
        );
        assert_eq!(
            preview_window_title(
                &url(
                    "http://127.0.0.1:4400/api/workspace-file/media?sessionId=s1&path=assets%5Cclip.mp4"
                ),
                "en-US"
            ),
            "clip.mp4 — CodexHost"
        );
        assert_eq!(
            preview_window_title(
                &url("http://127.0.0.1:4400/api/codexhost/groups/image?id=abc&token=secret"),
                "zh-CN"
            ),
            "图片预览 — CodexHost"
        );
        assert_eq!(
            preview_window_title(
                &url("http://127.0.0.1:4400/role-avatars/custom/cat%20avatar.png?token=secret"),
                "en-US"
            ),
            "cat avatar.png — CodexHost"
        );
    }

    #[test]
    fn preview_navigation_only_allows_about_blank_and_initial_target_and_routes_external_to_browser()
     {
        let login = url("http://127.0.0.1:4400/?token=secret");
        let target = url("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");

        assert_eq!(
            classify_preview_navigation(&url("about:blank"), &target, Some(&login)),
            PreviewNavigation::Allow
        );
        assert_eq!(
            classify_preview_navigation(&target, &target, Some(&login)),
            PreviewNavigation::Allow
        );
        assert_eq!(
            classify_preview_navigation(
                &url("blob:http://127.0.0.1:4400/11111111-2222-3333-4444-555555555555"),
                &target,
                Some(&login)
            ),
            PreviewNavigation::Block
        );
        assert_eq!(
            classify_preview_navigation(&url("http://127.0.0.1:4400/"), &target, Some(&login)),
            PreviewNavigation::Block
        );
        assert_eq!(
            classify_preview_navigation(
                &url("http://127.0.0.1:4400/api/file?path=%2Ftmp%2Fother.png"),
                &target,
                Some(&login)
            ),
            PreviewNavigation::Block
        );
        assert_eq!(
            classify_preview_navigation(&url("https://example.com/docs"), &target, Some(&login)),
            PreviewNavigation::Browser
        );
        assert_eq!(
            classify_preview_navigation(&url("file:///etc/passwd"), &target, Some(&login)),
            PreviewNavigation::Block
        );
        assert_eq!(
            classify_preview_navigation(
                &crate::navigation::embedded(crate::navigation::LOADING),
                &target,
                Some(&login)
            ),
            PreviewNavigation::Block
        );
    }

    #[test]
    fn recognizes_preview_window_labels() {
        assert!(is_preview_window_label("preview-1"));
        assert!(is_preview_window_label("preview-42"));
        assert!(!is_preview_window_label("main"));
        assert!(!is_preview_window_label("extension"));
    }
}
