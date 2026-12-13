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

const MAX_HOST_ROUTE_LEN: usize = 2048;
/// Thread id limit, counted in UTF-16 code units to match JavaScript `string.length`
/// at every producer (extension backend, init script, Web client).
const MAX_THREAD_ID_LEN: usize = 1024;
/// Longest `/?session=<id>` route for a maximum Thread id: each UTF-16 unit expands
/// to at most 9 chars when percent-encoded (a 3-byte BMP character as `%XX%XX%XX`),
/// plus the 10-char `/?session=` prefix. Session routes may exceed the general
/// route limit up to this bound so every documented Thread id can be delivered.
const MAX_SESSION_ROUTE_LEN: usize = 10 + 9 * MAX_THREAD_ID_LEN;

fn valid_thread_id(thread_id: &str) -> bool {
    !thread_id.is_empty() && thread_id.encode_utf16().count() <= MAX_THREAD_ID_LEN
}

/// Decoded Thread id of a pure `/?session=<id>` route, without length validation.
fn session_thread_id(route: &str) -> Option<String> {
    let target = Url::parse("http://127.0.0.1/")
        .and_then(|base| base.join(route))
        .ok()?;
    if target
        .fragment()
        .is_some_and(|fragment| !fragment.is_empty())
    {
        return None;
    }
    let mut pairs = target.query_pairs();
    let (name, value) = pairs.next()?;
    if name != "session" || pairs.next().is_some() {
        return None;
    }
    Some(value.into_owned())
}

pub(crate) fn valid_host_route(route: &str) -> bool {
    let within_len = route.len() <= MAX_HOST_ROUTE_LEN
        || (route.len() <= MAX_SESSION_ROUTE_LEN
            && session_thread_id(route).is_some_and(|thread_id| valid_thread_id(&thread_id)));
    within_len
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

/// The Thread id of a root route that only asks for a session, e.g. `/?session=<id>`.
/// Such a route can be delivered to an already-running Web client instead of reloading it.
pub(crate) fn thread_id_from_route(route: &str) -> Option<String> {
    if !valid_host_route(route) {
        return None;
    }
    session_thread_id(route).filter(|thread_id| valid_thread_id(thread_id))
}

pub(crate) fn open_session_script(thread_id: &str) -> String {
    let json = serde_json::to_string(thread_id)
        .unwrap_or_else(|_| "\"\"".to_owned())
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    format!("window.__codexhostDispatchOpenSession?.({json});")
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
    if path.starts_with("/role-avatars/") {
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

/// Whether `url` is a top-level Web document that runs the codexhost Web client
/// and can receive live navigation requests. `/extensions` renders the
/// standalone extension management page without the client.
pub(crate) fn is_web_client_document(url: &Url, login: &Url) -> bool {
    is_same_web_origin(url, login) && matches!(url.path(), "/" | "/index.html")
}

/// Returns true only for HTTP(S) URLs on the exact live Web origin without
/// userinfo that are not image/media preview resources.
pub(crate) fn is_live_web_document(url: &Url, login: &Url) -> bool {
    is_same_web_origin(url, login) && !is_preview_media_path(url.path())
}

pub(crate) fn classify(url: &Url, login_url: Option<&Url>) -> Navigation {
    if is_app_origin(url) {
        return match url.path() {
            ONBOARDING | LOADING => Navigation::Embedded,
            _ => Navigation::Block,
        };
    }
    if let Some(login) = login_url {
        if is_preview_media_url(url, login) {
            return Navigation::WebPreviewResource;
        }
        if is_same_web_origin(url, login) {
            return Navigation::Web;
        }
    }
    match url.scheme() {
        "http" | "https" => Navigation::Browser,
        _ => Navigation::Block,
    }
}

pub(crate) fn classify_new_window(url: &Url, login_url: Option<&Url>) -> NewWindowAction {
    if is_app_origin(url) {
        return NewWindowAction::Deny;
    }
    if let Some(login) = login_url {
        if is_preview_media_url(url, login) {
            return NewWindowAction::PreviewWindow;
        }
        if is_same_web_origin(url, login) {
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

pub(crate) fn initialization_script(initial_zoom_percent: u16, boot_id: &str) -> String {
    let config = serde_json::json!({
        "appOrigin": APP_ORIGIN,
        "onboarding": ONBOARDING,
        "loading": LOADING,
        "isWindows": cfg!(target_os = "windows"),
        "isMacos": cfg!(target_os = "macos"),
        "supportsSidebarBrowser": crate::sidebar_webview::is_supported_platform(),
        "sidebarBrowserVersion": crate::sidebar_webview::SIDEBAR_BROWSER_BRIDGE_VERSION,
        "zoomLadder": ZOOM_LADDER,
        "initialZoomPercent": initial_zoom_percent,
        "bootId": boot_id,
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
            assert_eq!(classify(&url, Some(&web)), expected, "{}", url.as_str());
        }
        assert_eq!(classify(&web, None), Navigation::Browser);
        assert_eq!(
            classify(
                &Url::parse("data:image/png;base64,iVBORw0KGgo=").unwrap(),
                None
            ),
            Navigation::Block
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
                classify_new_window(&url, Some(&web)),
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
                None
            ),
            NewWindowAction::Deny
        );
        assert_eq!(
            classify_new_window(
                &Url::parse("data:image/png;base64,iVBORw0KGgo=").unwrap(),
                None
            ),
            NewWindowAction::Deny
        );
    }

    #[test]
    fn extracts_only_pure_session_routes_for_live_delivery() {
        assert_eq!(
            thread_id_from_route("/?session=thread-1").as_deref(),
            Some("thread-1")
        );
        assert_eq!(
            thread_id_from_route("/?session=example%231").as_deref(),
            Some("example#1")
        );
        for route in [
            "/",
            "/#connect-devices",
            "/?room=room-1",
            "/?session=",
            "/?session=a&room=b",
            "/?session=a#section",
            "/settings",
            "/?token=leak",
        ] {
            assert_eq!(thread_id_from_route(route), None, "{route}");
        }
        assert_eq!(
            open_session_script("thread-\"1\u{2028}"),
            "window.__codexhostDispatchOpenSession?.(\"thread-\\\"1\\u2028\");"
        );
        // Percent-encoded routes for ids at the 1024-unit limit exceed the
        // general 2048-char route limit but must still be accepted.
        let e_acute = "é".repeat(340);
        let e_acute_route = format!("/?session={}", "%C3%A9".repeat(340));
        assert!(e_acute_route.len() > 2048);
        assert!(valid_host_route(&e_acute_route));
        assert_eq!(
            thread_id_from_route(&e_acute_route).as_deref(),
            Some(e_acute.as_str())
        );
        let cjk = "中".repeat(1024);
        let cjk_route = format!("/?session={}", "%E4%B8%AD".repeat(1024));
        assert_eq!(cjk_route.len(), MAX_SESSION_ROUTE_LEN);
        assert!(valid_host_route(&cjk_route));
        assert_eq!(
            thread_id_from_route(&cjk_route).as_deref(),
            Some(cjk.as_str())
        );
        // Astral characters count as 2 UTF-16 units: 512 emoji are exactly at
        // the limit, 513 are over it even though the route fits the session bound.
        let emoji = "😀".repeat(512);
        let emoji_route = format!("/?session={}", "%F0%9F%98%80".repeat(512));
        assert_eq!(
            thread_id_from_route(&emoji_route).as_deref(),
            Some(emoji.as_str())
        );
        let over_emoji_route = format!("/?session={}", "%F0%9F%98%80".repeat(513));
        assert_eq!(thread_id_from_route(&over_emoji_route), None);
        assert!(!valid_host_route(&over_emoji_route));
        let over_cjk_route = format!("/?session={}", "%E4%B8%AD".repeat(1025));
        assert_eq!(thread_id_from_route(&over_cjk_route), None);
        assert!(!valid_host_route(&over_cjk_route));
        // Long non-session routes stay rejected.
        assert!(!valid_host_route(&format!("/?room={}", "x".repeat(3000))));
    }

    #[test]
    fn only_spa_documents_can_receive_live_session_requests() {
        let web = Url::parse("http://127.0.0.1:4400/?token=fixture").unwrap();
        assert!(is_web_client_document(&web, &web));
        assert!(is_web_client_document(&web.join("/index.html").unwrap(), &web));
        assert!(!is_web_client_document(&web.join("/extensions").unwrap(), &web));
        assert!(!is_web_client_document(
            &web.join("/api/file?path=preview.png").unwrap(),
            &web
        ));
        assert!(!is_web_client_document(
            &Url::parse("http://127.0.0.1:4401/").unwrap(),
            &web
        ));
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
    fn initialization_script_defines_shell_bridges_before_dom_root_access_and_gates_embedded_keys()
    {
        let script = initialization_script(125, "boot-test-1");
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
        let root_pos = script
            .find("document.documentElement")
            .expect("root attribute setup must exist");
        assert!(
            main_page_guard_pos < bridge_pos
                && bridge_pos < root_pos
                && zoom_pos < root_pos
                && visibility_pos < root_pos
                && notifications_pos < root_pos,
            "main-page guard and bridges must run before any document.documentElement access at document_start"
        );
        let non_embedded_gate = script[..notifications_pos]
            .rfind("if (!isEmbeddedPage)")
            .expect("notifications bridge must be inside an !isEmbeddedPage branch");
        assert!(
            non_embedded_gate > visibility_pos && non_embedded_gate < notifications_pos,
            "notifications bridge must be explicitly gated to non-embedded pages"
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
                && script.contains("__codexhostDispatchSidebarBrowserEvent"),
            "zoom ladder, initial zoom percent, bootId, and sidebarBrowser bridge must be injected from Rust"
        );
    }
}
