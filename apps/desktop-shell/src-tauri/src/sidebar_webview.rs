use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionResponse, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Rect, WebviewUrl};
use url::Url;

use crate::navigation::{is_app_origin, is_same_web_origin};
use crate::{MAIN, Shell};

pub(crate) const SIDEBAR_WEBVIEW_PREFIX: &str = "sidebar-browser-";
pub(crate) const MAX_SIDEBAR_WEBVIEWS: usize = 8;
pub(crate) const SIDEBAR_BROWSER_BRIDGE_VERSION: u32 = 1;

const MAX_TAB_ID_LEN: usize = 192;
const MAX_URL_LEN: usize = 16 * 1024;
const MIN_EFFECTIVE_SCALE: f64 = 0.25;
const MAX_EFFECTIVE_SCALE: f64 = 4.0;

#[cfg(target_os = "macos")]
const SIDEBAR_DATA_STORE_ID: [u8; 16] = [
    0x63, 0x6f, 0x64, 0x65, 0x78, 0x68, 0x6f, 0x73, 0x74, 0x73, 0x69, 0x64, 0x65, 0x62, 0x72, 0x31,
];

/// `WKWebsiteDataStore.dataStoreForIdentifier` is only honored on macOS 14+;
/// older macOS versions silently fall back to `defaultDataStore`, which would
/// share loopback auth cookies with the main window unless incognito is used.
#[cfg(any(target_os = "macos", test))]
const fn use_persistent_macos_data_store(major_version: isize) -> bool {
    major_version >= 14
}

#[cfg(target_os = "macos")]
fn macos_major_version() -> isize {
    objc2_foundation::NSProcessInfo::processInfo()
        .operatingSystemVersion()
        .majorVersion
}

/// Returns true on platforms where Tauri 2 child Webviews support absolute
/// overlay positioning via `Window::add_child` + `Webview::set_bounds`.
/// Linux `tauri-runtime-wry` packs child Webviews inside a vertical `GtkBox`
/// where `set_bounds` is a no-op, so Linux stays on the standard Web carrier.
pub(crate) const fn is_supported_platform() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidebarBrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
    #[serde(default)]
    pub viewport_width: Option<f64>,
    #[serde(default)]
    pub viewport_height: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct LogicalRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl LogicalRect {
    fn into_tauri_rect(self) -> Rect {
        Rect {
            position: LogicalPosition::new(self.x, self.y).into(),
            size: LogicalSize::new(self.width, self.height).into(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SidebarNavAction {
    Back,
    Forward,
    Reload,
}

impl SidebarNavAction {
    pub(crate) fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "back" => Ok(Self::Back),
            "forward" => Ok(Self::Forward),
            "reload" => Ok(Self::Reload),
            other => Err(format!("Unsupported sidebar browser action: {other}")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SidebarNavigation {
    Allow,
    AllowInitialBlank,
    Block,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidebarBrowserEvent {
    pub tab_id: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loading: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_go_back: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_go_forward: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl SidebarBrowserEvent {
    fn state(
        tab_id: String,
        url: Option<String>,
        title: Option<String>,
        loading: Option<bool>,
        can_go_back: Option<bool>,
        can_go_forward: Option<bool>,
        error: Option<String>,
    ) -> Self {
        Self {
            tab_id,
            kind: "state",
            url,
            title,
            loading,
            can_go_back,
            can_go_forward,
            error,
        }
    }

    fn open_tab(tab_id: String, url: String) -> Self {
        Self {
            tab_id,
            kind: "openTab",
            url: Some(url),
            title: None,
            loading: None,
            can_go_back: None,
            can_go_forward: None,
            error: None,
        }
    }

    fn closed(tab_id: String) -> Self {
        Self {
            tab_id,
            kind: "closed",
            url: None,
            title: None,
            loading: None,
            can_go_back: None,
            can_go_forward: None,
            error: None,
        }
    }
}

pub(crate) fn validate_tab_id(tab_id: &str) -> Result<(), String> {
    if tab_id.is_empty() || tab_id.len() > MAX_TAB_ID_LEN {
        return Err("Invalid sidebar browser tab id".into());
    }
    if !tab_id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.'))
    {
        return Err("Sidebar browser tab id contains unsupported characters".into());
    }
    Ok(())
}

/// Validates an explicit navigation target coming from the main Web UI.
/// Only HTTP(S) URLs without embedded credentials and outside the CodexHost
/// application origins are accepted.
pub(crate) fn validate_sidebar_navigation_url(
    raw_url: &str,
    app_login: Option<&Url>,
) -> Result<Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN {
        return Err("Sidebar browser URL is empty or too long".into());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Invalid sidebar browser URL".to_owned())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Sidebar browser URLs cannot contain credentials".into());
    }
    match classify_sidebar_navigation(&parsed, app_login, true) {
        SidebarNavigation::Allow => Ok(parsed),
        SidebarNavigation::AllowInitialBlank | SidebarNavigation::Block => {
            Err("Sidebar browser URL is not allowed".into())
        }
    }
}

fn is_loopback_host(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "[::1]"
    })
}

fn targets_app_loopback_server(url: &Url, login: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && matches!(login.scheme(), "http" | "https")
        && is_loopback_host(url)
        && is_loopback_host(login)
        && url.port_or_known_default().is_some()
        && url.port_or_known_default() == login.port_or_known_default()
}

/// Classifies an in-webview navigation request for a sidebar child Webview.
/// Blocks every non-HTTP(S) scheme (`file:`, `tauri:`, `javascript:`, `data:`,
/// `blob:`) as well as CodexHost's own embedded and live Web origins (including
/// loopback host aliases on the same port) to prevent recursive nesting or
/// privilege escalation.
pub(crate) fn classify_sidebar_navigation(
    url: &Url,
    app_login: Option<&Url>,
    has_loaded_http: bool,
) -> SidebarNavigation {
    if url.as_str() == "about:blank" {
        return if has_loaded_http {
            SidebarNavigation::Block
        } else {
            SidebarNavigation::AllowInitialBlank
        };
    }
    if is_app_origin(url) {
        return SidebarNavigation::Block;
    }
    if url.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("tauri.localhost") || host.eq_ignore_ascii_case("ipc.localhost")
    }) {
        return SidebarNavigation::Block;
    }
    if app_login.is_some_and(|login| {
        is_same_web_origin(url, login) || targets_app_loopback_server(url, login)
    }) {
        return SidebarNavigation::Block;
    }
    match url.scheme() {
        "http" | "https" if url.host_str().is_some() => SidebarNavigation::Allow,
        _ => SidebarNavigation::Block,
    }
}

/// Converts CSS viewport bounds into clamped window logical DIP coordinates.
/// Uses the ratio of the window's logical inner size to the reported CSS
/// viewport size when available so zoom transitions stay aligned to the exact
/// painted layout, falling back to the controller's zoom scale otherwise.
pub(crate) fn compute_logical_rect(
    bounds: SidebarBrowserBounds,
    window_logical_width: f64,
    window_logical_height: f64,
    fallback_zoom_scale: f64,
) -> Option<LogicalRect> {
    if !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
        || !window_logical_width.is_finite()
        || !window_logical_height.is_finite()
        || window_logical_width <= 0.0
        || window_logical_height <= 0.0
        || bounds.width <= 0.0
        || bounds.height <= 0.0
    {
        return None;
    }

    let fallback = if fallback_zoom_scale.is_finite() && fallback_zoom_scale > 0.0 {
        fallback_zoom_scale.clamp(MIN_EFFECTIVE_SCALE, MAX_EFFECTIVE_SCALE)
    } else {
        1.0
    };

    let scale_x = bounds
        .viewport_width
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|viewport_w| {
            (window_logical_width / viewport_w).clamp(MIN_EFFECTIVE_SCALE, MAX_EFFECTIVE_SCALE)
        })
        .unwrap_or(fallback);
    let scale_y = bounds
        .viewport_height
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|viewport_h| {
            (window_logical_height / viewport_h).clamp(MIN_EFFECTIVE_SCALE, MAX_EFFECTIVE_SCALE)
        })
        .unwrap_or(fallback);

    let left = (bounds.x * scale_x).clamp(0.0, window_logical_width);
    let top = (bounds.y * scale_y).clamp(0.0, window_logical_height);
    let right = ((bounds.x + bounds.width) * scale_x).clamp(left, window_logical_width);
    let bottom = ((bounds.y + bounds.height) * scale_y).clamp(top, window_logical_height);

    let width = right - left;
    let height = bottom - top;
    if width < 1.0 || height < 1.0 {
        return None;
    }

    Some(LogicalRect {
        x: left.round(),
        y: top.round(),
        width: width.round().max(1.0),
        height: height.round().max(1.0),
    })
}

pub(crate) fn event_dispatch_script(event: &SidebarBrowserEvent) -> Option<String> {
    let json = serde_json::to_string(event).ok()?;
    Some(format!(
        "window.__codexhostDispatchSidebarBrowserEvent?.({json});"
    ))
}

#[derive(Clone, Debug)]
struct TabRecord {
    label: String,
    last_used: Instant,
    visible: bool,
    has_loaded_http: Arc<AtomicBool>,
}

struct RegistryState {
    tabs: HashMap<String, TabRecord>,
    max_tabs: usize,
}

impl RegistryState {
    fn new(max_tabs: usize) -> Self {
        Self {
            tabs: HashMap::new(),
            max_tabs,
        }
    }

    fn get_label(&mut self, tab_id: &str, now: Instant) -> Option<String> {
        let entry = self.tabs.get_mut(tab_id)?;
        entry.last_used = now;
        Some(entry.label.clone())
    }

    fn record_insert(
        &mut self,
        tab_id: String,
        label: String,
        has_loaded_http: Arc<AtomicBool>,
        visible: bool,
        now: Instant,
    ) -> Vec<(String, String)> {
        self.tabs.insert(
            tab_id.clone(),
            TabRecord {
                label,
                last_used: now,
                visible,
                has_loaded_http,
            },
        );
        let mut evicted = Vec::new();
        while self.tabs.len() > self.max_tabs {
            let oldest = self
                .tabs
                .iter()
                .filter(|(candidate, _)| candidate.as_str() != tab_id.as_str())
                .min_by_key(|(_, record)| record.last_used)
                .map(|(candidate, _)| candidate.clone());
            let Some(oldest_id) = oldest else {
                break;
            };
            if let Some(removed) = self.tabs.remove(&oldest_id) {
                evicted.push((oldest_id, removed.label));
            }
        }
        evicted
    }

    fn remove(&mut self, tab_id: &str) -> Option<TabRecord> {
        self.tabs.remove(tab_id)
    }

    fn drain_all(&mut self) -> Vec<(String, TabRecord)> {
        self.tabs.drain().collect()
    }
}

pub(crate) struct SidebarBrowserManager {
    state: Mutex<RegistryState>,
    next_id: AtomicU64,
}

impl SidebarBrowserManager {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(RegistryState::new(MAX_SIDEBAR_WEBVIEWS)),
            next_id: AtomicU64::new(1),
        }
    }

    pub(crate) fn has_active_tab(&self) -> bool {
        self.state
            .lock()
            .unwrap()
            .tabs
            .values()
            .any(|tab| tab.visible)
    }

    pub(crate) fn ensure(
        &self,
        app: &AppHandle,
        shell: &Shell,
        tab_id: String,
        bounds: SidebarBrowserBounds,
        initial_url: Option<String>,
    ) -> Result<(), String> {
        if !is_supported_platform() {
            return Err("Native sidebar Webview is not supported on this platform".into());
        }
        validate_tab_id(&tab_id)?;
        let app_login = shell.view.lock().unwrap().last_login.clone();
        let validated_initial = match initial_url {
            Some(raw) => Some(validate_sidebar_navigation_url(&raw, app_login.as_ref())?),
            None => None,
        };

        let existing_label = self
            .state
            .lock()
            .unwrap()
            .get_label(&tab_id, Instant::now());
        if let Some(label) = existing_label {
            if let Some(child) = app.get_webview(&label) {
                self.apply_bounds(app, shell, &tab_id, &child, bounds)?;
                if let Some(url) = validated_initial {
                    if let Some(record) = self.state.lock().unwrap().tabs.get(&tab_id) {
                        record.has_loaded_http.store(true, Ordering::Relaxed);
                    }
                    child.navigate(url).map_err(|error| error.to_string())?;
                }
                return Ok(());
            }
            self.state.lock().unwrap().remove(&tab_id);
        }

        let main_window = app
            .get_window(MAIN)
            .ok_or_else(|| "Main desktop window is unavailable".to_owned())?;
        let rect = resolve_window_logical_rect(&main_window, shell, bounds);
        let initial_rect = rect.unwrap_or(LogicalRect {
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 1.0,
        });

        let label = format!(
            "{SIDEBAR_WEBVIEW_PREFIX}{}",
            self.next_id.fetch_add(1, Ordering::Relaxed)
        );
        let has_loaded_http = Arc::new(AtomicBool::new(validated_initial.is_some()));
        let start_url = validated_initial
            .unwrap_or_else(|| Url::parse("about:blank").expect("valid about:blank URL"));

        let nav_app = app.clone();
        let nav_loaded = has_loaded_http.clone();
        let load_app = app.clone();
        let load_tab_id = tab_id.clone();
        let load_loaded = has_loaded_http.clone();
        let title_app = app.clone();
        let title_tab_id = tab_id.clone();
        let popup_app = app.clone();
        let popup_tab_id = tab_id.clone();

        let builder = WebviewBuilder::new(&label, WebviewUrl::External(start_url))
            .focused(false)
            .on_permission_request(|_, _| PermissionResponse::Default)
            .on_navigation(move |url| {
                let login = nav_app
                    .try_state::<Shell>()
                    .and_then(|shell| shell.view.lock().unwrap().last_login.clone());
                let loaded = nav_loaded.load(Ordering::Relaxed);
                match classify_sidebar_navigation(url, login.as_ref(), loaded) {
                    SidebarNavigation::Allow => {
                        nav_loaded.store(true, Ordering::Relaxed);
                        true
                    }
                    SidebarNavigation::AllowInitialBlank => true,
                    SidebarNavigation::Block => false,
                }
            })
            .on_page_load(move |webview, payload| {
                let url = payload.url();
                if url.as_str() == "about:blank" {
                    return;
                }
                let login = load_app
                    .try_state::<Shell>()
                    .and_then(|shell| shell.view.lock().unwrap().last_login.clone());
                if classify_sidebar_navigation(url, login.as_ref(), true)
                    != SidebarNavigation::Allow
                {
                    return;
                }
                load_loaded.store(true, Ordering::Relaxed);
                let loading = matches!(payload.event(), PageLoadEvent::Started);
                emit_webview_state_async(
                    load_app.clone(),
                    webview,
                    load_tab_id.clone(),
                    Some(url.as_str().to_owned()),
                    None,
                    Some(loading),
                );
            })
            .on_document_title_changed(move |webview, title| {
                let current_url = webview.url().ok();
                if current_url
                    .as_ref()
                    .is_some_and(|url| url.as_str() == "about:blank")
                {
                    return;
                }
                let url_str = current_url.map(|url| url.as_str().to_owned());
                emit_webview_state_async(
                    title_app.clone(),
                    webview,
                    title_tab_id.clone(),
                    url_str,
                    Some(title),
                    None,
                );
            })
            .on_new_window(move |popup_url, _| {
                let login = popup_app
                    .try_state::<Shell>()
                    .and_then(|shell| shell.view.lock().unwrap().last_login.clone());
                if classify_sidebar_navigation(&popup_url, login.as_ref(), true)
                    == SidebarNavigation::Allow
                {
                    emit_event(
                        &popup_app,
                        &SidebarBrowserEvent::open_tab(
                            popup_tab_id.clone(),
                            popup_url.as_str().to_owned(),
                        ),
                    );
                }
                NewWindowResponse::Deny
            });

        #[cfg(target_os = "macos")]
        let builder = if use_persistent_macos_data_store(macos_major_version()) {
            builder.data_store_identifier(SIDEBAR_DATA_STORE_ID)
        } else {
            builder.incognito(true)
        };
        #[cfg(target_os = "windows")]
        let builder =
            builder.data_directory(shell.launcher.data_dir.join("sidebar-browser-profile"));

        let child = main_window
            .add_child(
                builder,
                LogicalPosition::new(initial_rect.x, initial_rect.y),
                LogicalSize::new(initial_rect.width, initial_rect.height),
            )
            .map_err(|error| format!("Could not create sidebar Webview: {error}"))?;

        if !bounds.visible || rect.is_none() {
            let _ = child.hide();
        }

        let evicted = self.state.lock().unwrap().record_insert(
            tab_id,
            label,
            has_loaded_http,
            bounds.visible && rect.is_some(),
            Instant::now(),
        );
        for (evicted_tab_id, evicted_label) in evicted {
            close_webview_by_label(app, &evicted_label);
            emit_event(app, &SidebarBrowserEvent::closed(evicted_tab_id));
        }

        Ok(())
    }

    pub(crate) fn navigate(
        &self,
        app: &AppHandle,
        shell: &Shell,
        tab_id: &str,
        raw_url: &str,
    ) -> Result<(), String> {
        validate_tab_id(tab_id)?;
        let app_login = shell.view.lock().unwrap().last_login.clone();
        let target = validate_sidebar_navigation_url(raw_url, app_login.as_ref())?;
        let label = self
            .state
            .lock()
            .unwrap()
            .get_label(tab_id, Instant::now())
            .ok_or_else(|| "Sidebar browser tab has not been created".to_owned())?;
        let child = app
            .get_webview(&label)
            .ok_or_else(|| "Sidebar browser Webview is no longer active".to_owned())?;
        if let Some(record) = self.state.lock().unwrap().tabs.get(tab_id) {
            record.has_loaded_http.store(true, Ordering::Relaxed);
        }
        child
            .navigate(target)
            .map_err(|error| format!("Could not navigate sidebar Webview: {error}"))
    }

    pub(crate) fn set_bounds(
        &self,
        app: &AppHandle,
        shell: &Shell,
        tab_id: &str,
        bounds: SidebarBrowserBounds,
    ) -> Result<(), String> {
        validate_tab_id(tab_id)?;
        let Some(label) = self.state.lock().unwrap().get_label(tab_id, Instant::now()) else {
            return Ok(());
        };
        let Some(child) = app.get_webview(&label) else {
            self.state.lock().unwrap().remove(tab_id);
            return Ok(());
        };
        self.apply_bounds(app, shell, tab_id, &child, bounds)
    }

    fn apply_bounds(
        &self,
        app: &AppHandle,
        shell: &Shell,
        tab_id: &str,
        child: &tauri::Webview,
        bounds: SidebarBrowserBounds,
    ) -> Result<(), String> {
        let visible = apply_bounds_and_visibility(app, shell, child, bounds)?;
        if let Some(tab) = self.state.lock().unwrap().tabs.get_mut(tab_id) {
            tab.visible = visible;
        }
        Ok(())
    }

    pub(crate) fn nav_action(
        &self,
        app: &AppHandle,
        tab_id: &str,
        action: SidebarNavAction,
    ) -> Result<(), String> {
        validate_tab_id(tab_id)?;
        let Some(label) = self.state.lock().unwrap().get_label(tab_id, Instant::now()) else {
            return Ok(());
        };
        let Some(child) = app.get_webview(&label) else {
            self.state.lock().unwrap().remove(tab_id);
            return Ok(());
        };
        match action {
            SidebarNavAction::Reload => child
                .reload()
                .map_err(|error| format!("Could not reload sidebar Webview: {error}")),
            SidebarNavAction::Back => trigger_history_navigation(&child, false),
            SidebarNavAction::Forward => trigger_history_navigation(&child, true),
        }
    }

    pub(crate) fn close(&self, app: &AppHandle, tab_id: &str) -> Result<(), String> {
        validate_tab_id(tab_id)?;
        if let Some(record) = self.state.lock().unwrap().remove(tab_id) {
            close_webview_by_label(app, &record.label);
        }
        Ok(())
    }

    pub(crate) fn close_all(&self, app: &AppHandle) {
        let records = self.state.lock().unwrap().drain_all();
        for (_, record) in records {
            close_webview_by_label(app, &record.label);
        }
    }
}

fn close_webview_by_label(app: &AppHandle, label: &str) {
    if let Some(webview) = app.get_webview(label) {
        let _ = webview.hide();
        let _ = webview.close();
    }
}

fn resolve_window_logical_rect(
    main_window: &tauri::Window,
    shell: &Shell,
    bounds: SidebarBrowserBounds,
) -> Option<LogicalRect> {
    let scale_factor = main_window
        .scale_factor()
        .ok()
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(1.0);
    let inner = main_window.inner_size().ok()?;
    let logical_w = f64::from(inner.width) / scale_factor;
    let logical_h = f64::from(inner.height) / scale_factor;
    let zoom_scale = shell.zoom.lock().unwrap().scale();
    compute_logical_rect(bounds, logical_w, logical_h, zoom_scale)
}

fn apply_bounds_and_visibility(
    app: &AppHandle,
    shell: &Shell,
    child: &tauri::Webview,
    bounds: SidebarBrowserBounds,
) -> Result<bool, String> {
    let Some(main_window) = app.get_window(MAIN) else {
        return Ok(false);
    };
    let rect = resolve_window_logical_rect(&main_window, shell, bounds);
    let Some(logical_rect) = rect.filter(|_| bounds.visible) else {
        let _ = child.hide();
        return Ok(false);
    };
    child
        .set_bounds(logical_rect.into_tauri_rect())
        .map_err(|error| format!("Could not position sidebar Webview: {error}"))?;
    child
        .show()
        .map_err(|error| format!("Could not show sidebar Webview: {error}"))?;
    Ok(true)
}

fn emit_event(app: &AppHandle, event: &SidebarBrowserEvent) {
    let Some(script) = event_dispatch_script(event) else {
        return;
    };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(main_webview) = handle.get_webview(MAIN) {
            let _ = main_webview.eval(&script);
        }
    });
}

fn emit_webview_state_async(
    app: AppHandle,
    webview: tauri::Webview,
    tab_id: String,
    url: Option<String>,
    title: Option<String>,
    loading: Option<bool>,
) {
    let emit_app = app.clone();
    let fallback_tab = tab_id.clone();
    let fallback_url = url.clone();
    let fallback_title = title.clone();
    let scheduled = webview.with_webview(move |platform| {
        let (can_go_back, can_go_forward) = read_platform_history_flags(&platform);
        emit_event(
            &emit_app,
            &SidebarBrowserEvent::state(
                tab_id,
                url,
                title,
                loading,
                Some(can_go_back),
                Some(can_go_forward),
                None,
            ),
        );
    });
    if scheduled.is_err() {
        emit_event(
            &app,
            &SidebarBrowserEvent::state(
                fallback_tab,
                fallback_url,
                fallback_title,
                loading,
                None,
                None,
                None,
            ),
        );
    }
}

fn trigger_history_navigation(child: &tauri::Webview, forward: bool) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        child
            .with_webview(move |platform| {
                run_platform_history_action(&platform, forward);
            })
            .map_err(|error| format!("Could not navigate sidebar history: {error}"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let script = if forward {
            "window.history.forward();"
        } else {
            "window.history.back();"
        };
        child
            .eval(script)
            .map_err(|error| format!("Could not navigate sidebar history: {error}"))
    }
}

#[cfg(target_os = "macos")]
fn read_platform_history_flags(platform: &tauri::webview::PlatformWebview) -> (bool, bool) {
    let wk = platform.inner() as *const objc2::runtime::AnyObject;
    if wk.is_null() {
        return (false, false);
    }
    unsafe {
        let can_back: bool = objc2::msg_send![wk, canGoBack];
        let can_forward: bool = objc2::msg_send![wk, canGoForward];
        (can_back, can_forward)
    }
}

#[cfg(target_os = "macos")]
fn run_platform_history_action(platform: &tauri::webview::PlatformWebview, forward: bool) {
    let wk = platform.inner() as *const objc2::runtime::AnyObject;
    if wk.is_null() {
        return;
    }
    unsafe {
        let _: *mut objc2::runtime::AnyObject = if forward {
            objc2::msg_send![wk, goForward]
        } else {
            objc2::msg_send![wk, goBack]
        };
    }
}

#[cfg(target_os = "windows")]
fn read_platform_history_flags(platform: &tauri::webview::PlatformWebview) -> (bool, bool) {
    unsafe {
        let Ok(core) = platform.controller().CoreWebView2() else {
            return (false, false);
        };
        let mut can_back = windows::core::BOOL(0);
        let mut can_forward = windows::core::BOOL(0);
        let back = core.CanGoBack(&mut can_back).is_ok() && can_back.as_bool();
        let forward = core.CanGoForward(&mut can_forward).is_ok() && can_forward.as_bool();
        (back, forward)
    }
}

#[cfg(target_os = "windows")]
fn run_platform_history_action(platform: &tauri::webview::PlatformWebview, forward: bool) {
    unsafe {
        if let Ok(core) = platform.controller().CoreWebView2() {
            if forward {
                let _ = core.GoForward();
            } else {
                let _ = core.GoBack();
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn read_platform_history_flags(_platform: &tauri::webview::PlatformWebview) -> (bool, bool) {
    (false, false)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn validates_tab_ids_and_rejects_unsafe_characters() {
        assert!(validate_tab_id("session-1:tab_2.main").is_ok());
        assert!(validate_tab_id("").is_err());
        assert!(validate_tab_id("tab/../../escape").is_err());
        assert!(validate_tab_id("tab with spaces").is_err());
        assert!(validate_tab_id(&"a".repeat(MAX_TAB_ID_LEN + 1)).is_err());
    }

    #[test]
    fn allows_only_http_https_and_blocks_dangerous_schemes_and_app_origins() {
        let login = url("http://127.0.0.1:4400/?token=secret");

        assert!(
            validate_sidebar_navigation_url("https://github.com/org/repo", Some(&login)).is_ok()
        );
        assert!(validate_sidebar_navigation_url("http://localhost:3000/app", Some(&login)).is_ok());
        assert!(validate_sidebar_navigation_url("http://127.0.0.1:54321/", Some(&login)).is_ok());

        for blocked in [
            "",
            "file:///etc/passwd",
            "tauri://localhost/loading.html",
            "http://tauri.localhost/onboarding.html",
            "http://ipc.localhost/command",
            "javascript:alert(1)",
            "data:text/html,<h1>x</h1>",
            "blob:https://example.com/1234",
            "about:blank",
            "http://user:pass@example.com/",
            "http://127.0.0.1:4400/",
            "http://127.0.0.1:4400/extensions",
            "http://localhost:4400/",
            "http://[::1]:4400/extensions",
        ] {
            assert!(
                validate_sidebar_navigation_url(blocked, Some(&login)).is_err(),
                "expected blocked URL: {blocked}"
            );
        }

        assert!(!use_persistent_macos_data_store(12));
        assert!(!use_persistent_macos_data_store(13));
        assert!(use_persistent_macos_data_store(14));
        assert!(use_persistent_macos_data_store(15));

        // Initial about:blank is allowed only before any HTTP(S) page loads.
        assert_eq!(
            classify_sidebar_navigation(&url("about:blank"), Some(&login), false),
            SidebarNavigation::AllowInitialBlank
        );
        assert_eq!(
            classify_sidebar_navigation(&url("about:blank"), Some(&login), true),
            SidebarNavigation::Block
        );
        assert_eq!(
            classify_sidebar_navigation(
                &url("http://127.0.0.1:4400/session/1"),
                Some(&login),
                true
            ),
            SidebarNavigation::Block
        );
        assert_eq!(
            classify_sidebar_navigation(&url("http://127.0.0.1:4401/"), Some(&login), true),
            SidebarNavigation::Allow
        );
    }

    #[test]
    fn converts_css_bounds_with_zoom_and_viewport_scale_and_clamps_to_window() {
        // 125% zoom on a 1200x800 logical window -> CSS viewport is 960x640.
        let rect = compute_logical_rect(
            SidebarBrowserBounds {
                x: 660.0,
                y: 40.0,
                width: 300.0,
                height: 600.0,
                visible: true,
                viewport_width: Some(960.0),
                viewport_height: Some(640.0),
            },
            1200.0,
            800.0,
            1.25,
        )
        .expect("valid zoomed rect");
        assert_eq!(
            rect,
            LogicalRect {
                x: 825.0,
                y: 50.0,
                width: 375.0,
                height: 750.0,
            }
        );

        // Fallback zoom scale when viewport dimensions are omitted.
        let fallback = compute_logical_rect(
            SidebarBrowserBounds {
                x: 400.0,
                y: 50.0,
                width: 200.0,
                height: 300.0,
                visible: true,
                viewport_width: None,
                viewport_height: None,
            },
            1200.0,
            800.0,
            1.5,
        )
        .expect("valid fallback rect");
        assert_eq!(
            fallback,
            LogicalRect {
                x: 600.0,
                y: 75.0,
                width: 300.0,
                height: 450.0,
            }
        );

        // Clamps overflow and rejects zero/NaN rects.
        let clamped = compute_logical_rect(
            SidebarBrowserBounds {
                x: 1100.0,
                y: 700.0,
                width: 500.0,
                height: 500.0,
                visible: true,
                viewport_width: Some(1200.0),
                viewport_height: Some(800.0),
            },
            1200.0,
            800.0,
            1.0,
        )
        .expect("clamped rect");
        assert_eq!(
            clamped,
            LogicalRect {
                x: 1100.0,
                y: 700.0,
                width: 100.0,
                height: 100.0,
            }
        );

        assert!(
            compute_logical_rect(
                SidebarBrowserBounds {
                    x: 10.0,
                    y: 10.0,
                    width: 0.0,
                    height: 100.0,
                    visible: true,
                    viewport_width: Some(1200.0),
                    viewport_height: Some(800.0),
                },
                1200.0,
                800.0,
                1.0,
            )
            .is_none()
        );
        assert!(
            compute_logical_rect(
                SidebarBrowserBounds {
                    x: f64::NAN,
                    y: 10.0,
                    width: 100.0,
                    height: 100.0,
                    visible: true,
                    viewport_width: Some(1200.0),
                    viewport_height: Some(800.0),
                },
                1200.0,
                800.0,
                1.0,
            )
            .is_none()
        );
    }

    #[test]
    fn evicts_least_recently_used_tab_when_limit_is_exceeded() {
        let mut registry = RegistryState::new(2);
        let base = Instant::now();

        assert!(
            registry
                .record_insert(
                    "tab-1".into(),
                    "sidebar-browser-1".into(),
                    Arc::new(AtomicBool::new(false)),
                    false,
                    base,
                )
                .is_empty()
        );
        assert!(
            registry
                .record_insert(
                    "tab-2".into(),
                    "sidebar-browser-2".into(),
                    Arc::new(AtomicBool::new(false)),
                    false,
                    base + Duration::from_secs(1),
                )
                .is_empty()
        );
        // Touch tab-1 so tab-2 becomes the LRU candidate.
        assert_eq!(
            registry.get_label("tab-1", base + Duration::from_secs(2)),
            Some("sidebar-browser-1".into())
        );

        let evicted = registry.record_insert(
            "tab-3".into(),
            "sidebar-browser-3".into(),
            Arc::new(AtomicBool::new(false)),
            true,
            base + Duration::from_secs(3),
        );
        assert_eq!(evicted, vec![("tab-2".into(), "sidebar-browser-2".into())]);
        assert_eq!(registry.tabs.len(), 2);
        assert!(registry.tabs.contains_key("tab-1"));
        assert!(registry.tabs.contains_key("tab-3"));
    }

    #[test]
    fn parses_nav_actions_and_formats_event_dispatch_script() {
        assert_eq!(SidebarNavAction::parse("back"), Ok(SidebarNavAction::Back));
        assert_eq!(
            SidebarNavAction::parse("forward"),
            Ok(SidebarNavAction::Forward)
        );
        assert_eq!(
            SidebarNavAction::parse("reload"),
            Ok(SidebarNavAction::Reload)
        );
        assert!(SidebarNavAction::parse("stop").is_err());

        let script = event_dispatch_script(&SidebarBrowserEvent::open_tab(
            "s1:tab-1".into(),
            "https://github.com/".into(),
        ))
        .expect("serialized event script");
        assert!(script.starts_with("window.__codexhostDispatchSidebarBrowserEvent?.("));
        assert!(script.contains("\"tabId\":\"s1:tab-1\""));
        assert!(script.contains("\"kind\":\"openTab\""));
        assert!(script.contains("\"url\":\"https://github.com/\""));
    }
}
