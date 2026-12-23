use url::Url;

use crate::zoom::ZOOM_LADDER;

pub(crate) const APP_ORIGIN: &str = if cfg!(windows) {
    "http://tauri.localhost"
} else {
    "tauri://localhost"
};
pub(crate) const ONBOARDING: &str = "/onboarding.html";
pub(crate) const LOADING: &str = "/loading.html";

pub(crate) fn embedded(path: &str) -> Url {
    Url::parse(&format!("{APP_ORIGIN}{path}")).expect("bundled page URL")
}

pub(crate) fn valid_host_route(route: &str) -> bool {
    route.len() <= 2048
        && (route == "/" || route.starts_with("/?") || route.starts_with("/#"))
        && !route
            .chars()
            .any(|value| value.is_control() || value.is_whitespace() || value == '\\')
        && Url::parse("http://127.0.0.1/")
            .and_then(|base| base.join(route))
            .is_ok_and(|target| {
                target.host_str() == Some("127.0.0.1")
                    && target.path() == "/"
                    && !target
                        .query_pairs()
                        .any(|(name, _)| name.eq_ignore_ascii_case("token"))
            })
}

pub(crate) fn apply_host_route(url: &mut Url, route: &str) {
    if !valid_host_route(route) {
        return;
    }
    if let Ok(target) = url.join(route) {
        let token = url
            .query_pairs()
            .find(|(name, _)| name == "token")
            .map(|(_, value)| value.into_owned());
        url.set_query(target.query());
        if let Some(token) = token {
            url.query_pairs_mut().append_pair("token", &token);
        }
        url.set_fragment(target.fragment());
    }
}

/// Whether a host route may be dispatched to the loaded Web UI in place instead
/// of reloading the document: a valid root route carrying a non-empty `session`
/// or `room` query parameter (without `newSessionPath`, which must keep the full
/// navigation parser's precedence), whose fragment is empty or only `sidechat=...`.
pub(crate) fn is_in_page_session_route(route: &str) -> bool {
    valid_host_route(route)
        && Url::parse("http://127.0.0.1/")
            .and_then(|base| base.join(route))
            .is_ok_and(|target| {
                let has_new_session = target
                    .query_pairs()
                    .any(|(name, _)| name == "newSessionPath");
                if has_new_session {
                    return false;
                }
                let has_target = target.query_pairs().any(|(name, value)| {
                    (name == "session" || name == "room") && !value.is_empty()
                });
                match target.fragment() {
                    None | Some("") => has_target,
                    Some(fragment) => {
                        let pairs: Vec<(String, String)> =
                            url::form_urlencoded::parse(fragment.as_bytes())
                                .map(|(name, value)| (name.into_owned(), value.into_owned()))
                                .collect();
                        has_target
                            && !pairs.is_empty()
                            && pairs.iter().all(|(name, _)| name == "sidechat")
                    }
                }
            })
}

/// Whether `show_main(route)` may hand `route` to the already loaded Web UI via
/// `__codexhostDispatchHostRoute` instead of navigating. Requires the main window
/// to be on `Page::Web` at a same-origin Web app path. The document itself
/// confirms whether it contains the app, since the sign-in page shares its URL.
pub(crate) fn should_dispatch_in_page_route(
    page: &crate::Page,
    has_window: bool,
    current_url: Option<&Url>,
    login_url: Option<&Url>,
    route: &str,
) -> bool {
    if !has_window || !matches!(page, crate::Page::Web) || !is_in_page_session_route(route) {
        return false;
    }
    match (current_url, login_url) {
        (Some(current), Some(login)) => {
            current != login
                && is_live_web_document(current, login)
                && matches!(current.path(), "/" | "/index.html")
        }
        _ => false,
    }
}

#[derive(PartialEq, Eq, Debug)]
pub(crate) enum Navigation {
    Embedded,
    Web,
    /// Same-origin previewable image/media resources (`blob:` and same-origin
    /// media endpoints/assets). Allowed through `on_navigation` so WKWebView can
    /// forward `targetFrame == nil` requests ("Open Image in New Window") to
    /// `on_new_window` and keep sandboxed `blob:` preview iframes working, while
    /// never granting `Navigation::Web` top-level document privileges.
    WebPreviewResource,
    Browser,
    Block,
}

#[derive(PartialEq, Eq, Debug)]
pub(crate) enum NewWindowAction {
    /// Open external HTTP(S) destinations in the system default browser.
    Browser,
    /// Open previewable images/media in a dedicated, closable preview window
    /// instead of hijacking the main desktop shell window.
    PreviewWindow,
    /// Navigate the main window only for same-origin top-level Web UI routes.
    MainWeb,
    /// Block embedded, non-preview API, and unsupported-scheme popups.
    Deny,
}

pub(crate) fn is_app_origin(url: &Url) -> bool {
    let has_userinfo = !url.username().is_empty() || url.password().is_some();
    let matches_host = if cfg!(windows) {
        url.scheme() == "http" && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    };
    matches_host && url.port().is_none() && !has_userinfo
}

/// Returns true only for HTTP(S) URLs on the exact live Web origin without userinfo.
pub(crate) fn is_same_web_origin(url: &Url, login: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && login.origin() == url.origin()
}

/// Returns true for `blob:` URLs whose inner URL is on the exact live Web origin
/// without userinfo.
pub(crate) fn is_same_web_blob(url: &Url, login: &Url) -> bool {
    url.scheme() == "blob"
        && Url::parse(url.path()).is_ok_and(|inner| is_same_web_origin(&inner, login))
}

fn has_preview_media_extension(path: &str) -> bool {
    let Some(segment) = path.rsplit('/').next() else {
        return false;
    };
    let Some((_, ext)) = segment.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "svg"
            | "avif"
            | "mp4"
            | "m4v"
            | "mov"
            | "webm"
            | "ogv"
            | "mp3"
    )
}

/// Same-origin resource endpoints and static image/media assets that must never
/// replace the main SPA window.
pub(crate) fn is_preview_media_path(path: &str) -> bool {
    if matches!(
        path,
        "/api/file"
            | "/api/remote-peer/file"
            | "/api/workspace-file/media"
            | "/api/workspace-file/video"
            | "/api/codexhost/groups/image"
    ) {
        return true;
    }
    if path.starts_with("/role-avatars/") || path.starts_with("/group-avatars/") {
        return true;
    }
    if path.starts_with("/harness-icons/") && path != "/harness-icons/presentation.json" {
        return true;
    }
    !path.starts_with("/api/") && has_preview_media_extension(path)
}

pub(crate) fn is_preview_media_url(url: &Url, login: &Url) -> bool {
    is_same_web_blob(url, login)
        || (is_same_web_origin(url, login) && is_preview_media_path(url.path()))
}

/// Same-origin top-level Web UI documents that may legitimately load in the main window.
pub(crate) fn is_main_web_page_path(path: &str) -> bool {
    matches!(path, "/" | "/index.html" | "/extensions")
}

/// Normalize an arbitrary HTTP(S) target URL into an origin-only URL suitable
/// for registering as `active_origin` (never retaining path, query, or fragment).
pub(crate) fn normalize_registered_origin(url: &Url) -> Result<Url, String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Only http and https computer addresses are supported".into());
    }
    if url.host_str().is_none() {
        return Err("Computer address is missing a host".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Computer address must not include userinfo".into());
    }
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        return Err("Computer address has no valid origin".into());
    }
    Url::parse(&format!("{origin}/")).map_err(|error| error.to_string())
}

/// Returns true only for HTTP(S) URLs on the exact live Web origin without
/// userinfo that are not image/media preview resources.
pub(crate) fn is_live_web_document(url: &Url, login: &Url) -> bool {
    is_same_web_origin(url, login) && !is_preview_media_path(url.path())
}

pub(crate) fn classify(
    url: &Url,
    home_login: Option<&Url>,
    active_origin: Option<&Url>,
) -> Navigation {
    if is_app_origin(url) {
        return match url.path() {
            ONBOARDING | LOADING => Navigation::Embedded,
            _ => Navigation::Block,
        };
    }
    for allowed in [active_origin, home_login].into_iter().flatten() {
        if is_preview_media_url(url, allowed) {
            return Navigation::WebPreviewResource;
        }
        if is_same_web_origin(url, allowed) {
            return Navigation::Web;
        }
    }
    match url.scheme() {
        "http" | "https" => Navigation::Browser,
        _ => Navigation::Block,
    }
}

pub(crate) fn classify_new_window(
    url: &Url,
    home_login: Option<&Url>,
    active_origin: Option<&Url>,
) -> NewWindowAction {
    if is_app_origin(url) {
        return NewWindowAction::Deny;
    }
    for allowed in [active_origin, home_login].into_iter().flatten() {
        if is_preview_media_url(url, allowed) {
            return NewWindowAction::PreviewWindow;
        }
        if is_same_web_origin(url, allowed) {
            return if is_main_web_page_path(url.path()) {
                NewWindowAction::MainWeb
            } else {
                NewWindowAction::Deny
            };
        }
    }
    match url.scheme() {
        "http" | "https" => NewWindowAction::Browser,
        _ => NewWindowAction::Deny,
    }
}

pub(crate) fn open_browser(url: &Url) {
    let url = url.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if codexhost_platform::open_external_url(url.as_str()).is_err() {
            // A link can contain credentials; don't write the URL to diagnostics.
            eprintln!("CodexHost: could not open the system browser");
        }
    });
}

/// Returns the canonical ASCII origin (`scheme://host[:port]`) for HTTP(S) URLs
/// without userinfo, matching browser `URL.prototype.origin`.
pub(crate) fn origin_string(url: &Url) -> Option<String> {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    (origin != "null").then_some(origin)
}

pub(crate) fn home_origin_sync_script(nonce: &str, home_origin: &str) -> String {
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".into());
    let origin_json = serde_json::to_string(home_origin).unwrap_or_else(|_| "null".into());
    format!("window.__codexhostSyncHomeOrigin?.({nonce_json}, {origin_json});")
}

pub(crate) fn initialization_script(
    initial_zoom_percent: u16,
    boot_id: &str,
    home_origin: Option<&str>,
    home_origin_nonce: &str,
) -> String {
    initialization_script_with_capabilities(
        initial_zoom_percent,
        boot_id,
        home_origin,
        home_origin_nonce,
        true,
        crate::sidebar_webview::is_supported_platform(),
    )
}

pub(crate) fn session_initialization_script(
    initial_zoom_percent: u16,
    boot_id: &str,
    home_origin: Option<&str>,
    home_origin_nonce: &str,
) -> String {
    initialization_script_with_capabilities(
        initial_zoom_percent,
        boot_id,
        home_origin,
        home_origin_nonce,
        false,
        false,
    )
}

fn initialization_script_with_capabilities(
    initial_zoom_percent: u16,
    boot_id: &str,
    home_origin: Option<&str>,
    home_origin_nonce: &str,
    supports_native_downloads: bool,
    supports_sidebar_browser: bool,
) -> String {
    let config = serde_json::json!({
        "appOrigin": APP_ORIGIN,
        "onboarding": ONBOARDING,
        "loading": LOADING,
        "isWindows": cfg!(target_os = "windows"),
        "isMacos": cfg!(target_os = "macos"),
        "supportsNativeDownloads": supports_native_downloads,
        "supportsSidebarBrowser": supports_sidebar_browser,
        "sidebarBrowserVersion": crate::sidebar_webview::SIDEBAR_BROWSER_BRIDGE_VERSION,
        "zoomLadder": ZOOM_LADDER,
        "initialZoomPercent": initial_zoom_percent,
        "bootId": boot_id,
        "homeOrigin": home_origin,
        "homeOriginNonce": home_origin_nonce,
    });
    format!(
        "window.__CODEXHOST_DESKTOP_SHELL__ = true;\n(() => {{\n{script}\n__codexhostDesktopShellInit({config});\n}})();\n",
        script = include_str!("init_script.js"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permits_bundled_pages_and_the_exact_live_web_origin_only() {
        let web = Url::parse("http://127.0.0.1:4400/?token=fixture").unwrap();
        for (url, expected) in [
            (embedded(ONBOARDING), Navigation::Embedded),
            (
                embedded("/loading.html?status=reconnecting"),
                Navigation::Embedded,
            ),
            (embedded("/untrusted.html"), Navigation::Block),
            (web.join("/path#updates").unwrap(), Navigation::Web),
            (
                Url::parse("http://127.0.0.1:4401/").unwrap(),
                Navigation::Browser,
            ),
            (
                Url::parse("http://localhost:4400/").unwrap(),
                Navigation::Browser,
            ),
            (
                Url::parse("https://127.0.0.1:4400/").unwrap(),
                Navigation::Browser,
            ),
            (
                Url::parse("https://example.com/").unwrap(),
                Navigation::Browser,
            ),
            (
                Url::parse("file:///example.html").unwrap(),
                Navigation::Block,
            ),
            (
                Url::parse("data:text/html,example").unwrap(),
                Navigation::Block,
            ),
            (
                Url::parse("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
                    .unwrap(),
                Navigation::WebPreviewResource,
            ),
            (
                Url::parse("blob:http://user@127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
                    .unwrap(),
                Navigation::Block,
            ),
            (
                Url::parse("blob:https://example.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
                    .unwrap(),
                Navigation::Block,
            ),
            (
                Url::parse("data:image/png;base64,iVBORw0KGgo=").unwrap(),
                Navigation::Block,
            ),
            (
                web.join("/api/file?path=%2Ftmp%2Fpreview.png").unwrap(),
                Navigation::WebPreviewResource,
            ),
            (
                web.join("/api/workspace-file/media?sessionId=s1&path=a.mp4")
                    .unwrap(),
                Navigation::WebPreviewResource,
            ),
            (
                web.join("/api/codexhost/groups/image?id=1").unwrap(),
                Navigation::WebPreviewResource,
            ),
            (
                web.join("/role-avatars/custom/avatar.png").unwrap(),
                Navigation::WebPreviewResource,
            ),
            (
                web.join("/codex.png").unwrap(),
                Navigation::WebPreviewResource,
            ),
        ] {
            assert_eq!(
                classify(&url, Some(&web), None),
                expected,
                "{}",
                url.as_str()
            );
        }
        assert_eq!(classify(&web, None, None), Navigation::Browser);
        assert_eq!(
            classify(
                &Url::parse("data:image/png;base64,iVBORw0KGgo=").unwrap(),
                None,
                None
            ),
            Navigation::Block
        );
    }

    #[test]
    fn permits_registered_active_origin_including_ssh_loopback_and_rejects_unregistered_origins() {
        let home = Url::parse("http://127.0.0.1:4400/?token=home-secret").unwrap();
        let remote_https =
            normalize_registered_origin(&Url::parse("https://mac.example.com/#token=abc").unwrap())
                .unwrap();
        let ssh_tunnel =
            normalize_registered_origin(&Url::parse("http://127.0.0.1:54321/#token=ssh").unwrap())
                .unwrap();

        assert_eq!(remote_https.as_str(), "https://mac.example.com/");
        assert_eq!(ssh_tunnel.as_str(), "http://127.0.0.1:54321/");
        assert!(
            normalize_registered_origin(&Url::parse("http://user:pass@127.0.0.1:54321/").unwrap())
                .is_err()
        );
        assert!(normalize_registered_origin(&Url::parse("file:///etc/passwd").unwrap()).is_err());

        // Remote HTTPS active_origin allowed alongside home; other origins go to Browser.
        assert_eq!(
            classify(
                &Url::parse("https://mac.example.com/?session=1").unwrap(),
                Some(&home),
                Some(&remote_https)
            ),
            Navigation::Web
        );
        assert_eq!(
            classify(
                &Url::parse("http://127.0.0.1:4400/").unwrap(),
                Some(&home),
                Some(&remote_https)
            ),
            Navigation::Web
        );
        assert_eq!(
            classify(
                &Url::parse("https://evil.example.com/").unwrap(),
                Some(&home),
                Some(&remote_https)
            ),
            Navigation::Browser
        );
        assert_eq!(
            classify(
                &Url::parse("http://127.0.0.1:54321/").unwrap(),
                Some(&home),
                Some(&remote_https)
            ),
            Navigation::Browser
        );

        // Registered SSH loopback tunnel origin is matched by exact port.
        assert_eq!(
            classify(
                &Url::parse("http://127.0.0.1:54321/?session=2").unwrap(),
                Some(&home),
                Some(&ssh_tunnel)
            ),
            Navigation::Web
        );
        assert_eq!(
            classify(
                &Url::parse("http://127.0.0.1:54322/").unwrap(),
                Some(&home),
                Some(&ssh_tunnel)
            ),
            Navigation::Browser
        );
    }

    #[test]
    fn routes_new_window_media_to_preview_window_and_never_hijacks_main_for_resources() {
        let web = Url::parse("http://127.0.0.1:4400/?token=fixture").unwrap();
        for (url, expected) in [
            (
                Url::parse("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
                    .unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                web.join("/api/file?path=%2Ftmp%2Fchart.png").unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                web.join("/api/remote-peer/file?sessionId=web-remote:1&path=pic.webp")
                    .unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                web.join("/api/workspace-file/media?sessionId=s1&path=demo.mp4")
                    .unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                web.join("/api/workspace-file/video?sessionId=s1&path=demo.mov")
                    .unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                web.join("/api/codexhost/groups/image?id=img-1").unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                web.join("/role-avatars/custom/cat.png").unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                web.join("/harness-icons/codex").unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                web.join("/assets/hero.png").unwrap(),
                NewWindowAction::PreviewWindow,
            ),
            (
                Url::parse("data:image/png;base64,iVBORw0KGgo=").unwrap(),
                NewWindowAction::Deny,
            ),
            (web.join("/").unwrap(), NewWindowAction::MainWeb),
            (
                web.join("/?session=thread-1#section").unwrap(),
                NewWindowAction::MainWeb,
            ),
            (web.join("/index.html").unwrap(), NewWindowAction::MainWeb),
            (web.join("/extensions").unwrap(), NewWindowAction::MainWeb),
            (
                web.join("/api/workspace-file/download?sessionId=s1&path=a.zip")
                    .unwrap(),
                NewWindowAction::Deny,
            ),
            (
                web.join("/api/ch/v1/threads").unwrap(),
                NewWindowAction::Deny,
            ),
            (
                web.join("/harness-icons/presentation.json").unwrap(),
                NewWindowAction::Deny,
            ),
            (web.join("/unknown-route").unwrap(), NewWindowAction::Deny),
            (embedded(ONBOARDING), NewWindowAction::Deny),
            (embedded(LOADING), NewWindowAction::Deny),
            (
                Url::parse("blob:http://user@127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
                    .unwrap(),
                NewWindowAction::Deny,
            ),
            (
                Url::parse("blob:https://example.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
                    .unwrap(),
                NewWindowAction::Deny,
            ),
            (
                Url::parse("data:text/html,<script>alert(1)</script>").unwrap(),
                NewWindowAction::Deny,
            ),
            (
                Url::parse("file:///etc/passwd").unwrap(),
                NewWindowAction::Deny,
            ),
            (
                Url::parse("https://example.com/docs").unwrap(),
                NewWindowAction::Browser,
            ),
            (
                Url::parse("http://127.0.0.1:4401/").unwrap(),
                NewWindowAction::Browser,
            ),
        ] {
            assert_eq!(
                classify_new_window(&url, Some(&web), None),
                expected,
                "{}",
                url.as_str()
            );
        }

        // Before live Web login, blob/data URLs must never open preview windows.
        assert_eq!(
            classify_new_window(
                &Url::parse("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
                    .unwrap(),
                None,
                None
            ),
            NewWindowAction::Deny
        );
        assert_eq!(
            classify_new_window(
                &Url::parse("data:image/png;base64,iVBORw0KGgo=").unwrap(),
                None,
                None
            ),
            NewWindowAction::Deny
        );
    }

    #[test]
    fn accepts_only_root_routes_and_preserves_the_web_token() {
        assert!(valid_host_route("/"));
        assert!(valid_host_route("/?session=thread-1"));
        assert!(valid_host_route("/#connect-devices"));
        assert!(!valid_host_route("/settings"));
        assert!(!valid_host_route("/?token=leak"));
        assert!(!valid_host_route("/?TOKEN=leak"));
        let mut url = Url::parse("http://127.0.0.1:4400/?token=secret").unwrap();
        apply_host_route(&mut url, "/?session=thread-1");
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:4400/?session=thread-1&token=secret"
        );
    }

    #[test]
    fn switches_only_session_and_room_routes_in_place() {
        for route in [
            "/?session=thread-1",
            "/?session=p1&relatedKind=subagent&relatedChild=c1",
            "/?session=p1#sidechat=sc1",
            "/?room=r1",
        ] {
            assert!(is_in_page_session_route(route), "{route}");
        }
        for route in [
            "/",
            "/#settings",
            "/#sidechat=sc1",
            "/?session=",
            "/?room=",
            "/?session=t1#settings",
            "/?session=p1&newSessionPath=%2Ftmp",
            "/?room=r1&newSessionPath=",
            "/?session=p1&newSessionPath=%2Ftmp#sidechat=sc1",
            "/?token=leak",
            "/settings",
        ] {
            assert!(!is_in_page_session_route(route), "{route}");
        }
    }

    #[test]
    fn dispatches_in_place_only_from_the_loaded_live_web_page() {
        use crate::{Page, Status};
        let login = Url::parse("http://127.0.0.1:4400/?token=fixture").unwrap();
        let main = login.join("/?session=old").unwrap();
        let cases = [
            (Page::Web, true, Some(main.clone()), true),
            (
                Page::Web,
                true,
                Some(login.join("/index.html").unwrap()),
                true,
            ),
            (
                Page::Web,
                true,
                Some(login.join("/extensions").unwrap()),
                false,
            ),
            (Page::Web, true, Some(login.clone()), false),
            (Page::Web, true, Some(embedded(LOADING)), false),
            (Page::Web, true, Some(embedded(ONBOARDING)), false),
            (
                Page::Web,
                true,
                Some(Url::parse("about:blank").unwrap()),
                false,
            ),
            (
                Page::Web,
                true,
                Some(Url::parse("http://127.0.0.1:4401/").unwrap()),
                false,
            ),
            (Page::Web, false, Some(main.clone()), false),
            (Page::Web, true, None, false),
            (
                Page::Loading(Status::Starting, None),
                true,
                Some(main.clone()),
                false,
            ),
            (Page::Onboarding, true, Some(main.clone()), false),
            (Page::Dormant, true, Some(main), false),
        ];
        for (case_idx, (page, has_window, current_url, expected)) in cases.into_iter().enumerate() {
            assert_eq!(
                should_dispatch_in_page_route(
                    &page,
                    has_window,
                    current_url.as_ref(),
                    Some(&login),
                    "/?session=thread-1"
                ),
                expected,
                "case {case_idx} {}",
                current_url.map(|url| url.to_string()).unwrap_or_default()
            );
        }
        let main = login.join("/").unwrap();
        for route in [
            "/",
            "/#settings",
            "/?token=leak",
            "/?session=p1&newSessionPath=%2Ftmp",
            "/?room=r1&newSessionPath=",
        ] {
            assert!(
                !should_dispatch_in_page_route(&Page::Web, true, Some(&main), Some(&login), route),
                "{route}"
            );
        }
        assert!(
            !should_dispatch_in_page_route(&Page::Web, true, Some(&main), None, "/?session=t1"),
            "no login URL means the Web UI cannot be identified"
        );
    }

    #[test]
    fn initialization_script_defines_shell_bridges_before_dom_root_access_and_gates_embedded_keys()
    {
        let script = initialization_script(
            125,
            "boot-test-1",
            Some("http://127.0.0.1:4400"),
            "nonce-test-1",
        );
        let main_page_guard_pos = script
            .find("if (!isEmbeddedPage && !isMainWebPage) return;")
            .expect("init script must skip non-main/preview documents");
        let bridge_pos = script
            .find("window.__codexhostShell = Object.freeze")
            .expect("bridge registration must exist");
        let zoom_pos = script
            .find("window.__codexhostZoom = Object.freeze")
            .expect("zoom bridge registration must exist");
        let visibility_pos = script
            .find("window.__codexhostSetWindowHidden =")
            .expect("window visibility bridge registration must exist");
        let notifications_pos = script
            .find("window.__codexhostNotifications = Object.freeze")
            .expect("notifications bridge registration must exist");
        let fonts_pos = script
            .find("window.__codexhostFonts = Object.freeze")
            .expect("fonts bridge registration must exist");
        let host_switcher_pos = script
            .find("window.__codexhostDesktopHostSwitcher = Object.freeze")
            .expect("desktop host switcher bridge registration must exist");
        let root_pos = script
            .find("document.documentElement")
            .expect("root attribute setup must exist");
        assert!(
            main_page_guard_pos < bridge_pos
                && bridge_pos < root_pos
                && zoom_pos < root_pos
                && visibility_pos < root_pos
                && host_switcher_pos < root_pos
                && notifications_pos < root_pos
                && fonts_pos < root_pos,
            "main-page guard and bridges must run before any document.documentElement access at document_start"
        );
        let non_embedded_gate = script[..notifications_pos]
            .rfind("if (!isEmbeddedPage)")
            .expect("notifications bridge must be inside an !isEmbeddedPage branch");
        assert!(
            non_embedded_gate > visibility_pos
                && non_embedded_gate < notifications_pos
                && non_embedded_gate < fonts_pos,
            "notifications and fonts bridges must be explicitly gated to non-embedded pages"
        );
        let host_route_pos = script
            .find("window.__codexhostDispatchHostRoute =")
            .expect("host route dispatcher must exist");
        let host_navigation_pos = script
            .find("window.__codexhostHostNavigation = Object.freeze")
            .expect("host navigation bridge must exist");
        let host_route_gate = script[..host_route_pos]
            .rfind("if (!isEmbeddedPage)")
            .expect("host route bridge must be inside an !isEmbeddedPage branch");
        assert!(
            host_route_gate == non_embedded_gate
                && fonts_pos < host_route_pos
                && host_route_pos < host_navigation_pos
                && host_navigation_pos < root_pos,
            "host route bridge must be gated to non-embedded pages and registered before the DOM is touched"
        );
        assert!(
            script.contains("\"homeOrigin\":\"http://127.0.0.1:4400\"")
                && script.contains("\"homeOriginNonce\":\"nonce-test-1\"")
                && script.contains("__codexhostSyncHomeOrigin")
                && !script.contains("isLoopbackOrigin"),
            "local-only bridges must be gated by exact homeOrigin instead of loopback hostname"
        );
        assert!(
            script.contains("window_visibility_get")
                && script.contains("codexhost:window-hidden-change")
                && script.contains("data-codexhost-window-hidden"),
            "visibility bridge must sync initial state, notify Web UI, and toggle the root attribute"
        );

        let keydown_pos = script
            .find("window.addEventListener(\"keydown\"")
            .expect("embedded zoom keydown listener must exist");
        let embedded_gate = script[..keydown_pos]
            .rfind("if (isEmbeddedPage)")
            .expect("embedded keydown listener must be inside an isEmbeddedPage branch");
        assert!(
            embedded_gate > zoom_pos && embedded_gate < keydown_pos,
            "embedded keydown branch must be explicitly gated after __codexhostZoom"
        );
        assert_eq!(
            script
                .matches("window.addEventListener(\"keydown\"")
                .count(),
            1,
            "live Web pages must not receive a second window keydown listener from the shell"
        );
        assert!(
            script.contains("AltGraph") && script.contains("\"Dead\""),
            "embedded key handler must guard AltGraph and Dead keys"
        );
        assert!(
            script.contains("\"zoomLadder\":[50,67,75,80,90,100,110,125,150,175,200]")
                && script.contains("\"initialZoomPercent\":125")
                && script.contains("\"bootId\":\"boot-test-1\"")
                && script.contains("\"sidebarBrowserVersion\":1")
                && script.contains("sidebar_browser_ensure")
                && script.contains("sidebar_browser_set_bounds")
                && script.contains("__codexhostDispatchSidebarBrowserEvent")
                && script.contains("listFamilies()")
                && script.contains("invoke(\"list_system_fonts\")"),
            "zoom ladder, initial zoom percent, bootId, sidebarBrowser, and fonts bridge must be injected from Rust"
        );
    }

    #[test]
    fn formats_exact_home_origin_and_sync_script_without_userinfo() {
        let home = Url::parse("http://127.0.0.1:4400/?token=secret").unwrap();
        assert_eq!(
            origin_string(&home).as_deref(),
            Some("http://127.0.0.1:4400")
        );
        let ssh = Url::parse("http://127.0.0.1:54321/#token=remote").unwrap();
        assert_eq!(
            origin_string(&ssh).as_deref(),
            Some("http://127.0.0.1:54321")
        );
        assert_ne!(origin_string(&home), origin_string(&ssh));
        assert_eq!(
            origin_string(&Url::parse("http://user@127.0.0.1:4400/").unwrap()),
            None
        );
        assert_eq!(
            origin_string(&Url::parse("tauri://localhost/loading.html").unwrap()),
            None
        );
        assert_eq!(
            home_origin_sync_script("nonce-1", "http://127.0.0.1:4400"),
            "window.__codexhostSyncHomeOrigin?.(\"nonce-1\", \"http://127.0.0.1:4400\");"
        );
    }

    #[test]
    fn session_initialization_script_disables_main_only_bridges() {
        let main_script = initialization_script(
            100,
            "boot-test-1",
            Some("http://127.0.0.1:4400"),
            "nonce-test-1",
        );
        let session_script = session_initialization_script(
            100,
            "boot-test-1",
            Some("http://127.0.0.1:4400"),
            "nonce-test-1",
        );
        assert!(main_script.contains("\"supportsNativeDownloads\":true"));
        assert!(session_script.contains("\"supportsNativeDownloads\":false"));
        assert!(session_script.contains("\"supportsSidebarBrowser\":false"));
        assert!(session_script.contains("if (supportsNativeDownloads !== false)"));
        assert!(
            session_script.contains(
                "if (supportsNativeDownloads !== false) {\n      window.__codexhostDesktopHostSwitcher = Object.freeze"
            )
        );
    }
}
