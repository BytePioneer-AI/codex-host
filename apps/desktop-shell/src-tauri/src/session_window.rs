use std::sync::atomic::{AtomicU64, Ordering};

use tauri::webview::{NewWindowResponse, PermissionResponse};
use tauri::{AppHandle, Manager, Theme, WebviewUrl, WebviewWindowBuilder};
use url::Url;

use crate::navigation::{
    Navigation, NewWindowAction, apply_host_route, open_browser, valid_host_route,
};
use crate::{Shell, context_menu, desktop_shell_user_agent, download, navigation, preview_window};

pub(crate) const SESSION_WINDOW_PREFIX: &str = "session-";

const MAX_SESSION_WINDOWS: usize = 12;
const DEFAULT_SESSION_WIDTH: f64 = 1040.0;
const DEFAULT_SESSION_HEIGHT: f64 = 760.0;
const MIN_SESSION_WIDTH: f64 = 400.0;
const MIN_SESSION_HEIGHT: f64 = 320.0;
const MAX_TITLE_CHARS: usize = 80;

static NEXT_SESSION_WINDOW_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) fn is_session_window_label(label: &str) -> bool {
    label.starts_with(SESSION_WINDOW_PREFIX)
}

pub(crate) fn has_open_session_windows(app: &AppHandle) -> bool {
    open_session_window_count(app) > 0
}

#[cfg(target_os = "macos")]
pub(crate) fn has_other_session_windows(app: &AppHandle, excluding: &str) -> bool {
    app.webview_windows()
        .keys()
        .any(|label| label != excluding && is_session_window_label(label))
}

fn open_session_window_count(app: &AppHandle) -> usize {
    app.webview_windows()
        .keys()
        .filter(|label| is_session_window_label(label))
        .count()
}

pub(crate) fn sanitize_window_title(raw: Option<&str>) -> String {
    let cleaned = raw
        .map(|value| {
            value
                .chars()
                .filter(|ch| !ch.is_control())
                .collect::<String>()
                .trim()
                .chars()
                .take(MAX_TITLE_CHARS)
                .collect::<String>()
        })
        .unwrap_or_default();
    if cleaned.is_empty() {
        "CodexHost".to_owned()
    } else {
        format!("{cleaned} — CodexHost")
    }
}

pub(crate) fn build_session_window_url(base_url: &Url, route: &str) -> Result<Url, String> {
    if !valid_host_route(route) {
        return Err("Invalid session route for new window".to_owned());
    }
    let mut target = base_url.clone();
    apply_host_route(&mut target, route);
    Ok(target)
}

/// Opens a dedicated, independently movable/resizable OS window pointed at a
/// specific session or group route on the live Web origin. Closing this window
/// destroys only the secondary window without hiding the main window or stopping
/// background agents.
pub(crate) fn open(
    app: &AppHandle,
    base_url: &Url,
    route: &str,
    title: Option<&str>,
) -> Result<String, String> {
    if open_session_window_count(app) >= MAX_SESSION_WINDOWS {
        return Err(format!(
            "Cannot open more than {MAX_SESSION_WINDOWS} separate session windows at once"
        ));
    }

    let target_url = build_session_window_url(base_url, route)?;
    let label = format!(
        "{SESSION_WINDOW_PREFIX}{}",
        NEXT_SESSION_WINDOW_ID.fetch_add(1, Ordering::Relaxed)
    );
    let window_title = sanitize_window_title(title);

    let shell = app.state::<Shell>();
    let (initial_zoom_percent, initial_scale) = {
        let zoom = shell.zoom.lock().unwrap();
        (zoom.percent(), zoom.scale())
    };
    let boot_id = shell.boot_id.clone();
    let home_origin_nonce = shell.home_origin_nonce.clone();
    let initial_home_origin = {
        let mut view = shell.view.lock().unwrap();
        view.session_origins.insert(label.clone(), base_url.clone());
        view.home_login.as_ref().and_then(navigation::origin_string)
    };
    let theme: Option<Theme> = *shell.theme.lock().unwrap();

    let permission_app = app.clone();
    let permission_label = label.clone();
    let navigation_app = app.clone();
    let navigation_label = label.clone();
    let popup_app = app.clone();
    let popup_label = label.clone();

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(target_url))
        .title(&window_title)
        .user_agent(&desktop_shell_user_agent())
        .inner_size(DEFAULT_SESSION_WIDTH, DEFAULT_SESSION_HEIGHT)
        .min_inner_size(MIN_SESSION_WIDTH, MIN_SESSION_HEIGHT)
        .center()
        .disable_drag_drop_handler()
        .initialization_script(navigation::session_initialization_script(
            initial_zoom_percent,
            &boot_id,
            initial_home_origin.as_deref(),
            &home_origin_nonce,
        ));
    if let Some(theme) = theme {
        builder = builder.theme(Some(theme));
    }
    #[cfg(target_os = "windows")]
    {
        builder = builder.decorations(false).shadow(true);
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }

    let window = builder
        .on_permission_request(move |webview, kind| {
            let Ok(url) = webview.url() else {
                return PermissionResponse::Deny;
            };
            if !matches!(
                crate::navigation_for_window(&permission_app, &permission_label, &url),
                Navigation::Web | Navigation::WebPreviewResource
            ) {
                return PermissionResponse::Deny;
            }
            let shell = permission_app.state::<Shell>();
            let view = shell.view.lock().unwrap();
            crate::permission_response(view.page_for_window(&permission_label), kind)
        })
        .on_navigation(move |url| {
            let decision = crate::navigation_for_window(&navigation_app, &navigation_label, url);
            if matches!(decision, Navigation::Web | Navigation::WebPreviewResource) {
                crate::release_shortcut_recording_for_window(&navigation_app, &navigation_label);
                true
            } else if matches!(decision, Navigation::Browser) {
                open_browser(url);
                false
            } else {
                false
            }
        })
        .on_new_window(move |url, features| {
            let (action, login_url) =
                crate::new_window_action_for_window(&popup_app, &popup_label, &url);
            match action {
                NewWindowAction::Browser => {
                    open_browser(&url);
                    NewWindowResponse::Deny
                }
                NewWindowAction::PreviewWindow => {
                    let (locale, current_theme) = {
                        let shell = popup_app.state::<Shell>();
                        (shell.locale.clone(), *shell.theme.lock().unwrap())
                    };
                    preview_window::open(
                        &popup_app,
                        &url,
                        features,
                        login_url,
                        &locale,
                        current_theme,
                    )
                }
                NewWindowAction::MainWeb => {
                    let app = popup_app.clone();
                    let target_label = popup_label.clone();
                    let _ = popup_app.run_on_main_thread(move || {
                        if let Some(win) = app.get_webview_window(&target_label) {
                            let _ = win.navigate(url);
                        }
                    });
                    NewWindowResponse::Deny
                }
                NewWindowAction::Deny => NewWindowResponse::Deny,
            }
        })
        .on_download(download::handler)
        .build()
        .map_err(|error| {
            shell.view.lock().unwrap().session_origins.remove(&label);
            format!("Could not open session window: {error}")
        })?;

    if let Err(error) = context_menu::install(&window) {
        eprintln!("CodexHost: could not install context menu on session window: {error}");
    }
    #[cfg(target_os = "windows")]
    if let Err(error) = window.set_resizable(true) {
        eprintln!("CodexHost: could not enable resizing on session window: {error}");
    }
    if let Err(error) = window.set_zoom(initial_scale) {
        eprintln!("CodexHost: could not apply zoom on session window: {error}");
    }
    #[cfg(target_os = "macos")]
    {
        install_session_traffic_lights(app, &label);
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    }
    Ok(label)
}

#[cfg(target_os = "macos")]
fn install_session_traffic_lights(app: &AppHandle, label: &str) {
    let install_on_main = |app: &AppHandle, label: &str| {
        let Some(shell) = app.try_state::<Shell>() else {
            return;
        };
        if shell.launcher.is_stopping() {
            return;
        }
        let still_registered = shell
            .view
            .lock()
            .unwrap()
            .session_origins
            .contains_key(label);
        if !still_registered {
            return;
        }
        let Some(window) = app.get_webview_window(label) else {
            return;
        };
        if let Some(guard) = crate::install_macos_traffic_lights(&window) {
            shell
                .session_traffic_lights_guards
                .lock()
                .unwrap()
                .insert(label.to_owned(), guard);
        }
    };
    if objc2::MainThreadMarker::new().is_some() {
        install_on_main(app, label);
        return;
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let main_app = app.clone();
    let main_label = label.to_owned();
    if app
        .run_on_main_thread(move || {
            install_on_main(&main_app, &main_label);
            let _ = tx.send(());
        })
        .is_ok()
    {
        let _ = rx.recv();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_builds_session_and_group_window_urls_while_preserving_token() {
        let base = Url::parse("http://127.0.0.1:4400/?token=secret-123").unwrap();
        let session_url = build_session_window_url(&base, "/?session=thread-42").unwrap();
        assert_eq!(
            session_url.as_str(),
            "http://127.0.0.1:4400/?session=thread-42&token=secret-123"
        );
        let group_url = build_session_window_url(&base, "/?room=room-9").unwrap();
        assert_eq!(
            group_url.as_str(),
            "http://127.0.0.1:4400/?room=room-9&token=secret-123"
        );

        assert!(build_session_window_url(&base, "/?token=hijack").is_err());
        assert!(build_session_window_url(&base, "https://evil.example/").is_err());
        assert!(build_session_window_url(&base, "/api/file?path=/etc/passwd").is_err());
        assert!(build_session_window_url(&base, "/?session=bad\nline").is_err());
    }

    #[test]
    fn sanitizes_session_window_titles() {
        assert_eq!(sanitize_window_title(None), "CodexHost");
        assert_eq!(sanitize_window_title(Some("   \n\t  ")), "CodexHost");
        assert_eq!(
            sanitize_window_title(Some("  Feature\nWork\t#1  ")),
            "FeatureWork#1 — CodexHost"
        );
        let long = "a".repeat(120);
        let title = sanitize_window_title(Some(&long));
        assert_eq!(title, format!("{} — CodexHost", "a".repeat(80)));
    }

    #[test]
    fn identifies_session_window_labels() {
        assert!(is_session_window_label("session-1"));
        assert!(is_session_window_label("session-42"));
        assert!(!is_session_window_label("main"));
        assert!(!is_session_window_label("preview-1"));
    }
}
