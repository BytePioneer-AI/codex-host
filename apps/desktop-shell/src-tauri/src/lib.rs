mod context_menu;
mod download;
#[cfg_attr(target_os = "macos", allow(dead_code))]
mod drop_paths;
mod extension_window;
mod hibernate;
mod instance;
mod launcher;
#[cfg(target_os = "linux")]
mod linux_file_drop;
#[cfg(target_os = "macos")]
mod menu;
mod navigation;
mod notifications;
#[cfg(target_os = "macos")]
mod open_url;
mod preview_window;
mod readiness;
mod session_window;
mod sidebar_webview;
mod startup_log;
mod system_fonts;
mod tray;
mod visibility;
mod web_content_recovery;
mod window_state;
#[cfg(any(target_os = "windows", test))]
mod windows_badge;
#[cfg(target_os = "windows")]
mod windows_file_drop;
mod zoom;

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{
    AppHandle, Manager, RunEvent, State, Theme, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use url::Url;

use instance::{Activation, Claim, PrimaryInstance};
use launcher::{Launcher, Options, Surface};
use navigation::{
    LOADING, Navigation, NewWindowAction, ONBOARDING, classify, classify_new_window, embedded,
    is_app_origin, is_live_web_document, is_same_web_origin, normalize_registered_origin,
    open_browser,
};
use notifications::{
    NotificationController, NotificationMode, NotificationPermission, NotificationRecord,
    NotificationSendPayload, NotificationStatePayload,
};
use readiness::{ShellReady, WebEvent, WebReady};
use visibility::{WindowVisibility, WindowVisibilityState, compute_window_hidden_with_occlusion};
#[cfg(any(target_os = "macos", target_os = "ios"))]
use web_content_recovery::RecoveryAction;
use web_content_recovery::WebContentRecovery;
use zoom::{ZoomController, ZoomState, percent_to_scale};

pub(crate) const MAIN: &str = "main";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    Starting,
    Reconnecting,
    Error,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PageState {
    codex_desktop_installed: bool,
    locale: String,
    version: &'static str,
    platform: &'static str,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    web_running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    web_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    web_login_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WebAccessInfo {
    web_url: String,
    web_login_url: String,
}

pub(crate) enum Page {
    Onboarding,
    Dormant,
    Hibernated,
    Loading(Status, Option<String>),
    Web,
}

impl Page {
    fn keep_shell_alive(&self, code: Option<i32>, stopping: bool) -> bool {
        code.is_none() && !stopping && matches!(self, Self::Hibernated)
    }

    fn accepts_web_events(&self) -> bool {
        matches!(self, Self::Loading(_, _) | Self::Web)
    }

    /// Whether launching CodexHost again should show the launch chooser here.
    /// A hibernated Web session still owns the next launch.
    fn relaunch_shows_chooser(&self) -> bool {
        matches!(self, Self::Dormant)
    }
}

#[derive(Clone, Debug, Default)]
struct HomeComputerMeta {
    node_id: Option<String>,
    name: Option<String>,
    platform: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostSwitchStatePayload {
    is_remote: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    home_node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    home_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    home_platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    home_origin: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PendingHostSwitch {
    pub(crate) origin: Url,
    pub(crate) is_home: bool,
}

struct View {
    page: Page,
    idle: hibernate::IdleTimer,
    wake_after_destroy: Option<Activation>,
    memory_draft: bool,
    pending_notification: Option<notifications::NotificationClickPayload>,
    home_login: Option<Url>,
    installed_home_origin: Option<String>,
    home_nav_seq: u64,
    active_origin: Option<Url>,
    pending_switch: Option<PendingHostSwitch>,
    session_origins: HashMap<String, Url>,
    recording_shortcut_windows: HashSet<String>,
    home_meta: Option<HomeComputerMeta>,
    pending_route: Option<String>,
    host_route_revision: u64,
    host_route_fallback: Option<Url>,
    web_content_recovery: WebContentRecovery,
}

impl View {
    fn pending_origin(&self) -> Option<&Url> {
        self.pending_switch.as_ref().map(|pending| &pending.origin)
    }

    fn has_pending_remote_switch(&self) -> bool {
        self.pending_switch
            .as_ref()
            .is_some_and(|pending| !pending.is_home)
    }

    /// Reconcile `active_origin` when a top-level document commits (`PageLoadEvent::Started`).
    /// Keeps `active_origin` untouched while a host switch is merely in flight so failed
    /// navigations never revoke IPC privileges from the currently loaded page.
    fn commit_page_load_origin(&mut self, loaded_url: &Url) {
        if !matches!(self.page, Page::Web) {
            self.pending_switch = None;
            return;
        }
        if let Some(pending) = self.pending_switch.take()
            && is_live_web_document(loaded_url, &pending.origin)
        {
            if pending.is_home
                || self
                    .home_login
                    .as_ref()
                    .is_some_and(|home| is_same_web_origin(loaded_url, home))
            {
                self.active_origin = None;
            } else {
                self.active_origin = Some(pending.origin);
            }
            return;
        }
        if self
            .home_login
            .as_ref()
            .is_some_and(|home| is_live_web_document(loaded_url, home))
        {
            self.active_origin = None;
        }
    }

    /// Clear an in-flight host switch when provisional navigation fails before commit.
    /// Returns `true` only when a matching pending switch was rolled back.
    #[cfg(any(target_os = "macos", test))]
    fn rollback_pending_switch(&mut self, failing_url: Option<&Url>) -> bool {
        let Some(pending) = self.pending_switch.as_ref() else {
            return false;
        };
        if let Some(url) = failing_url
            && !is_same_web_origin(url, &pending.origin)
        {
            return false;
        }
        self.pending_switch = None;
        true
    }

    pub(crate) fn origin_for_window(&self, label: &str) -> Option<&Url> {
        if label == MAIN {
            self.active_origin.as_ref()
        } else {
            self.session_origins
                .get(label)
                .or(self.active_origin.as_ref())
        }
    }

    pub(crate) fn page_for_window(&self, label: &str) -> &Page {
        if label == MAIN {
            &self.page
        } else if self.session_origins.contains_key(label) {
            &Page::Web
        } else {
            &self.page
        }
    }

    fn authorize_main_web(&self, label: &str, url: &Url) -> Result<(), String> {
        if label != MAIN {
            return Err("Desktop shell commands are only available on the main window".into());
        }
        authorize_web_command(&self.page, self.home_login.as_ref(), url)
    }

    fn take_notification_click(
        &mut self,
        label: &str,
        url: &Url,
    ) -> Result<Option<notifications::NotificationClickPayload>, String> {
        self.authorize_main_web(label, url)?;
        Ok(self.pending_notification.take())
    }
}

#[cfg(target_os = "macos")]
pub(crate) struct TrafficLightGuard(*mut std::ffi::c_void);

#[cfg(target_os = "macos")]
unsafe impl Send for TrafficLightGuard {}

#[cfg(target_os = "macos")]
impl Drop for TrafficLightGuard {
    fn drop(&mut self) {
        unsafe extern "C" {
            fn codexhost_macos_remove_traffic_lights(guard_ptr: *mut std::ffi::c_void);
        }
        if !self.0.is_null() {
            unsafe { codexhost_macos_remove_traffic_lights(self.0) };
            self.0 = std::ptr::null_mut();
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn install_macos_traffic_lights(
    window: &tauri::WebviewWindow,
) -> Option<TrafficLightGuard> {
    unsafe extern "C" {
        fn codexhost_macos_install_traffic_lights(
            ns_window_ptr: *mut std::ffi::c_void,
            x: f64,
            center_y: f64,
        ) -> *mut std::ffi::c_void;
    }
    let guard =
        unsafe { codexhost_macos_install_traffic_lights(window.ns_window().ok()?, 16.0, 24.0) };
    (!guard.is_null()).then_some(TrafficLightGuard(guard))
}
#[cfg(target_os = "macos")]
struct NavigationFailureGuard {
    observer: *mut std::ffi::c_void,
}

#[cfg(target_os = "macos")]
unsafe impl Send for NavigationFailureGuard {}

#[cfg(target_os = "macos")]
impl Drop for NavigationFailureGuard {
    fn drop(&mut self) {
        unsafe extern "C" {
            fn codexhost_macos_remove_navigation_failure_observer(
                observer_ptr: *mut std::ffi::c_void,
            );
        }
        if !self.observer.is_null() {
            // Teardown (detaching callback, restoring delegate, and freeing `ctx`)
            // runs strictly on the macOS main thread inside ObjC to avoid UAF/data races.
            unsafe {
                codexhost_macos_remove_navigation_failure_observer(self.observer);
            }
            self.observer = std::ptr::null_mut();
        }
    }
}

#[cfg(target_os = "macos")]
extern "C" fn drop_macos_navigation_failure_ctx(ctx: *mut std::ffi::c_void) {
    if ctx.is_null() {
        return;
    }
    // SAFETY: `ctx` was allocated with `Box::into_raw(Box::new(app))` and is freed
    // exactly once on the macOS main thread after the callback is detached.
    unsafe {
        drop(Box::from_raw(ctx.cast::<AppHandle>()));
    }
}

#[cfg(target_os = "macos")]
extern "C" fn on_macos_navigation_failure(
    ctx: *mut std::ffi::c_void,
    failing_url: *const std::ffi::c_char,
    reason: *const std::ffi::c_char,
) {
    if ctx.is_null() {
        return;
    }
    // SAFETY: Both callback invocation and `drop_macos_navigation_failure_ctx` execute
    // serially on the macOS main thread.
    let app = unsafe { &*ctx.cast::<AppHandle>() };
    let failing = if failing_url.is_null() {
        None
    } else {
        unsafe { std::ffi::CStr::from_ptr(failing_url) }
            .to_str()
            .ok()
    };
    let reason_text = if reason.is_null() {
        "Navigation failed"
    } else {
        unsafe { std::ffi::CStr::from_ptr(reason) }
            .to_str()
            .unwrap_or("Navigation failed")
    };
    handle_host_switch_navigation_failure(app, failing, reason_text);
}

#[cfg(target_os = "macos")]
fn observe_macos_navigation_failure(
    wkview_ptr: *mut std::ffi::c_void,
    app: AppHandle,
) -> Option<NavigationFailureGuard> {
    type FailureCallback = extern "C" fn(
        ctx: *mut std::ffi::c_void,
        failing_url: *const std::ffi::c_char,
        reason: *const std::ffi::c_char,
    );
    type DropCtxCallback = extern "C" fn(ctx: *mut std::ffi::c_void);
    unsafe extern "C" {
        fn codexhost_macos_observe_navigation_failure(
            wkview_ptr: *mut std::ffi::c_void,
            ctx: *mut std::ffi::c_void,
            callback: FailureCallback,
            drop_ctx: DropCtxCallback,
        ) -> *mut std::ffi::c_void;
    }
    let ctx = Box::into_raw(Box::new(app)).cast::<std::ffi::c_void>();
    let observer = unsafe {
        codexhost_macos_observe_navigation_failure(
            wkview_ptr,
            ctx,
            on_macos_navigation_failure,
            drop_macos_navigation_failure_ctx,
        )
    };
    if observer.is_null() {
        unsafe {
            drop(Box::from_raw(ctx.cast::<AppHandle>()));
        }
        return None;
    }
    Some(NavigationFailureGuard { observer })
}

#[cfg(any(target_os = "macos", test))]
fn sanitize_host_switch_failure_reason(reason: &str) -> String {
    let mut cleaned = String::new();
    for word in reason.split_whitespace() {
        if !cleaned.is_empty() {
            cleaned.push(' ');
        }
        if let Some(scheme_pos) = word.find("://") {
            let prefix = &word[..scheme_pos];
            let rest = &word[scheme_pos + 3..];
            if prefix.ends_with("http") || prefix.ends_with("https") {
                let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
                cleaned.push_str(prefix);
                cleaned.push_str("://");
                cleaned.push_str(&rest[..host_end]);
                continue;
            }
        }
        cleaned.push_str(word.split(['?', '#']).next().unwrap_or(""));
    }
    let trimmed: String = cleaned
        .chars()
        .filter(|ch| !ch.is_control())
        .take(256)
        .collect();
    let trimmed = trimmed.trim();
    if trimmed.is_empty() {
        "Navigation failed".to_owned()
    } else {
        trimmed.to_owned()
    }
}

#[cfg(any(target_os = "macos", test))]
fn host_switch_failed_script(reason: &str) -> Option<String> {
    let sanitized = sanitize_host_switch_failure_reason(reason);
    let reason_json = serde_json::to_string(&sanitized).ok()?;
    Some(format!(
        "window.dispatchEvent(new CustomEvent(\"codexhost:host-switch-failed\", {{ detail: {{ reason: {reason_json} }} }}));"
    ))
}

#[cfg(target_os = "macos")]
fn handle_host_switch_navigation_failure(
    app: &AppHandle,
    failing_url: Option<&str>,
    reason: &str,
) -> bool {
    let Some(shell) = app.try_state::<Shell>() else {
        return false;
    };
    if shell.launcher.is_stopping() {
        return false;
    }
    let parsed_url = failing_url.and_then(|raw| Url::parse(raw).ok());
    let rolled_back = {
        let mut view = shell.view.lock().unwrap();
        view.rollback_pending_switch(parsed_url.as_ref())
    };
    if !rolled_back {
        return false;
    }
    if let Some(script) = host_switch_failed_script(reason)
        && let Some(webview) = app.get_webview(MAIN)
    {
        let _ = webview.eval(&script);
    }
    true
}

struct Shell {
    launcher: Arc<Launcher>,
    view: Mutex<View>,
    ensure_web: Sender<()>,
    locale: String,
    boot_id: String,
    home_origin_nonce: String,
    #[cfg(target_os = "macos")]
    drop_path: Option<std::ffi::CString>,
    #[cfg(target_os = "macos")]
    occlusion_observer: Mutex<Option<visibility::macos_occlusion::OcclusionObserverGuard>>,
    #[cfg(target_os = "macos")]
    traffic_lights_guard: Mutex<Option<TrafficLightGuard>>,
    #[cfg(target_os = "macos")]
    session_traffic_lights_guards: Mutex<HashMap<String, TrafficLightGuard>>,
    #[cfg(target_os = "macos")]
    navigation_failure_guard: Mutex<Option<NavigationFailureGuard>>,
    theme: Mutex<Option<Theme>>,
    visibility: Mutex<WindowVisibility>,
    window_state: Arc<window_state::Store>,
    zoom: Arc<Mutex<ZoomController>>,
    zoom_op: tauri::async_runtime::Mutex<()>,
    zoom_persist: Arc<Mutex<Option<u16>>>,
    session_window_op: tauri::async_runtime::Mutex<()>,
    notifications: Arc<Mutex<NotificationController>>,
    notifications_persist: Arc<Mutex<Option<NotificationRecord>>>,
    downloads: Arc<download::DownloadManager>,
    sidebar_browser: Arc<sidebar_webview::SidebarBrowserManager>,
}

fn allow_navigation(
    page: &Page,
    home_login: Option<&Url>,
    active_origin: Option<&Url>,
    pending_origin: Option<&Url>,
    url: &Url,
) -> Navigation {
    if matches!(page, Page::Dormant) && url.as_str() == "about:blank" {
        return Navigation::Embedded;
    }
    match classify(url, home_login, active_origin) {
        // Permit an in-flight host switch target through `on_navigation` without
        // granting it `active_origin` IPC/download privileges until it commits.
        Navigation::Browser
            if matches!(page, Page::Web)
                && pending_origin.is_some_and(|pending| is_live_web_document(url, pending)) =>
        {
            Navigation::Web
        }
        // A queued redirect from the previous service must not open a browser
        // while the window is switching back to the embedded loading page.
        Navigation::Web | Navigation::WebPreviewResource if !matches!(page, Page::Web) => {
            Navigation::Block
        }
        // Only allow the bundled page that matches the active shell state so
        // WebView history back navigation cannot strand a Web window on
        // onboarding.html or loading.html.
        Navigation::Embedded => match (page, url.path()) {
            (Page::Onboarding, ONBOARDING) | (Page::Loading(_, _), LOADING) => Navigation::Embedded,
            _ => Navigation::Block,
        },
        decision => decision,
    }
}

fn navigation_for(app: &AppHandle, url: &Url) -> Navigation {
    navigation_for_window(app, MAIN, url)
}

pub(crate) fn navigation_for_window(app: &AppHandle, label: &str, url: &Url) -> Navigation {
    let shell = app.state::<Shell>();
    let view = shell.view.lock().unwrap();
    let pending_origin = (label == MAIN).then(|| view.pending_origin()).flatten();
    allow_navigation(
        view.page_for_window(label),
        view.home_login.as_ref(),
        view.origin_for_window(label),
        pending_origin,
        url,
    )
}

/// If the main window's top-level frame ever lands on a bare preview resource
/// or a stale bundled page while the shell is in `Page::Web`, restore the live
/// Web shell so the user is never trapped on an unclosable image or dead
/// onboarding screen.
fn main_page_recovery_url(
    page: &Page,
    home_login: Option<&Url>,
    active_origin: Option<&Url>,
    loaded_url: &Url,
) -> Option<Url> {
    if !matches!(page, Page::Web) {
        return None;
    }
    let home = home_login?;
    if matches!(
        classify(loaded_url, Some(home), active_origin),
        Navigation::WebPreviewResource | Navigation::Embedded
    ) {
        Some(active_origin.cloned().unwrap_or_else(|| home.clone()))
    } else {
        None
    }
}

fn new_window_action_for(app: &AppHandle, url: &Url) -> (NewWindowAction, Option<Url>) {
    new_window_action_for_window(app, MAIN, url)
}

pub(crate) fn new_window_action_for_window(
    app: &AppHandle,
    label: &str,
    url: &Url,
) -> (NewWindowAction, Option<Url>) {
    let shell = app.state::<Shell>();
    let view = shell.view.lock().unwrap();
    let window_origin = view.origin_for_window(label);
    let window_page = view.page_for_window(label);
    let action = match classify_new_window(url, view.home_login.as_ref(), window_origin) {
        NewWindowAction::MainWeb | NewWindowAction::PreviewWindow
            if !matches!(window_page, Page::Web) =>
        {
            NewWindowAction::Deny
        }
        decision => decision,
    };
    let preview_login = if window_origin.is_some_and(|active| is_same_web_origin(url, active)) {
        window_origin.cloned()
    } else {
        view.home_login.clone()
    };
    (action, preview_login)
}

fn permission_response(page: &Page, kind: PermissionKind) -> PermissionResponse {
    if matches!(page, Page::Web) && kind == PermissionKind::Microphone {
        PermissionResponse::Allow
    } else {
        PermissionResponse::Default
    }
}

fn navigate(app: &AppHandle, url: Url) {
    app.state::<Shell>()
        .view
        .lock()
        .unwrap()
        .host_route_fallback = None;
    if let Some(webview) = app.get_webview(MAIN)
        && webview.navigate(url).is_err()
    {
        eprintln!("CodexHost: could not navigate the desktop window");
    }
}

fn navigate_loading(app: &AppHandle, status: Status) {
    let mut url = embedded(LOADING);
    let status_param = match status {
        Status::Starting => "starting",
        Status::Reconnecting => "reconnecting",
        Status::Error => "error",
    };
    let zoom = app.state::<Shell>().zoom.lock().unwrap().percent();
    url.set_query(Some(&format!("status={status_param}&zoom={zoom}")));
    // Reload the bundled page on state changes, so getState works without polling.
    navigate(app, url);
}

fn navigate_onboarding(app: &AppHandle) {
    let zoom = app.state::<Shell>().zoom.lock().unwrap().percent();
    let mut url = embedded(ONBOARDING);
    url.set_query(Some(&format!("zoom={zoom}")));
    navigate(app, url);
}

fn navigate_dormant(app: &AppHandle) {
    if let Ok(blank) = Url::parse("about:blank") {
        navigate(app, blank);
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn handle_web_content_process_terminate(webview: &tauri::Webview) {
    if webview.label() != MAIN {
        return;
    }
    let app = webview.app_handle();
    let Some(shell) = app.try_state::<Shell>() else {
        return;
    };
    if shell.launcher.is_stopping() || matches!(shell.view.lock().unwrap().page, Page::Hibernated) {
        return;
    }
    let current_url = webview.url().ok();
    let (action, fallback_login) = {
        let mut view_guard = shell.view.lock().unwrap();
        let view = &mut *view_guard;
        let fallback_login = view.home_login.clone();
        let action = view.web_content_recovery.decide(
            &view.page,
            fallback_login.as_ref(),
            view.active_origin.as_ref(),
            current_url.as_ref(),
            Instant::now(),
        );
        if let RecoveryAction::TripCircuitBreaker(ref message) = action {
            view.page = Page::Loading(Status::Error, Some(message.clone()));
        }
        (action, fallback_login)
    };
    match action {
        RecoveryAction::Ignore => (),
        RecoveryAction::ReloadCurrentWeb => {
            eprintln!("CodexHost: WKWebView WebContent process terminated; reloading active page");
            if let Err(error) = webview.reload() {
                eprintln!("CodexHost: could not reload WKWebView after termination: {error}");
                if let Some(login) = fallback_login {
                    navigate(app, login);
                } else {
                    begin_web(app, true);
                }
            }
        }
        RecoveryAction::NavigateWebLogin(login) => {
            eprintln!(
                "CodexHost: WKWebView WebContent process terminated; restoring Web login URL"
            );
            navigate(app, login);
        }
        RecoveryAction::RestartWeb => {
            eprintln!("CodexHost: WKWebView WebContent process terminated; restarting Web startup");
            begin_web(app, true);
        }
        RecoveryAction::ReloadLoading(status) => {
            eprintln!("CodexHost: WKWebView WebContent process terminated; reloading loading page");
            navigate_loading(app, status);
        }
        RecoveryAction::ReloadOnboarding => {
            eprintln!(
                "CodexHost: WKWebView WebContent process terminated; reloading onboarding page"
            );
            navigate_onboarding(app);
        }
        RecoveryAction::TripCircuitBreaker(_) => {
            eprintln!(
                "CodexHost: WKWebView WebContent process terminated repeatedly; stopping auto-reload"
            );
            navigate_loading(app, Status::Error);
        }
    }
}

fn begin_web(app: &AppHandle, replace_page: bool) {
    let shell = app.state::<Shell>();
    if shell.launcher.is_stopping() {
        return;
    }
    {
        let mut view = shell.view.lock().unwrap();
        view.page = Page::Loading(Status::Starting, None);
        view.active_origin = None;
        view.pending_switch = None;
    }
    if replace_page {
        shell.sidebar_browser.close_all(app);
        navigate_loading(app, Status::Starting);
    }
    if shell.ensure_web.send(()).is_err() {
        web_event(
            app,
            WebEvent::Error("The desktop Web service watcher stopped.".into()),
        );
    }
}

/// Always return the main window to the local computer's Web UI (menu/tray/IPC fallback).
pub(crate) fn return_to_home(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.launcher.is_stopping() {
        return;
    }
    let has_window = app.get_window(MAIN).is_some();
    let (delegate_to_show_main, home) = {
        let mut view = shell.view.lock().unwrap();
        view.active_origin = None;
        view.pending_switch = None;
        view.pending_route = None;
        view.web_content_recovery.clear_tripped();
        if !has_window || matches!(view.page, Page::Hibernated) {
            (true, None)
        } else if let Some(login) = view.home_login.clone() {
            view.page = Page::Web;
            (false, Some(login))
        } else {
            (false, None)
        }
    };
    shell.sidebar_browser.close_all(app);
    if delegate_to_show_main {
        show_main(app, None);
        return;
    }
    if let Some(login) = home {
        navigate(app, login);
    } else {
        begin_web(app, true);
    }
    set_visible(app, true);
}

pub(crate) fn desktop_shell_user_agent() -> String {
    let base = if cfg!(target_os = "macos") {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"
    } else if cfg!(target_os = "windows") {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)"
    } else {
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)"
    };
    // ProseMirror detects Chromium from the UA to handle IME composition in WebView2.
    #[cfg(target_os = "windows")]
    let base = {
        let mut ua = base.to_owned();
        match tauri::webview_version() {
            Ok(version) => {
                let major = version.split('.').next().unwrap_or_default();
                ua.push_str(&format!(" Chrome/{major}.0.0.0 Safari/537.36"));
            }
            Err(error) => eprintln!("CodexHost: could not read WebView2 version: {error}"),
        }
        ua
    };
    format!("{base} CodexHostShell/{}", env!("CARGO_PKG_VERSION"))
}

fn random_home_origin_nonce() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        bytes = nanos.to_le_bytes();
    }
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn should_navigate_home_after_sync(
    stopping: bool,
    page: &Page,
    home_login: Option<&Url>,
    remote_active_or_pending: bool,
    target: &Url,
    expected_nav_seq: u64,
    current_nav_seq: u64,
) -> bool {
    !stopping
        && expected_nav_seq == current_nav_seq
        && matches!(page, Page::Web)
        && !remote_active_or_pending
        && home_login.is_some_and(|home| is_same_web_origin(target, home))
}

fn navigate_home_if_still_active(app: &AppHandle, url: Url, expected_nav_seq: u64) {
    let shell = app.state::<Shell>();
    let allowed = {
        let view = shell.view.lock().unwrap();
        should_navigate_home_after_sync(
            shell.launcher.is_stopping(),
            &view.page,
            view.home_login.as_ref(),
            view.active_origin.is_some() || view.has_pending_remote_switch(),
            &url,
            expected_nav_seq,
            view.home_nav_seq,
        )
    };
    if allowed {
        navigate(app, url);
    }
}

fn sync_webview_home_origin(app: &AppHandle, login_url: &Url, navigate_after: Option<Url>) {
    let Some(home_origin) = navigation::origin_string(login_url) else {
        if let Some(url) = navigate_after {
            navigate(app, url);
        }
        return;
    };
    let shell = app.state::<Shell>();
    let nav_seq = navigate_after.as_ref().map(|_| {
        let mut view = shell.view.lock().unwrap();
        view.home_nav_seq = view.home_nav_seq.wrapping_add(1);
        view.home_nav_seq
    });
    let Some(webview) = app.get_webview(MAIN) else {
        return;
    };
    let needs_script = {
        let mut view = shell.view.lock().unwrap();
        if view.installed_home_origin.as_deref() == Some(home_origin.as_str()) {
            false
        } else {
            view.installed_home_origin = Some(home_origin.clone());
            true
        }
    };
    if !needs_script {
        if let Some(url) = navigate_after {
            navigate(app, url);
        }
        return;
    }
    let sync_script = navigation::home_origin_sync_script(&shell.home_origin_nonce, &home_origin);
    let pending_nav = Arc::new(Mutex::new(navigate_after.zip(nav_seq)));
    let flush_pending = |app: &AppHandle, pending: &Arc<Mutex<Option<(Url, u64)>>>| {
        if let Some((url, seq)) = pending.lock().unwrap().take() {
            navigate_home_if_still_active(app, url, seq);
        }
    };
    #[cfg(target_os = "macos")]
    {
        if let (Ok(origin_c), Ok(script_c)) = (
            std::ffi::CString::new(home_origin),
            std::ffi::CString::new(sync_script),
        ) {
            let app_done = app.clone();
            let pending_done = Arc::clone(&pending_nav);
            let scheduled = webview.with_webview(move |platform| {
                unsafe extern "C" {
                    fn codexhost_sync_home_origin(
                        webview: *mut std::ffi::c_void,
                        home_origin: *const std::ffi::c_char,
                        sync_script: *const std::ffi::c_char,
                    );
                }
                unsafe {
                    codexhost_sync_home_origin(
                        platform.inner(),
                        origin_c.as_ptr(),
                        script_c.as_ptr(),
                    );
                }
                if let Some((url, seq)) = pending_done.lock().unwrap().take() {
                    navigate_home_if_still_active(&app_done, url, seq);
                }
            });
            if scheduled.is_err() {
                flush_pending(app, &pending_nav);
            }
        } else {
            flush_pending(app, &pending_nav);
        }
    }
    #[cfg(target_os = "linux")]
    {
        let app_done = app.clone();
        let pending_done = Arc::clone(&pending_nav);
        let scheduled = webview.with_webview(move |platform| {
            linux_file_drop::add_document_start_script(&platform.inner(), &sync_script);
            if let Some((url, seq)) = pending_done.lock().unwrap().take() {
                navigate_home_if_still_active(&app_done, url, seq);
            }
        });
        if scheduled.is_err() {
            flush_pending(app, &pending_nav);
        }
    }
    #[cfg(target_os = "windows")]
    {
        let app_done = app.clone();
        let pending_done = Arc::clone(&pending_nav);
        let scheduled = webview.with_webview(move |platform| {
            let app_cb = app_done.clone();
            let pending_cb = Arc::clone(&pending_done);
            let added = windows_file_drop::add_document_start_script(
                &platform.controller(),
                &sync_script,
                move || {
                    if let Some((url, seq)) = pending_cb.lock().unwrap().take() {
                        navigate_home_if_still_active(&app_cb, url, seq);
                    }
                },
            );
            if added.is_err()
                && let Some((url, seq)) = pending_done.lock().unwrap().take()
            {
                navigate_home_if_still_active(&app_done, url, seq);
            }
        });
        if scheduled.is_err() {
            flush_pending(app, &pending_nav);
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = (webview, sync_script);
        flush_pending(app, &pending_nav);
    }
}

fn web_event(app: &AppHandle, event: WebEvent) {
    let shell = app.state::<Shell>();
    if shell.launcher.is_stopping() {
        return;
    }
    let mut view = shell.view.lock().unwrap();
    if !view.page.accepts_web_events() {
        return;
    }
    let status = match event {
        WebEvent::Connected(ready) => {
            let viewing_or_switching_remote = matches!(view.page, Page::Web)
                && (view.active_origin.is_some() || view.has_pending_remote_switch());
            view.home_login = Some(ready.login_url.clone());
            view.web_content_recovery.clear_tripped();
            if viewing_or_switching_remote && view.pending_route.is_none() {
                drop(view);
                sync_webview_home_origin(app, &ready.login_url, None);
                return;
            }
            view.page = Page::Web;
            view.active_origin = None;
            view.pending_switch = None;
            let mut url = ready.login_url.clone();
            if let Some(route) = view.pending_route.take() {
                navigation::apply_host_route(&mut url, &route);
            }
            drop(view);
            sync_webview_home_origin(app, &ready.login_url, Some(url));
            return;
        }
        WebEvent::Reconnecting => {
            if matches!(view.page, Page::Web)
                && (view.active_origin.is_some() || view.has_pending_remote_switch())
            {
                return;
            }
            view.pending_switch = None;
            view.page = Page::Loading(Status::Reconnecting, None);
            Status::Reconnecting
        }
        WebEvent::Error(message) => {
            if matches!(view.page, Page::Web)
                && (view.active_origin.is_some() || view.has_pending_remote_switch())
            {
                return;
            }
            view.pending_switch = None;
            view.page = Page::Loading(Status::Error, Some(message));
            Status::Error
        }
    };
    drop(view);
    navigate_loading(app, status);
}

#[cfg(target_os = "macos")]
fn apply_macos_dock_icon() {
    use std::cell::OnceCell;

    use objc2::{AnyThread, MainThreadMarker, rc::Retained};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSData;

    const DOCK_ICON_PNG: &[u8] = include_bytes!("../icons/dock.png");

    thread_local! {
        static DOCK_ICON_IMAGE: OnceCell<Option<Retained<NSImage>>> = const { OnceCell::new() };
    }

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    DOCK_ICON_IMAGE.with(|cell| {
        let image = cell.get_or_init(|| {
            let data = NSData::with_bytes(DOCK_ICON_PNG);
            NSImage::initWithData(NSImage::alloc(), &data)
        });
        if let Some(image) = image.as_deref() {
            let app = NSApplication::sharedApplication(mtm);
            unsafe {
                app.setApplicationIconImage(Some(image));
            }
        }
    });
}

const WINDOW_HIDE_RECONCILE_DELAYS: [Duration; 2] =
    [Duration::from_millis(150), Duration::from_millis(450)];

fn apply_window_hidden_state(app: &AppHandle, state: WindowVisibilityState) {
    if let Some(webview) = app.get_webview(MAIN) {
        let _ = webview.eval(visibility::sync_script(state));
    }
}

fn sync_window_hidden(app: &AppHandle, hidden: bool) {
    let next = {
        let shell = app.state::<Shell>();
        let mut visibility = shell.visibility.lock().unwrap();
        visibility.update(hidden)
    };
    if let Some(state) = next {
        apply_window_hidden_state(app, state);
    }
}

fn sync_window_hidden_explicit(app: &AppHandle, hidden: bool) {
    let next = {
        let shell = app.state::<Shell>();
        let mut visibility = shell.visibility.lock().unwrap();
        visibility.set_explicit(hidden)
    };
    if let Some(state) = next {
        apply_window_hidden_state(app, state);
    }
}

fn window_is_occluded(window: &tauri::Window) -> bool {
    #[cfg(target_os = "macos")]
    {
        visibility::macos_occlusion::is_window_occluded(window)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        false
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn handle_macos_occlusion_change(app: &AppHandle) {
    let Some(shell) = app.try_state::<Shell>() else {
        return;
    };
    if shell.launcher.is_stopping() {
        return;
    }
    if let Some(window) = app.get_window(MAIN) {
        refresh_window_hidden(&window);
    }
}

fn reconcile_window_hidden(app: &AppHandle, generation: u64) {
    let Some(window) = app.get_window(MAIN) else {
        return;
    };
    let visible = window.is_visible().unwrap_or(true);
    let minimized = window.is_minimized().unwrap_or(false);
    let occluded = window_is_occluded(&window);
    let hidden = compute_window_hidden_with_occlusion(visible, minimized, occluded);
    let next = {
        let shell = app.state::<Shell>();
        let mut visibility = shell.visibility.lock().unwrap();
        visibility.apply_reconciled(generation, hidden)
    };
    if let Some(state) = next {
        apply_window_hidden_state(app, state);
    }
}

fn schedule_window_hidden_refresh(app: &AppHandle) {
    let (generation, already_hidden) = {
        let shell = app.state::<Shell>();
        let mut visibility = shell.visibility.lock().unwrap();
        (visibility.begin_reconcile(), visibility.state().hidden)
    };
    let next_tick_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        reconcile_window_hidden(&next_tick_app, generation);
    });
    if already_hidden {
        return;
    }
    let delayed_app = app.clone();
    drop(tauri::async_runtime::spawn_blocking(move || {
        for delay in WINDOW_HIDE_RECONCILE_DELAYS {
            std::thread::sleep(delay);
            let keep_going = delayed_app.try_state::<Shell>().is_some_and(|shell| {
                if shell.launcher.is_stopping() {
                    return false;
                }
                let visibility = shell.visibility.lock().unwrap();
                !visibility.state().hidden && visibility.is_reconcile_current(generation)
            });
            if !keep_going {
                return;
            }
            let tick_app = delayed_app.clone();
            if delayed_app
                .run_on_main_thread(move || reconcile_window_hidden(&tick_app, generation))
                .is_err()
            {
                return;
            }
        }
    }));
}

fn refresh_window_hidden(window: &tauri::Window) {
    let visible = window.is_visible().unwrap_or(true);
    let minimized = window.is_minimized().unwrap_or(false);
    let occluded = window_is_occluded(window);
    sync_window_hidden(
        window.app_handle(),
        compute_window_hidden_with_occlusion(visible, minimized, occluded),
    );
}

/// Dock policy while the main window stays hidden. `Badge` sends no banners and
/// `Both` promises the count as well, so the application icon must stay in the
/// Dock for the unread count to be seen.
#[cfg(target_os = "macos")]
fn dock_policy_while_hidden(badge_enabled: bool) -> tauri::ActivationPolicy {
    if badge_enabled {
        tauri::ActivationPolicy::Regular
    } else {
        tauri::ActivationPolicy::Accessory
    }
}

/// Applies the Dock policy of a hidden main window for the current notification
/// mode.
#[cfg(target_os = "macos")]
fn apply_dock_policy_while_hidden(app: &AppHandle) {
    let badge_enabled = app
        .try_state::<Shell>()
        .is_some_and(|shell| shell.notifications.lock().unwrap().badge_enabled());
    let _ = app.set_activation_policy(dock_policy_while_hidden(badge_enabled));
}

/// Whether the Dock policy must follow the notification mode: only while the
/// main window is hidden and no preview window is keeping the Dock icon.
#[cfg(target_os = "macos")]
fn dock_policy_follows_notification_mode(main_hidden: bool, preview_open: bool) -> bool {
    main_hidden && !preview_open
}

/// Re-applies the Dock policy after the notification mode changes while the
/// main window is hidden. A shown window always keeps the Dock icon.
///
/// Reads window visibility, preview windows, and badge state inside
/// `run_on_main_thread` so a concurrent `show_main` on the main thread cannot
/// be overwritten by a stale `Accessory` policy queued from an async command.
#[cfg(target_os = "macos")]
fn sync_dock_policy_with_notification_mode(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let main_hidden = handle
            .get_window(MAIN)
            .is_some_and(|main| !main.is_visible().unwrap_or(true));
        let preview_open = preview_window::has_open_preview_windows(&handle)
            || session_window::has_open_session_windows(&handle);
        if dock_policy_follows_notification_mode(main_hidden, preview_open) {
            apply_dock_policy_while_hidden(&handle);
        }
    });
}

pub(crate) fn set_visible(app: &AppHandle, visible: bool) {
    let Some(window) = app.get_window(MAIN) else {
        return;
    };
    hibernate::visibility_changed(app, visible);
    if visible {
        let was_visible = notifications::is_window_visible_for_badge(&window);
        #[cfg(target_os = "macos")]
        {
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
            apply_macos_dock_icon();
        }
        let shown = window.show().is_ok();
        let _ = window.unminimize();
        let _ = window.set_focus();
        notifications::sync_badge_after_window_show(app, was_visible, shown);
        app.state::<Shell>().window_state.set_shown(shown);
        sync_window_hidden_explicit(app, false);
    } else {
        let shell = app.state::<Shell>();
        shell.window_state.capture(&window);
        shell.window_state.flush();
        shell.window_state.set_shown(false);
        let _ = window.hide();
        sync_window_hidden_explicit(app, true);
        #[cfg(target_os = "macos")]
        if !preview_window::has_open_preview_windows(app)
            && !session_window::has_open_session_windows(app)
        {
            apply_dock_policy_while_hidden(app);
        }
    }
}

fn create_main_window(app: &AppHandle, initial_path: &str) -> tauri::Result<()> {
    let shell = app.state::<Shell>();
    let (initial_zoom_percent, initial_scale) = {
        let zoom = shell.zoom.lock().unwrap();
        (zoom.percent(), zoom.scale())
    };
    let boot_id = shell.boot_id.clone();
    let home_origin_nonce = shell.home_origin_nonce.clone();
    let initial_home_origin = {
        let mut view = shell.view.lock().unwrap();
        let origin = view.home_login.as_ref().and_then(navigation::origin_string);
        view.installed_home_origin = origin.clone();
        origin
    };
    let initial_theme = *shell.theme.lock().unwrap();
    #[cfg(target_os = "macos")]
    let drop_path = shell.drop_path.clone();

    let popup_app = app.clone();
    let navigation_app = app.clone();
    let page_load_app = app.clone();
    let permission_app = app.clone();
    let mut builder = WebviewWindowBuilder::new(
        app,
        MAIN,
        WebviewUrl::App(initial_path.trim_start_matches('/').into()),
    )
    .title("CodexHost")
    .user_agent(&desktop_shell_user_agent())
    .inner_size(1140.0, 800.0)
    .min_inner_size(400.0, 320.0)
    .visible(false)
    // Keep HTML5 drag-and-drop active in WKWebView/WebView2 (thread references, row reorder, file drops).
    .disable_drag_drop_handler()
    .initialization_script(navigation::initialization_script(
        initial_zoom_percent,
        &boot_id,
        initial_home_origin.as_deref(),
        &home_origin_nonce,
    ));
    if let Some(theme) = initial_theme {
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
        .on_permission_request(move |_, kind| {
            let shell = permission_app.state::<Shell>();
            let view = shell.view.lock().unwrap();
            permission_response(&view.page, kind)
        })
        .on_navigation(move |url| match navigation_for(&navigation_app, url) {
            Navigation::Embedded | Navigation::Web | Navigation::WebPreviewResource => true,
            Navigation::Browser => {
                open_browser(url);
                false
            }
            Navigation::Block => false,
        })
        .on_page_load(move |window, payload| {
            if window.label() != MAIN || !matches!(payload.event(), PageLoadEvent::Started) {
                return;
            }
            hibernate::navigation_started(&page_load_app);
            release_shortcut_recording_for_window(&page_load_app, MAIN);
            let recovery = {
                let shell = page_load_app.state::<Shell>();
                shell.sidebar_browser.close_all(&page_load_app);
                let mut view = shell.view.lock().unwrap();
                view.commit_page_load_origin(payload.url());
                main_page_recovery_url(
                    &view.page,
                    view.home_login.as_ref(),
                    view.active_origin.as_ref(),
                    payload.url(),
                )
            };
            if let Some(login) = recovery {
                let app = page_load_app.clone();
                let _ = page_load_app.run_on_main_thread(move || {
                    navigate(&app, login);
                });
            }
        })
        .on_new_window(move |url, features| {
            let (action, login_url) = new_window_action_for(&popup_app, &url);
            match action {
                NewWindowAction::Browser => {
                    open_browser(&url);
                    NewWindowResponse::Deny
                }
                NewWindowAction::PreviewWindow => {
                    let (locale, theme) = {
                        let shell = popup_app.state::<Shell>();
                        (shell.locale.clone(), *shell.theme.lock().unwrap())
                    };
                    preview_window::open(&popup_app, &url, features, login_url, &locale, theme)
                }
                NewWindowAction::MainWeb => {
                    let app = popup_app.clone();
                    let _ = popup_app.run_on_main_thread(move || {
                        if new_window_action_for(&app, &url).0 == NewWindowAction::MainWeb {
                            navigate(&app, url);
                        }
                    });
                    NewWindowResponse::Deny
                }
                NewWindowAction::Deny => NewWindowResponse::Deny,
            }
        })
        .on_download(download::handler)
        .build()?;
    shell.window_state.restore(&window);
    context_menu::install(&window)?;
    // With Tauri's `unstable` multi-webview feature enabled, the initial
    // webview is built as a child webview and skips initial undecorated
    // resize subclassing on Windows; explicitly re-applying resizable
    // restores edge resizing without altering window style.
    #[cfg(target_os = "windows")]
    {
        let _ = window.set_resizable(true);
    }
    #[cfg(target_os = "macos")]
    {
        let initial_origin_c = initial_home_origin
            .as_deref()
            .and_then(|origin| std::ffi::CString::new(origin).ok());
        let nav_app = app.clone();
        let install = window.with_webview(move |webview| {
            if let Some(path) = drop_path {
                unsafe extern "C" {
                    fn codexhost_install_file_drop(
                        webview: *mut std::ffi::c_void,
                        directory: *const std::ffi::c_char,
                    );
                    fn codexhost_sync_home_origin(
                        webview: *mut std::ffi::c_void,
                        home_origin: *const std::ffi::c_char,
                        sync_script: *const std::ffi::c_char,
                    );
                }
                // Tauri provides the live WKWebView here. The receiver copies the directory path.
                unsafe {
                    codexhost_install_file_drop(webview.inner(), path.as_ptr());
                    if let Some(origin_c) = initial_origin_c {
                        codexhost_sync_home_origin(
                            webview.inner(),
                            origin_c.as_ptr(),
                            std::ptr::null(),
                        );
                    }
                }
            }
            if let Some(shell) = nav_app.try_state::<Shell>()
                && !shell.launcher.is_stopping()
                && nav_app.get_window(MAIN).is_some()
            {
                let guard = observe_macos_navigation_failure(webview.inner(), nav_app.clone());
                *shell.navigation_failure_guard.lock().unwrap() = guard;
            }
        });
        if install.is_err() {
            eprintln!("CodexHost: could not initialize macOS WKWebView hooks");
        }
    }
    // Dropped folders' absolute paths (macOS reports them from the hook above).
    #[cfg(target_os = "linux")]
    {
        let drop_app = app.clone();
        if window
            .with_webview(move |webview| linux_file_drop::install(&webview.inner(), drop_app))
            .is_err()
        {
            eprintln!("CodexHost: could not watch dropped folder paths");
        }
    }
    #[cfg(target_os = "windows")]
    {
        let drop_app = app.clone();
        if window
            .with_webview(move |webview| {
                if let Err(error) = windows_file_drop::install(&webview.controller(), drop_app) {
                    eprintln!("CodexHost: could not answer dropped folder paths: {error}");
                }
            })
            .is_err()
        {
            eprintln!("CodexHost: could not answer dropped folder paths");
        }
    }
    if let Err(error) = window.set_zoom(initial_scale) {
        eprintln!("CodexHost: could not apply initial desktop shell zoom: {error}");
    }
    #[cfg(target_os = "macos")]
    {
        *shell.occlusion_observer.lock().unwrap() =
            visibility::macos_occlusion::observe_window(&window, app.clone());
        *shell.traffic_lights_guard.lock().unwrap() = install_macos_traffic_lights(&window);
    }
    Ok(())
}

pub(crate) fn show_main(app: &AppHandle, route: Option<&str>) {
    let shell = app.state::<Shell>();
    if shell.launcher.is_stopping() {
        return;
    }
    let has_window = app.get_window(MAIN).is_some();
    // destroy() posts an event. Do not show the old window while Tauri still
    // holds its label; replay the activation after Destroyed instead.
    if has_window {
        let mut view = shell.view.lock().unwrap();
        if matches!(view.page, Page::Hibernated) {
            if let Some(route) = route {
                view.pending_route = Some(route.to_owned());
            }
            view.wake_after_destroy = Some(Activation::Show);
            return;
        }
    }
    let current_url = if has_window {
        app.get_webview(MAIN).and_then(|webview| webview.url().ok())
    } else {
        None
    };
    let mut view = shell.view.lock().unwrap();
    let begin = matches!(view.page, Page::Dormant | Page::Hibernated)
        || (matches!(view.page, Page::Onboarding) && route.is_some());
    let previous_page = if !has_window && begin {
        Some(std::mem::replace(
            &mut view.page,
            Page::Loading(Status::Starting, None),
        ))
    } else {
        None
    };
    if begin {
        view.web_content_recovery.reset();
    }
    let mut target = None;
    let mut in_page_route = None;
    if let Some(route) = route {
        view.host_route_revision += 1;
        view.host_route_fallback = None;
        if matches!(view.page, Page::Web) {
            view.active_origin = None;
            view.pending_switch = None;
            target = view.home_login.clone().map(|mut url| {
                // The login redirect forces a fresh document load. The Web UI
                // reads the section hash on mount, not on hashchange.
                navigation::apply_host_route(&mut url, route);
                url
            });
            if navigation::should_dispatch_in_page_route(
                &view.page,
                has_window,
                current_url.as_ref(),
                view.home_login.as_ref(),
                route,
            ) {
                in_page_route = Some((route, view.host_route_revision));
                view.host_route_fallback = target.clone();
            }
        } else {
            view.pending_route = Some(route.to_owned());
        }
    } else if let Some(current_url) = current_url.as_ref() {
        target = main_page_recovery_url(
            &view.page,
            view.home_login.as_ref(),
            view.active_origin.as_ref(),
            current_url,
        );
    }
    drop(view);
    let created_window = if !has_window {
        if let Err(error) = create_main_window(app, LOADING) {
            eprintln!("CodexHost: could not create the desktop window: {error}");
            if let Some(previous) = previous_page {
                shell.view.lock().unwrap().page = previous;
            }
            return;
        }
        true
    } else {
        false
    };
    if begin {
        begin_web(app, !created_window);
    } else if in_page_route
        .is_some_and(|(route, revision)| dispatch_host_route(app, route, revision))
    {
        // The document will confirm delivery or request the login navigation.
    } else if let Some(url) = target {
        navigate(app, url);
    }
    set_visible(app, true);
}

/// Returns whether the WebView queued the script. The document reports delivery separately.
fn dispatch_host_route(app: &AppHandle, route: &str, revision: u64) -> bool {
    let Ok(route) = serde_json::to_string(route) else {
        return false;
    };
    let script = format!(
        "if (typeof window.__codexhostDispatchHostRoute === 'function') {{
            window.__codexhostDispatchHostRoute({route}, {revision});
        }} else {{
            window.__TAURI_INTERNALS__?.invoke('resolve_host_route_dispatch', {{ revision: {revision}, accepted: false }}).catch(() => {{}});
        }}"
    );
    app.get_webview(MAIN)
        .is_some_and(|webview| webview.eval(&script).is_ok())
}

pub(crate) fn show_onboarding(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.launcher.is_stopping() {
        return;
    }
    let has_window = app.get_window(MAIN).is_some();
    let mut view = shell.view.lock().unwrap();
    if has_window && matches!(view.page, Page::Hibernated) {
        view.wake_after_destroy = Some(Activation::Onboarding);
        return;
    }
    let previous_page = if !has_window {
        Some(std::mem::replace(&mut view.page, Page::Onboarding))
    } else {
        view.page = Page::Onboarding;
        None
    };
    view.active_origin = None;
    view.pending_switch = None;
    view.pending_route = None;
    view.web_content_recovery.reset();
    drop(view);
    shell.sidebar_browser.close_all(app);
    if !has_window {
        if let Err(error) = create_main_window(app, ONBOARDING) {
            eprintln!("CodexHost: could not create the desktop window: {error}");
            if let Some(previous) = previous_page {
                shell.view.lock().unwrap().page = previous;
            }
            return;
        }
    } else {
        navigate_onboarding(app);
    }
    set_visible(app, true);
}

/// A second launch that asks for the chooser (app icon, Start menu, or
/// `codexhost app --onboarding`) brings back the window the user left. The
/// tray's explicit chooser entry still calls [`show_onboarding`].
fn relaunch_onboarding(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.launcher.is_stopping() {
        return;
    }
    let show_chooser = shell.view.lock().unwrap().page.relaunch_shows_chooser();
    if show_chooser {
        show_onboarding(app);
    } else {
        show_main(app, None);
    }
}

async fn launcher_action<T: Send + 'static>(
    launcher: Arc<Launcher>,
    action: impl FnOnce(&Launcher) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || action(&launcher))
        .await
        .map_err(|error| format!("CodexHost launcher task failed: {error}"))?
}

#[tauri::command]
async fn get_state(shell: State<'_, Shell>) -> Result<PageState, String> {
    let onboarding = matches!(shell.view.lock().unwrap().page, Page::Onboarding);
    let (codex_desktop_installed, web_ready) = if onboarding {
        let installed = launcher_action(shell.launcher.clone(), Launcher::codex_installed)
            .await
            .unwrap_or(false);
        let data_dir = shell.launcher.data_dir.clone();
        let web =
            tauri::async_runtime::spawn_blocking(move || WebReady::read_live_optional(&data_dir))
                .await
                .ok()
                .flatten();
        (installed, web)
    } else {
        (false, None)
    };
    let (status, message) = match &shell.view.lock().unwrap().page {
        Page::Loading(status, message) => (*status, message.clone()),
        _ => (Status::Starting, None),
    };
    Ok(PageState {
        codex_desktop_installed,
        locale: shell.locale.clone(),
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        status,
        message,
        web_running: web_ready.is_some(),
        web_url: web_ready.as_ref().map(WebReady::display_url),
        web_login_url: web_ready.map(|ready| ready.login_url.as_str().to_owned()),
    })
}

#[tauri::command]
async fn ensure_web_access(shell: State<'_, Shell>) -> Result<WebAccessInfo, String> {
    let ready = launcher_action(shell.launcher.clone(), readiness::ensure_web_ready).await?;
    Ok(WebAccessInfo {
        web_url: ready.display_url(),
        web_login_url: ready.login_url.as_str().to_owned(),
    })
}

#[tauri::command]
async fn open_web_browser(shell: State<'_, Shell>) -> Result<WebAccessInfo, String> {
    let ready = launcher_action(shell.launcher.clone(), readiness::ensure_web_ready).await?;
    let info = WebAccessInfo {
        web_url: ready.display_url(),
        web_login_url: ready.login_url.as_str().to_owned(),
    };
    let login = ready.login_url;
    tauri::async_runtime::spawn_blocking(move || {
        codexhost_platform::open_external_url(login.as_str())
            .map_err(|error| format!("Could not open the system browser: {error}"))
    })
    .await
    .map_err(|error| format!("Browser open task failed: {error}"))??;
    Ok(info)
}

#[tauri::command]
async fn open_console(shell: State<'_, Shell>) -> Result<(), String> {
    launcher_action(shell.launcher.clone(), |launcher| {
        launcher.run(&["console"])
    })
    .await
}

#[tauri::command]
fn retry(app: AppHandle, shell: State<'_, Shell>) {
    let mut view = shell.view.lock().unwrap();
    if matches!(view.page, Page::Loading(Status::Error, _)) {
        view.web_content_recovery.reset();
        drop(view);
        begin_web(&app, true);
    }
}

#[tauri::command]
async fn choose_surface(
    app: AppHandle,
    shell: State<'_, Shell>,
    surface: Surface,
    remember: Option<bool>,
) -> Result<(), String> {
    if !matches!(shell.view.lock().unwrap().page, Page::Onboarding) {
        return Err("Launch surface can only be chosen on the onboarding page".into());
    }
    let remember = remember.unwrap_or(false);
    launcher_action(shell.launcher.clone(), move |launcher| {
        if matches!(surface, Surface::CodexDesktop) && !launcher.codex_installed()? {
            return Err("Codex Desktop is not installed / 未安装官方 Codex Desktop".into());
        }
        launcher.set_surface(surface, remember)?;
        if matches!(surface, Surface::CodexDesktop) {
            launcher.launch_codex_desktop()?;
        }
        Ok(())
    })
    .await?;
    let on_main = app.clone();
    app.run_on_main_thread(move || {
        let shell = on_main.state::<Shell>();
        if shell.launcher.is_stopping()
            || !matches!(shell.view.lock().unwrap().page, Page::Onboarding)
        {
            return;
        }
        match surface {
            Surface::NativeShell => {
                shell.view.lock().unwrap().web_content_recovery.reset();
                begin_web(&on_main, true);
            }
            Surface::CodexDesktop => {
                shell.view.lock().unwrap().page = Page::Dormant;
                navigate_dormant(&on_main);
                set_visible(&on_main, false);
            }
        }
    })
    .map_err(|error| error.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowChromeState {
    maximized: bool,
    fullscreen: bool,
}

#[tauri::command]
fn window_start_dragging(webview: tauri::Webview, shell: State<'_, Shell>) -> Result<(), String> {
    require_window_chrome_window(&webview, &shell)?;
    webview
        .window()
        .start_dragging()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn window_minimize(webview: tauri::Webview, shell: State<'_, Shell>) -> Result<(), String> {
    require_window_chrome_window(&webview, &shell)?;
    webview
        .window()
        .minimize()
        .map_err(|error| error.to_string())?;
    if webview.label() == MAIN {
        schedule_window_hidden_refresh(webview.app_handle());
    }
    Ok(())
}

#[tauri::command]
fn window_toggle_maximize(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<bool, String> {
    require_window_chrome_window(&webview, &shell)?;
    let window = webview.window();
    if window.is_maximized().unwrap_or(false) {
        window.unmaximize().map_err(|error| error.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|error| error.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn window_close(webview: tauri::Webview, shell: State<'_, Shell>) -> Result<(), String> {
    require_window_chrome_window(&webview, &shell)?;
    webview.window().close().map_err(|error| error.to_string())
}

#[tauri::command]
fn window_allow_foreground(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<bool, String> {
    require_live_web_window(&webview, &shell)?;
    Ok(codexhost_platform::allow_set_foreground_any())
}

fn parse_window_theme(theme: &str) -> Result<Option<Theme>, String> {
    match theme {
        "light" => Ok(Some(Theme::Light)),
        "dark" => Ok(Some(Theme::Dark)),
        "system" => Ok(None),
        other => Err(format!("Unsupported window theme: {other}")),
    }
}

#[tauri::command]
fn window_set_theme(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    theme: String,
) -> Result<(), String> {
    require_window_chrome_window(&webview, &shell)?;
    let resolved = parse_window_theme(&theme)?;
    let window = webview.window();
    if webview.label() == MAIN {
        *shell.theme.lock().unwrap() = resolved;
    }
    window
        .set_theme(resolved)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn window_chrome_state(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<WindowChromeState, String> {
    require_window_chrome_window(&webview, &shell)?;
    let window = webview.window();
    Ok(WindowChromeState {
        maximized: window.is_maximized().unwrap_or(false),
        fullscreen: window.is_fullscreen().unwrap_or(false),
    })
}

#[tauri::command]
async fn window_open_session(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    route: String,
    title: Option<String>,
) -> Result<String, String> {
    let current_url = require_shell_web_window(&webview, &shell)?;
    let base_url = {
        let view = shell.view.lock().unwrap();
        let home_login = view
            .home_login
            .as_ref()
            .ok_or_else(|| "Home computer login is not available".to_owned())?;
        if is_same_web_origin(&current_url, home_login) {
            home_login.clone()
        } else {
            current_url
        }
    };
    let _guard = shell.session_window_op.lock().await;
    let open_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        session_window::open(&open_app, &base_url, route.trim(), title.as_deref())
    })
    .await
    .map_err(|error| format!("Could not open session window: {error}"))?
}

#[tauri::command]
fn window_visibility_get(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<WindowVisibilityState, String> {
    require_window_chrome_window(&webview, &shell)?;
    let window = webview.window();
    let hidden = compute_window_hidden_with_occlusion(
        window.is_visible().unwrap_or(true),
        window.is_minimized().unwrap_or(false),
        window_is_occluded(&window),
    );
    if webview.label() != MAIN {
        return Ok(WindowVisibilityState {
            hidden,
            revision: 0,
        });
    }
    let mut visibility = shell.visibility.lock().unwrap();
    let _ = visibility.update(hidden);
    Ok(visibility.state())
}

#[tauri::command]
fn window_zoom_get(webview: tauri::Webview, shell: State<'_, Shell>) -> Result<ZoomState, String> {
    require_window_chrome_window(&webview, &shell)?;
    Ok(shell.zoom.lock().unwrap().state())
}

fn persist_latest_zoom(
    zoom: &Arc<Mutex<ZoomController>>,
    persisted: &Arc<Mutex<Option<u16>>>,
    data_dir: &std::path::Path,
) {
    let mut last_persisted = persisted.lock().unwrap();
    let percent = zoom.lock().unwrap().percent();
    if *last_persisted == Some(percent) {
        return;
    }
    match zoom::persist(data_dir, percent) {
        Ok(_) => *last_persisted = Some(percent),
        Err(error) => eprintln!("CodexHost: could not save desktop shell zoom: {error}"),
    }
}

async fn apply_zoom_update(
    webview: tauri::Webview,
    shell: &Shell,
    resolve: impl FnOnce(&ZoomController) -> Result<u16, String>,
) -> Result<ZoomState, String> {
    let _op = shell.zoom_op.lock().await;
    let next_percent = {
        let controller = shell.zoom.lock().unwrap();
        let next = resolve(&controller)?;
        if next == controller.percent() {
            return Ok(controller.state());
        }
        next
    };
    let scale = percent_to_scale(next_percent);
    webview.set_zoom(scale).map_err(|error| error.to_string())?;
    let caller_label = webview.label();
    let app = webview.app_handle();
    if caller_label != MAIN
        && let Some(main) = app.get_webview(MAIN)
    {
        let _ = main.set_zoom(scale);
    }
    for (label, secondary) in app.webview_windows() {
        if label != caller_label && session_window::is_session_window_label(&label) {
            let _ = secondary.set_zoom(scale);
        }
    }
    let (state, changed) = shell.zoom.lock().unwrap().commit(next_percent);
    if changed {
        let zoom = shell.zoom.clone();
        let persisted = shell.zoom_persist.clone();
        let data_dir = shell.launcher.data_dir.clone();
        drop(tauri::async_runtime::spawn_blocking(move || {
            persist_latest_zoom(&zoom, &persisted, &data_dir);
        }));
    }
    Ok(state)
}

#[tauri::command]
async fn window_zoom_step(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    delta: i8,
) -> Result<ZoomState, String> {
    require_window_chrome_window(&webview, &shell)?;
    apply_zoom_update(webview, &shell, |controller| controller.resolve_step(delta)).await
}

#[tauri::command]
async fn window_zoom_set(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    percent: u16,
) -> Result<ZoomState, String> {
    require_window_chrome_window(&webview, &shell)?;
    apply_zoom_update(webview, &shell, |controller| {
        controller.resolve_set(percent)
    })
    .await
}

pub(crate) fn release_shortcut_recording_for_window(app: &AppHandle, label: &str) {
    let should_restore = {
        let shell = app.state::<Shell>();
        let mut view = shell.view.lock().unwrap();
        let removed = view.recording_shortcut_windows.remove(label);
        removed && view.recording_shortcut_windows.is_empty()
    };
    #[cfg(target_os = "macos")]
    if should_restore && let Err(error) = menu::set_accelerators_suppressed(app, false) {
        eprintln!("CodexHost: could not restore menu accelerators: {error}");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = should_restore;
}

#[tauri::command]
fn shortcut_recording_set(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    active: bool,
) -> Result<(), String> {
    require_shell_web_window(&webview, &shell)?;
    let suppressed = {
        let mut view = shell.view.lock().unwrap();
        if active {
            view.recording_shortcut_windows
                .insert(webview.label().to_owned());
        } else {
            view.recording_shortcut_windows.remove(webview.label());
        }
        !view.recording_shortcut_windows.is_empty()
    };
    #[cfg(target_os = "macos")]
    return menu::set_accelerators_suppressed(webview.app_handle(), suppressed);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = suppressed;
        Ok(())
    }
}

fn sanitize_home_meta_field(value: Option<String>, max_len: usize) -> Option<String> {
    let trimmed = value?.trim().to_owned();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(max_len).collect())
}

#[tauri::command]
fn host_switch_state(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<HostSwitchStatePayload, String> {
    let current_url = require_active_web_window(&webview, &shell)?;
    let view = shell.view.lock().unwrap();
    let home_login = view
        .home_login
        .as_ref()
        .ok_or_else(|| "Home computer login is not available".to_owned())?;
    let is_remote = !is_same_web_origin(&current_url, home_login);
    let home_origin = home_login.origin().ascii_serialization();
    Ok(HostSwitchStatePayload {
        is_remote,
        home_node_id: view.home_meta.as_ref().and_then(|m| m.node_id.clone()),
        home_name: view.home_meta.as_ref().and_then(|m| m.name.clone()),
        home_platform: view.home_meta.as_ref().and_then(|m| m.platform.clone()),
        home_origin: (home_origin != "null").then_some(home_origin),
    })
}

#[tauri::command]
fn host_switch_navigate(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    url: String,
    home_node_id: Option<String>,
    home_name: Option<String>,
    home_platform: Option<String>,
) -> Result<(), String> {
    let current_url = require_active_web_window(&webview, &shell)?;
    let target = Url::parse(url.trim()).map_err(|error| format!("Invalid target URL: {error}"))?;
    let registered_origin = normalize_registered_origin(&target)?;
    let navigate_to = {
        let mut view = shell.view.lock().unwrap();
        let home_login = view
            .home_login
            .clone()
            .ok_or_else(|| "Home computer login is not available".to_owned())?;
        if is_same_web_origin(&target, &home_login) {
            view.pending_switch = Some(PendingHostSwitch {
                origin: registered_origin,
                is_home: true,
            });
            home_login
        } else {
            if is_same_web_origin(&current_url, &home_login) {
                let previous = view.home_meta.take().unwrap_or_default();
                let node_id = sanitize_home_meta_field(home_node_id, 64);
                view.home_meta = Some(HomeComputerMeta {
                    node_id,
                    name: sanitize_home_meta_field(home_name, 120).or(previous.name),
                    platform: sanitize_home_meta_field(home_platform, 64).or(previous.platform),
                });
            }
            view.pending_switch = Some(PendingHostSwitch {
                origin: registered_origin,
                is_home: false,
            });
            target
        }
    };
    navigate(&app, navigate_to);
    Ok(())
}

#[tauri::command]
fn host_switch_return_home(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<(), String> {
    require_active_web_window(&webview, &shell)?;
    let navigate_home = {
        let mut view = shell.view.lock().unwrap();
        if matches!(view.page, Page::Web)
            && let Some(home) = view.home_login.clone()
            && let Ok(home_origin) = normalize_registered_origin(&home)
        {
            view.pending_switch = Some(PendingHostSwitch {
                origin: home_origin,
                is_home: true,
            });
            view.pending_route = None;
            view.web_content_recovery.clear_tripped();
            Some(home)
        } else {
            None
        }
    };
    if let Some(home) = navigate_home {
        navigate(&app, home);
    } else {
        return_to_home(&app);
    }
    Ok(())
}

fn authorize_web_command(
    page: &Page,
    home_login: Option<&Url>,
    current_url: &Url,
) -> Result<(), String> {
    if !matches!(page, Page::Web) {
        return Err("Desktop shell commands are only available on the active Web UI page".into());
    }
    if !current_url.username().is_empty() || current_url.password().is_some() {
        return Err("Desktop shell commands are not permitted for URLs with userinfo".into());
    }
    let Some(login) = home_login else {
        return Err("Desktop shell commands require an authenticated Web origin".into());
    };
    if !is_live_web_document(current_url, login) {
        return Err(
            "Desktop shell commands are restricted to the local CodexHost Web origin".into(),
        );
    }
    Ok(())
}

fn authorize_active_web_command(
    page: &Page,
    home_login: Option<&Url>,
    active_origin: Option<&Url>,
    current_url: &Url,
) -> Result<(), String> {
    if !matches!(page, Page::Web) {
        return Err("Desktop shell commands are only available on the active Web UI page".into());
    }
    if !current_url.username().is_empty() || current_url.password().is_some() {
        return Err("Desktop shell commands are not permitted for URLs with userinfo".into());
    }
    let Some(home) = home_login else {
        return Err("Desktop shell commands require an authenticated Web origin".into());
    };
    let matches_home = is_live_web_document(current_url, home);
    let matches_active =
        active_origin.is_some_and(|registered| is_live_web_document(current_url, registered));
    if !matches_home && !matches_active {
        return Err(
            "Desktop shell commands are restricted to the active CodexHost Web origin".into(),
        );
    }
    Ok(())
}

fn authorize_window_chrome_command(
    page: &Page,
    home_login: Option<&Url>,
    active_origin: Option<&Url>,
    current_url: &Url,
) -> Result<(), String> {
    if is_app_origin(current_url) {
        return match (page, current_url.path()) {
            (Page::Onboarding, ONBOARDING) | (Page::Loading(_, _), LOADING) => Ok(()),
            _ => Err("Window chrome commands are not available on this embedded page".into()),
        };
    }
    authorize_active_web_command(page, home_login, active_origin, current_url)
}

fn require_live_web_window(webview: &tauri::Webview, shell: &Shell) -> Result<(), String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    shell
        .view
        .lock()
        .unwrap()
        .authorize_main_web(webview.label(), &url)
}

fn is_shell_web_window_label(label: &str) -> bool {
    label == MAIN || session_window::is_session_window_label(label)
}

fn require_shell_web_window(webview: &tauri::Webview, shell: &Shell) -> Result<Url, String> {
    if !is_shell_web_window_label(webview.label()) {
        return Err("Desktop shell commands are only available on CodexHost web windows".into());
    }
    let current_url = webview.url().map_err(|error| error.to_string())?;
    let view = shell.view.lock().unwrap();
    authorize_active_web_command(
        view.page_for_window(webview.label()),
        view.home_login.as_ref(),
        view.origin_for_window(webview.label()),
        &current_url,
    )?;
    Ok(current_url)
}

fn require_active_web_window(webview: &tauri::Webview, shell: &Shell) -> Result<Url, String> {
    if webview.label() != MAIN {
        return Err("Desktop shell commands are only available on the main window".into());
    }
    require_shell_web_window(webview, shell)
}

pub(crate) fn require_window_chrome_window(
    webview: &tauri::Webview,
    shell: &Shell,
) -> Result<(), String> {
    if !is_shell_web_window_label(webview.label()) {
        return Err("Window chrome commands are only available on CodexHost web windows".into());
    }
    let current_url = webview.url().map_err(|error| error.to_string())?;
    let view = shell.view.lock().unwrap();
    authorize_window_chrome_command(
        view.page_for_window(webview.label()),
        view.home_login.as_ref(),
        view.origin_for_window(webview.label()),
        &current_url,
    )
}

#[tauri::command]
fn window_set_memory_draft(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    active: bool,
) -> Result<(), String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    let mut view = shell.view.lock().unwrap();
    view.authorize_main_web(webview.label(), &url)?;
    view.memory_draft = active;
    Ok(())
}

#[tauri::command]
fn notification_take_click(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<Option<notifications::NotificationClickPayload>, String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    shell
        .view
        .lock()
        .unwrap()
        .take_notification_click(webview.label(), &url)
}

#[tauri::command]
fn resolve_host_route_dispatch(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    revision: u64,
    accepted: bool,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    let fallback = {
        let mut view = shell.view.lock().unwrap();
        if revision != view.host_route_revision {
            return Ok(());
        }
        view.host_route_fallback.take()
    };
    if !accepted && let Some(url) = fallback {
        navigate(&app, url);
    }
    Ok(())
}

#[tauri::command]
async fn startup_diagnostic_report(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    diagnostic: startup_log::Diagnostic,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    let data_dir = shell.launcher.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || startup_log::record(&data_dir, diagnostic))
        .await
        .map_err(|_| "Desktop startup log task failed".to_owned())?
        .map_err(|error| {
            let message = format!("Desktop startup log write failed: {:?}", error.kind());
            eprintln!("{message}");
            message
        })
}

fn persist_latest_notifications(
    notifications: &Arc<Mutex<NotificationController>>,
    persisted: &Arc<Mutex<Option<NotificationRecord>>>,
    data_dir: &std::path::Path,
) {
    let mut last_persisted = persisted.lock().unwrap();
    let record = notifications.lock().unwrap().record();
    if *last_persisted == Some(record) {
        return;
    }
    match notifications::persist(data_dir, record) {
        Ok(_) => *last_persisted = Some(record),
        Err(error) => {
            eprintln!("CodexHost: could not save desktop shell notification state: {error}")
        }
    }
}

/// Persists the current notification record off the main thread when it changed.
fn schedule_notification_persist(shell: &Shell) {
    let notifications = shell.notifications.clone();
    let persisted = shell.notifications_persist.clone();
    let data_dir = shell.launcher.data_dir.clone();
    drop(tauri::async_runtime::spawn_blocking(move || {
        persist_latest_notifications(&notifications, &persisted, &data_dir);
    }));
}

async fn query_notification_permission(app: &AppHandle) -> NotificationPermission {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || notifications::permission_state(&app))
        .await
        .unwrap_or(NotificationPermission::Unsupported)
}

#[tauri::command]
async fn notification_get_state(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<NotificationStatePayload, String> {
    require_live_web_window(&webview, &shell)?;
    let permission = query_notification_permission(&app).await;
    let mut controller = shell.notifications.lock().unwrap();
    controller.sync_background_activity(permission);
    Ok(NotificationStatePayload {
        enabled: controller.enabled(),
        permission,
        mode: controller.mode(),
        badge_supported: notifications::BADGE_SUPPORTED,
    })
}

#[tauri::command]
async fn notification_request_permission(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<NotificationPermission, String> {
    require_live_web_window(&webview, &shell)?;
    notifications::ensure_windows_aumid();
    let permission_app = app.clone();
    let permission = tauri::async_runtime::spawn_blocking(move || {
        notifications::request_permission(&permission_app)
    })
    .await
    .map_err(|error| format!("Notification permission request failed: {error}"))??;
    shell
        .notifications
        .lock()
        .unwrap()
        .sync_background_activity(permission);
    Ok(permission)
}

#[tauri::command]
async fn notification_set_enabled(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    enabled: bool,
) -> Result<bool, String> {
    require_live_web_window(&webview, &shell)?;
    if enabled {
        notifications::ensure_windows_aumid();
    }
    let permission = query_notification_permission(&app).await;
    let changed = {
        // Permission lookup can outlive the Web page that requested it.
        let view = shell.view.lock().unwrap();
        if !matches!(view.page, Page::Web) {
            return Err("The desktop Web page is no longer active".into());
        }
        shell
            .notifications
            .lock()
            .unwrap()
            .set_enabled(enabled, permission)
    };
    if changed {
        schedule_notification_persist(&shell);
        if !enabled {
            notifications::sync_badge(&app);
        }
        #[cfg(target_os = "macos")]
        sync_dock_policy_with_notification_mode(&app);
    }
    Ok(enabled)
}

#[tauri::command]
async fn notification_set_mode(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    mode: NotificationMode,
) -> Result<NotificationMode, String> {
    require_live_web_window(&webview, &shell)?;
    let changed = shell.notifications.lock().unwrap().set_mode(mode);
    if changed {
        schedule_notification_persist(&shell);
        if mode == NotificationMode::Banner {
            notifications::sync_badge(&app);
        }
        #[cfg(target_os = "macos")]
        sync_dock_policy_with_notification_mode(&app);
    }
    Ok(mode)
}

/// Shows the unread session count on the application icon while the badge mode
/// is active; any other mode clears it.
#[tauri::command]
async fn notification_set_badge_count(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    count: u64,
) -> Result<bool, String> {
    require_live_web_window(&webview, &shell)?;
    Ok(notifications::update_badge_count(&app, &shell, count))
}

#[tauri::command]
async fn notification_send(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    payload: NotificationSendPayload,
) -> Result<bool, String> {
    require_live_web_window(&webview, &shell)?;
    let Some(sanitized) = notifications::sanitize_payload(&payload) else {
        return Ok(false);
    };
    let is_test = payload.kind.as_deref() == Some("test");
    let (banner, badge) = {
        let controller = shell.notifications.lock().unwrap();
        (controller.banner_enabled(), controller.badge_enabled())
    };
    let preview_badge = badge && is_test;
    if !banner && !preview_badge {
        return Ok(false);
    }
    if query_notification_permission(&app).await != NotificationPermission::Granted {
        return Ok(false);
    }
    let allowed = shell
        .notifications
        .lock()
        .unwrap()
        .try_acquire_send_slot(Instant::now());
    if !allowed && !preview_badge {
        return Ok(false);
    }
    if allowed {
        let send_app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            notifications::show_native(&send_app, &sanitized)
        })
        .await
        .map_err(|error| format!("Notification delivery task failed: {error}"))??;
    }
    Ok((preview_badge && notifications::set_badge_count(&app, 1)) || allowed)
}

#[tauri::command]
async fn codex_desktop_installed(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<bool, String> {
    require_live_web_window(&webview, &shell)?;
    launcher_action(shell.launcher.clone(), Launcher::codex_installed).await
}

/// Opens the official Codex Desktop, or brings it forward when it already
/// runs; the Web page in this window stays as it is.
#[tauri::command]
async fn open_codex_desktop(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    let _ = codexhost_platform::allow_set_foreground_any();
    launcher_action(shell.launcher.clone(), Launcher::open_codex).await
}

#[tauri::command]
async fn notification_open_settings(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    let url = notifications::system_settings_url().ok_or_else(|| {
        "System notification settings cannot be opened on this platform".to_owned()
    })?;
    tauri::async_runtime::spawn_blocking(move || {
        codexhost_platform::open_external_url(url)
            .map_err(|error| format!("Could not open system notification settings: {error}"))
    })
    .await
    .map_err(|error| format!("Notification settings task failed: {error}"))?
}

#[tauri::command]
async fn download_start(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    id: String,
    session_id: String,
    path: String,
    suggested_name: Option<String>,
) -> Result<(), String> {
    if webview.label() != MAIN {
        return Err("Downloads are only available from the main window".into());
    }
    let current_url = webview.url().map_err(|error| error.to_string())?;
    // Keep authorization and active download registration atomic with hibernation.
    let view = shell.view.lock().unwrap();
    authorize_web_command(&view.page, view.home_login.as_ref(), &current_url)?;
    let login_url = view
        .home_login
        .clone()
        .ok_or_else(|| "Downloads require an authenticated Web origin".to_owned())?;
    download::start_workspace_download(
        app,
        shell.downloads.clone(),
        login_url,
        id,
        session_id,
        path,
        suggested_name,
    )
}

#[tauri::command]
async fn download_cancel(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    id: String,
) -> Result<bool, String> {
    require_live_web_window(&webview, &shell)?;
    Ok(shell.downloads.cancel(&id))
}

#[tauri::command]
async fn download_reveal(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    id: String,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    let downloads = shell.downloads.clone();
    tauri::async_runtime::spawn_blocking(move || {
        download::reveal_completed_download(&downloads, &id)
    })
    .await
    .map_err(|error| format!("Reveal download task failed: {error}"))?
}

#[tauri::command]
async fn sidebar_browser_ensure(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    tab_id: String,
    bounds: sidebar_webview::SidebarBrowserBounds,
    url: Option<String>,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    shell
        .sidebar_browser
        .ensure(&app, &shell, tab_id, bounds, url)
}

#[tauri::command]
fn sidebar_browser_navigate(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    tab_id: String,
    url: String,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    shell.sidebar_browser.navigate(&app, &shell, &tab_id, &url)
}

#[tauri::command]
fn sidebar_browser_set_bounds(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    tab_id: String,
    bounds: sidebar_webview::SidebarBrowserBounds,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    shell
        .sidebar_browser
        .set_bounds(&app, &shell, &tab_id, bounds)
}

#[tauri::command]
fn sidebar_browser_nav_action(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    tab_id: String,
    action: String,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    let parsed = sidebar_webview::SidebarNavAction::parse(&action)?;
    shell.sidebar_browser.nav_action(&app, &tab_id, parsed)
}

#[tauri::command]
fn sidebar_browser_close(
    app: AppHandle,
    webview: tauri::Webview,
    shell: State<'_, Shell>,
    tab_id: String,
) -> Result<(), String> {
    require_live_web_window(&webview, &shell)?;
    shell.sidebar_browser.close(&app, &tab_id)
}

#[tauri::command]
async fn list_system_fonts(
    webview: tauri::Webview,
    shell: State<'_, Shell>,
) -> Result<Vec<String>, String> {
    require_live_web_window(&webview, &shell)?;
    tauri::async_runtime::spawn_blocking(system_fonts::list_system_font_families)
        .await
        .map_err(|error| format!("System font enumeration task failed: {error}"))?
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--extension-window")) {
        return extension_window::run();
    }
    let options = Options::from_env()?;
    let activation = if options.tray {
        Activation::Tray
    } else if options.onboarding {
        Activation::Onboarding
    } else if let Some(route) = &options.route {
        Activation::Route(route.clone())
    } else {
        Activation::Show
    };
    let (instance, activations) = match instance::claim(&options.data_dir, activation)? {
        Claim::Primary {
            instance,
            activations,
        } => (instance, activations),
        Claim::Forwarded => return Ok(()),
    };
    let launcher = Arc::new(Launcher::new(
        &std::env::current_exe()?,
        options.data_dir,
        options.explicit_data_dir,
    ));
    let zoom_controller = ZoomController::load(&launcher.data_dir);
    let initial_zoom_percent = zoom_controller.percent();
    let notifications_controller = NotificationController::load(&launcher.data_dir);
    let initial_notifications_record = notifications_controller.record();
    let boot_nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let boot_id = format!("{}-{boot_nanos}", std::process::id());
    let home_origin_nonce = random_home_origin_nonce();
    let zoom = Arc::new(Mutex::new(zoom_controller));
    let zoom_persist = Arc::new(Mutex::new(Some(initial_zoom_percent)));
    let notifications = Arc::new(Mutex::new(notifications_controller));
    let notifications_persist = Arc::new(Mutex::new(Some(initial_notifications_record)));
    #[cfg(target_os = "macos")]
    let mut drop_staging = {
        use std::os::unix::fs::PermissionsExt;
        tempfile::Builder::new()
            .prefix("codexhost-drop-")
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()
            .ok()
    };
    #[cfg(target_os = "macos")]
    let drop_path = drop_staging
        .as_ref()
        .and_then(|dir| std::ffi::CString::new(dir.path().as_os_str().as_encoded_bytes()).ok());
    let locale = sys_locale::get_locale().unwrap_or_else(|| "en".into());
    let (ensure_web, requests) = mpsc::channel();
    let onboarding = options.onboarding;
    let tray_only = options.tray;
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_notification::init());
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_web_content_process_terminate(handle_web_content_process_terminate);
    let app = builder
        .manage(instance)
        .manage(Shell {
            launcher: launcher.clone(),
            view: Mutex::new(View {
                page: if tray_only {
                    Page::Dormant
                } else if onboarding {
                    Page::Onboarding
                } else {
                    Page::Loading(Status::Starting, None)
                },
                idle: hibernate::IdleTimer::default(),
                wake_after_destroy: None,
                memory_draft: false,
                pending_notification: None,
                home_login: None,
                installed_home_origin: None,
                home_nav_seq: 0,
                active_origin: None,
                pending_switch: None,
                session_origins: HashMap::new(),
                recording_shortcut_windows: HashSet::new(),
                home_meta: None,
                pending_route: options.route,
                host_route_revision: 0,
                host_route_fallback: None,
                web_content_recovery: WebContentRecovery::new(),
            }),
            ensure_web,
            locale: locale.clone(),
            boot_id,
            home_origin_nonce,
            #[cfg(target_os = "macos")]
            drop_path,
            #[cfg(target_os = "macos")]
            occlusion_observer: Mutex::new(None),
            #[cfg(target_os = "macos")]
            traffic_lights_guard: Mutex::new(None),
            #[cfg(target_os = "macos")]
            session_traffic_lights_guards: Mutex::new(HashMap::new()),
            #[cfg(target_os = "macos")]
            navigation_failure_guard: Mutex::new(None),
            theme: Mutex::new(None),
            visibility: Mutex::new(WindowVisibility::new(true)),
            window_state: window_state::Store::load(&launcher.data_dir),
            zoom,
            zoom_op: tauri::async_runtime::Mutex::new(()),
            zoom_persist,
            session_window_op: tauri::async_runtime::Mutex::new(()),
            notifications,
            notifications_persist,
            downloads: Arc::new(download::DownloadManager::new()),
            sidebar_browser: Arc::new(sidebar_webview::SidebarBrowserManager::new()),
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            open_console,
            retry,
            choose_surface,
            ensure_web_access,
            open_web_browser,
            window_start_dragging,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_open_session,
            window_allow_foreground,
            window_set_theme,
            window_chrome_state,
            context_menu::show_page_menu,
            window_visibility_get,
            window_zoom_get,
            window_zoom_step,
            window_zoom_set,
            shortcut_recording_set,
            resolve_host_route_dispatch,
            host_switch_state,
            host_switch_navigate,
            host_switch_return_home,
            startup_diagnostic_report,
            window_set_memory_draft,
            notification_take_click,
            notification_get_state,
            notification_request_permission,
            notification_set_enabled,
            notification_set_mode,
            notification_set_badge_count,
            notification_send,
            notification_open_settings,
            download_start,
            download_cancel,
            download_reveal,
            codex_desktop_installed,
            open_codex_desktop,
            sidebar_browser_ensure,
            sidebar_browser_navigate,
            sidebar_browser_set_bounds,
            sidebar_browser_nav_action,
            sidebar_browser_close,
            list_system_fonts
        ])
        .on_window_event(|window, event| {
            if window.label() != MAIN {
                if matches!(event, WindowEvent::Focused(false))
                    && session_window::is_session_window_label(window.label())
                {
                    release_shortcut_recording_for_window(window.app_handle(), window.label());
                }
                if matches!(event, WindowEvent::Destroyed) {
                    let app = window.app_handle();
                    if session_window::is_session_window_label(window.label()) {
                        let shell = app.state::<Shell>();
                        shell
                            .view
                            .lock()
                            .unwrap()
                            .session_origins
                            .remove(window.label());
                        #[cfg(target_os = "macos")]
                        {
                            shell
                                .session_traffic_lights_guards
                                .lock()
                                .unwrap()
                                .remove(window.label());
                        }
                        context_menu::remove(app, window.label());
                        release_shortcut_recording_for_window(app, window.label());
                    }
                    #[cfg(target_os = "macos")]
                    if preview_window::is_preview_window_label(window.label())
                        || session_window::is_session_window_label(window.label())
                    {
                        let main_visible = app
                            .get_window(MAIN)
                            .is_some_and(|main| main.is_visible().unwrap_or(false));
                        if !main_visible
                            && !preview_window::has_other_preview_windows(app, window.label())
                            && !session_window::has_other_session_windows(app, window.label())
                        {
                            apply_dock_policy_while_hidden(app);
                        }
                    }
                }
                return;
            }
            if matches!(event, WindowEvent::Destroyed) {
                release_shortcut_recording_for_window(window.app_handle(), MAIN);
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    set_visible(window.app_handle(), false);
                }
                // Reconcile actual OS visibility/minimized state on resize or focus
                // changes. Unfocused visible windows (e.g. on a secondary display)
                // report visible=true and minimized=false, so they stay unpaused.
                WindowEvent::Resized(_) => {
                    refresh_window_hidden(window);
                    window.state::<Shell>().window_state.capture(window);
                }
                WindowEvent::Moved(_) => {
                    window.state::<Shell>().window_state.capture(window);
                }
                WindowEvent::Focused(true) => {
                    let visible = window.is_visible().unwrap_or(true);
                    let minimized = window.is_minimized().unwrap_or(false);
                    let occluded = window_is_occluded(window);
                    let hidden = compute_window_hidden_with_occlusion(visible, minimized, occluded);
                    sync_window_hidden_explicit(window.app_handle(), hidden);
                    if hidden {
                        let app = window.app_handle().clone();
                        let generation = {
                            let shell = app.state::<Shell>();
                            let mut visibility = shell.visibility.lock().unwrap();
                            visibility.begin_reconcile()
                        };
                        let tick_app = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            reconcile_window_hidden(&tick_app, generation);
                        });
                    }
                }
                WindowEvent::Focused(false) => {
                    // Defer reading OS state until the event loop settles: during
                    // minimize transitions (both `window_minimize` and native macOS
                    // miniaturize), `Focused(false)` can arrive before `is_minimized()`
                    // flips to true. Secondary-display unfocus keeps visible=true and
                    // minimized=false across every check, so it never pauses.
                    schedule_window_hidden_refresh(window.app_handle());
                }
                WindowEvent::Destroyed => {
                    if let Some(shell) = window.app_handle().try_state::<Shell>() {
                        #[cfg(target_os = "macos")]
                        {
                            *shell.occlusion_observer.lock().unwrap() = None;
                            *shell.traffic_lights_guard.lock().unwrap() = None;
                            *shell.navigation_failure_guard.lock().unwrap() = None;
                        }
                        shell.sidebar_browser.close_all(window.app_handle());
                        let wake = {
                            let mut view = shell.view.lock().unwrap();
                            view.memory_draft = false;
                            view.installed_home_origin = None;
                            view.pending_switch = None;
                            view.wake_after_destroy.take()
                        };
                        if let Some(wake) = wake {
                            let app = window.app_handle().clone();
                            tauri::async_runtime::spawn(async move {
                                let handle = app.clone();
                                let _ = app.run_on_main_thread(move || match wake {
                                    Activation::Onboarding => show_onboarding(&handle),
                                    _ => show_main(&handle, None),
                                });
                            });
                        }
                    }
                }
                _ => (),
            }
        })
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                apply_macos_dock_icon();
            }
            let app_handle = app.handle().clone();
            if !tray_only {
                let path = if onboarding { ONBOARDING } else { LOADING };
                create_main_window(&app_handle, path)?;
            }
            notifications::ensure_windows_aumid();
            notifications::install_action_handler(&app_handle);
            tray::install(&app_handle, &locale)?;
            #[cfg(target_os = "macos")]
            menu::install(&app_handle, &locale)?;
            let ready = ShellReady::publish(&launcher.data_dir)?;
            app.manage(ready);
            let worker_app = app_handle.clone();
            std::thread::Builder::new()
                .name("web-service-watch".into())
                .spawn(move || {
                    readiness::watch(&launcher, requests, |event| {
                        let app = worker_app.clone();
                        let _ = worker_app.run_on_main_thread(move || web_event(&app, event));
                    });
                })?;
            if !tray_only {
                show_main(&app_handle, None);
                if !onboarding {
                    begin_web(&app_handle, false);
                }
            }
            #[cfg(target_os = "macos")]
            open_url::finish_setup(&app_handle);
            Ok(())
        })
        .build(tauri::generate_context!())?;
    let activation_app = app.handle().clone();
    std::thread::Builder::new()
        .name("instance-activations".into())
        .spawn(move || {
            while let Ok(activation) = activations.recv() {
                if matches!(activation, Activation::Tray) {
                    continue;
                }
                let handle = activation_app.clone();
                let delivered = activation_app.run_on_main_thread(move || match activation {
                    Activation::Onboarding => relaunch_onboarding(&handle),
                    Activation::Show => show_main(&handle, None),
                    Activation::Route(route) => show_main(&handle, Some(&route)),
                    Activation::Tray => (),
                });
                if delivered.is_err() {
                    eprintln!("CodexHost: could not deliver a desktop window activation");
                    break;
                }
            }
        })?;
    app.run(move |app, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            let shell = app.state::<Shell>();
            let mut view = shell.view.lock().unwrap();
            if view
                .page
                .keep_shell_alive(code, shell.launcher.is_stopping())
            {
                api.prevent_exit();
            } else {
                view.idle.cancel();
            }
        }
        RunEvent::Exit => {
            #[cfg(target_os = "macos")]
            drop(drop_staging.take());
            if let Some(shell) = app.try_state::<Shell>() {
                #[cfg(target_os = "macos")]
                {
                    *shell.occlusion_observer.lock().unwrap() = None;
                    *shell.traffic_lights_guard.lock().unwrap() = None;
                    shell.session_traffic_lights_guards.lock().unwrap().clear();
                    *shell.navigation_failure_guard.lock().unwrap() = None;
                }
                shell.view.lock().unwrap().idle.cancel();
                shell.sidebar_browser.close_all(app);
                shell.window_state.flush();
                // Flush any queued or in-flight zoom update before exiting (no-op if unchanged).
                persist_latest_zoom(&shell.zoom, &shell.zoom_persist, &shell.launcher.data_dir);
                persist_latest_notifications(
                    &shell.notifications,
                    &shell.notifications_persist,
                    &shell.launcher.data_dir,
                );
                notifications::set_badge_count(app, 0);
                shell
                    .notifications
                    .lock()
                    .unwrap()
                    .release_background_activity();
            }
            if let Some(ready) = app.try_state::<ShellReady>() {
                ready.remove_if_owned();
            }
            if let Some(instance) = app.try_state::<PrimaryInstance>() {
                instance.shutdown();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main(app, None),
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            for url in &urls {
                open_url::receive(app, url);
            }
        }
        _ => (),
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet};

    use tauri::webview::{PermissionKind, PermissionResponse};
    use url::Url;

    use super::{
        Navigation, ONBOARDING, Page, Status, allow_navigation, authorize_active_web_command,
        authorize_web_command, authorize_window_chrome_command, desktop_shell_user_agent, embedded,
        main_page_recovery_url, parse_window_theme, permission_response,
    };
    use crate::navigation::LOADING;

    #[test]
    fn declares_startup_diagnostics_for_the_main_web_window() {
        let capabilities: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/startup-diagnostics.json")).unwrap();
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();

        assert_eq!(capabilities["webviews"], serde_json::json!([crate::MAIN]));
        assert_eq!(
            capabilities["permissions"],
            serde_json::json!(["allow-startup-diagnostic-report"])
        );
        assert_eq!(capabilities["local"], serde_json::json!(false));
        assert_eq!(
            capabilities["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:*/*", "http://localhost:*/*"])
        );
        assert!(
            config["app"]["security"]["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item == "startup-diagnostics"),
            "tauri.conf.json must enable the startup-diagnostics capability"
        );
        assert!(
            include_str!("../build.rs").contains("\"startup_diagnostic_report\""),
            "the command must be listed for the generated permission"
        );
    }

    #[test]
    fn declares_system_fonts_for_the_main_web_window_only() {
        let capabilities: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/system-fonts.json")).unwrap();
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();

        assert_eq!(capabilities["webviews"], serde_json::json!([crate::MAIN]));
        assert_eq!(
            capabilities["permissions"],
            serde_json::json!(["allow-list-system-fonts"])
        );
        assert_eq!(capabilities["local"], serde_json::json!(false));
        assert_eq!(
            capabilities["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:*/*", "http://localhost:*/*"])
        );
        assert!(
            config["app"]["security"]["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item == "system-fonts"),
            "tauri.conf.json must enable the system-fonts capability"
        );
        assert!(
            include_str!("../build.rs").contains("\"list_system_fonts\""),
            "list_system_fonts must be listed for the generated permission"
        );
    }

    #[test]
    fn declares_window_chrome_for_loopback_and_remote_origins_with_ports() {
        let capabilities: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/window-chrome.json")).unwrap();
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();

        assert_eq!(capabilities["webviews"], serde_json::json!([crate::MAIN]));
        assert_eq!(capabilities["local"], serde_json::json!(true));
        let urls: Vec<tauri::utils::acl::RemoteUrlPattern> =
            serde_json::from_value::<Vec<String>>(capabilities["remote"]["urls"].clone())
                .unwrap()
                .into_iter()
                .map(|pattern| pattern.parse().unwrap())
                .collect();
        for origin in [
            "http://127.0.0.1:4400/",
            "http://localhost:4400/",
            "http://peer.example/",
            "https://peer.example/",
            "https://peer.example:8443/",
        ] {
            let parsed = Url::parse(origin).unwrap();
            assert!(
                urls.iter().any(|pattern| pattern.test(&parsed)),
                "window-chrome remote.urls must match {origin}"
            );
        }
        assert!(
            config["app"]["security"]["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item == "window-chrome"),
            "tauri.conf.json must enable the window-chrome capability"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keeps_the_dock_icon_for_badge_modes_while_the_main_window_is_hidden() {
        use crate::notifications::{
            NotificationController, NotificationMode, NotificationPermission,
        };

        fn policy(controller: &NotificationController) -> bool {
            matches!(
                super::dock_policy_while_hidden(controller.badge_enabled()),
                tauri::ActivationPolicy::Regular
            )
        }

        let dir = tempfile::tempdir().unwrap();
        let mut controller = NotificationController::load(dir.path());
        for mode in [
            NotificationMode::Badge,
            NotificationMode::Both,
            NotificationMode::Banner,
        ] {
            controller.set_enabled(true, NotificationPermission::Granted);
            controller.set_mode(mode);
            assert_eq!(
                policy(&controller),
                mode != NotificationMode::Banner,
                "{mode:?} enabled"
            );
            controller.set_enabled(false, NotificationPermission::Granted);
            assert!(!policy(&controller), "{mode:?} disabled");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn dock_policy_follows_the_mode_only_while_hidden_without_preview_windows() {
        use super::dock_policy_follows_notification_mode as follows;

        for (main_hidden, preview_open, expected) in [
            (true, false, true),
            (true, true, false),
            (false, false, false),
            (false, true, false),
        ] {
            assert_eq!(follows(main_hidden, preview_open), expected);
        }
    }

    #[test]
    fn hides_the_dock_icon_only_at_startup_and_through_the_badge_aware_policy() {
        let source = include_str!("lib.rs");
        let prod_source = source
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("production section of lib.rs");
        assert_eq!(
            prod_source.matches("ActivationPolicy::Accessory").count(),
            2,
            "the Dock icon may be hidden only at startup and by dock_policy_while_hidden, which keeps it for badge modes"
        );
    }

    #[test]
    fn declares_host_navigation_for_loopback_origins_including_ipv6() {
        use std::str::FromStr;
        use tauri::utils::acl::RemoteUrlPattern;

        let capabilities: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/host-navigation.json")).unwrap();
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();

        assert_eq!(capabilities["webviews"], serde_json::json!([crate::MAIN]));
        assert_eq!(
            capabilities["permissions"],
            serde_json::json!(["allow-resolve-host-route-dispatch"])
        );
        assert_eq!(capabilities["local"], serde_json::json!(false));
        let patterns: Vec<RemoteUrlPattern> = capabilities["remote"]["urls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|url| RemoteUrlPattern::from_str(url.as_str().unwrap()).unwrap())
            .collect();
        for allowed in [
            "http://127.0.0.1:4400/",
            "http://localhost:4400/",
            "http://[::1]:4400/",
            "http://[::1]:4400/index.html?session=fixture",
            "http://[0:0:0:0:0:0:0:1]:4400/",
        ] {
            let url = Url::parse(allowed).unwrap();
            assert!(
                patterns.iter().any(|pattern| pattern.test(&url)),
                "host-navigation must authorize {allowed}"
            );
        }
        for denied in [
            "https://[::1]:4400/",
            "http://[::2]:4400/",
            "http://127.0.0.2:4400/",
            "http://evil.example:4400/",
        ] {
            let url = Url::parse(denied).unwrap();
            assert!(
                !patterns.iter().any(|pattern| pattern.test(&url)),
                "host-navigation must not authorize {denied}"
            );
        }
        assert!(
            config["app"]["security"]["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item == "host-navigation"),
            "tauri.conf.json must enable the host-navigation capability"
        );
        assert!(
            include_str!("../build.rs").contains("\"resolve_host_route_dispatch\""),
            "resolve_host_route_dispatch must be listed for the generated permission"
        );
    }

    #[test]
    fn desktop_shell_user_agent_keeps_platform_and_shell_token() {
        let ua = desktop_shell_user_agent();
        assert!(ua.contains(&format!("CodexHostShell/{}", env!("CARGO_PKG_VERSION"))));
        #[cfg(target_os = "macos")]
        assert!(ua.contains("Macintosh"));
        #[cfg(target_os = "windows")]
        {
            assert!(ua.contains("Windows NT"));
            let version = tauri::webview_version().expect("WebView2 runtime");
            let major = version.split('.').next().unwrap().parse::<u32>().unwrap();
            assert!(ua.contains(&format!(" Chrome/{major}.0.0.0 Safari/537.36 ")));
        }
        #[cfg(target_os = "linux")]
        assert!(ua.contains("Linux"));
    }

    #[test]
    fn declares_windows_foreground_handoff_only_for_local_loopback_web_ui() {
        use std::str::FromStr;
        use tauri::utils::acl::RemoteUrlPattern;

        let capabilities: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/window-foreground.json")).unwrap();
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();

        assert_eq!(capabilities["webviews"], serde_json::json!([crate::MAIN]));
        assert_eq!(
            capabilities["permissions"],
            serde_json::json!(["allow-window-allow-foreground"])
        );
        assert_eq!(capabilities["local"], serde_json::json!(false));
        let patterns: Vec<RemoteUrlPattern> = capabilities["remote"]["urls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|url| RemoteUrlPattern::from_str(url.as_str().unwrap()).unwrap())
            .collect();
        for allowed in [
            "http://127.0.0.1:4400/",
            "http://localhost:4400/",
            "http://[::1]:4400/",
        ] {
            let url = Url::parse(allowed).unwrap();
            assert!(
                patterns.iter().any(|pattern| pattern.test(&url)),
                "window-foreground must authorize {allowed}"
            );
        }
        for denied in [
            "https://peer.example/",
            "http://peer.example:4400/",
            "http://evil.example:4400/",
        ] {
            let url = Url::parse(denied).unwrap();
            assert!(
                !patterns.iter().any(|pattern| pattern.test(&url)),
                "window-foreground must not authorize {denied}"
            );
        }
        assert!(
            config["app"]["security"]["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item == "window-foreground"),
            "tauri.conf.json must enable the window-foreground capability"
        );
        assert!(
            include_str!("../build.rs").contains("\"window_allow_foreground\""),
            "window_allow_foreground must be listed for the generated permission"
        );
        let init_script = include_str!("init_script.js");
        assert!(
            init_script.contains("allowForeground: () => invoke(\"window_allow_foreground\")")
                && init_script.contains("setWindowsBridge(true);"),
            "init_script.js must expose allowForeground on window.__codexhostWindows for local Web UI"
        );
        assert!(
            init_script.contains("setWindowsBridge(false);"),
            "init_script.js must strip allowForeground from window.__codexhostWindows on remote origin transitions"
        );
    }

    #[test]
    fn parses_supported_window_themes() {
        assert_eq!(parse_window_theme("light"), Ok(Some(tauri::Theme::Light)));
        assert_eq!(parse_window_theme("dark"), Ok(Some(tauri::Theme::Dark)));
        assert_eq!(parse_window_theme("system"), Ok(None));
        assert!(parse_window_theme("auto").is_err());
    }

    #[test]
    fn onboarding_and_dormant_ignore_background_web_events() {
        assert!(!Page::Onboarding.accepts_web_events());
        assert!(!Page::Dormant.accepts_web_events());
        assert!(Page::Loading(Status::Starting, None).accepts_web_events());
        assert!(Page::Loading(Status::Reconnecting, None).accepts_web_events());
        assert!(Page::Loading(Status::Error, Some("err".into())).accepts_web_events());
        assert!(Page::Web.accepts_web_events());
    }

    #[test]
    fn only_automatic_exit_after_hibernation_keeps_the_shell_alive() {
        assert!(Page::Hibernated.keep_shell_alive(None, false));
        assert!(!Page::Hibernated.keep_shell_alive(Some(0), false));
        assert!(!Page::Hibernated.keep_shell_alive(None, true));
        assert!(!Page::Web.keep_shell_alive(None, false));
        assert!(!Page::Dormant.keep_shell_alive(None, false));
    }

    #[test]
    fn relaunch_keeps_every_page_except_a_dormant_window() {
        assert!(Page::Dormant.relaunch_shows_chooser());
        for page in [
            Page::Onboarding,
            Page::Web,
            Page::Loading(Status::Starting, None),
            Page::Loading(Status::Reconnecting, None),
            Page::Loading(Status::Error, Some("err".into())),
        ] {
            assert!(!page.relaunch_shows_chooser());
        }
    }

    #[test]
    fn grants_microphone_permission_only_for_live_web_page() {
        assert_eq!(
            permission_response(&Page::Web, PermissionKind::Microphone),
            PermissionResponse::Allow
        );
        assert_eq!(
            permission_response(&Page::Onboarding, PermissionKind::Microphone),
            PermissionResponse::Default
        );
        assert_eq!(
            permission_response(
                &Page::Loading(Status::Starting, None),
                PermissionKind::Microphone
            ),
            PermissionResponse::Default
        );
        assert_eq!(
            permission_response(&Page::Web, PermissionKind::Camera),
            PermissionResponse::Default
        );
    }

    #[test]
    fn notification_click_survives_recreation_until_the_live_main_document_takes_it_once() {
        let login = Url::parse("http://127.0.0.1:4400/?token=secret").unwrap();
        let target = super::notifications::NotificationClickPayload {
            session_id: Some("session-1".into()),
            room_id: Some("room-1".into()),
        };
        let mut view = super::View {
            page: Page::Hibernated,
            idle: Default::default(),
            wake_after_destroy: Some(super::Activation::Show),
            memory_draft: false,
            pending_notification: Some(target.clone()),
            home_login: Some(login.clone()),
            installed_home_origin: None,
            home_nav_seq: 0,
            active_origin: None,
            pending_switch: None,
            session_origins: HashMap::new(),
            recording_shortcut_windows: HashSet::new(),
            home_meta: None,
            pending_route: None,
            host_route_revision: 0,
            host_route_fallback: None,
            web_content_recovery: Default::default(),
        };
        assert!(view.take_notification_click(super::MAIN, &login).is_err());
        view.wake_after_destroy = None;
        view.page = Page::Loading(Status::Starting, None);
        assert!(view.take_notification_click(super::MAIN, &login).is_err());
        view.page = Page::Web;
        assert!(view.take_notification_click("preview-1", &login).is_err());
        assert!(
            view.take_notification_click(super::MAIN, &embedded(LOADING))
                .is_err()
        );
        let other = Url::parse("http://127.0.0.1:4401/").unwrap();
        assert!(view.take_notification_click(super::MAIN, &other).is_err());
        assert_eq!(
            view.take_notification_click(super::MAIN, &login),
            Ok(Some(target))
        );
        assert_eq!(view.take_notification_click(super::MAIN, &login), Ok(None));
    }

    #[test]
    fn authorizes_notification_commands_only_on_live_web_origin() {
        let login = Url::parse("http://127.0.0.1:4400/?token=secret").unwrap();
        let same_origin = Url::parse("http://127.0.0.1:4400/session/1").unwrap();
        let other_port = Url::parse("http://127.0.0.1:4401/").unwrap();
        let localhost = Url::parse("http://localhost:4400/").unwrap();
        let embedded_page = Url::parse("tauri://localhost/loading.html").unwrap();
        let with_userinfo = Url::parse("http://user@127.0.0.1:4400/").unwrap();
        let same_origin_blob =
            Url::parse("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee").unwrap();
        let same_origin_media =
            Url::parse("http://127.0.0.1:4400/api/file?path=%2Ftmp%2Fpreview.png").unwrap();

        assert!(authorize_web_command(&Page::Web, Some(&login), &same_origin).is_ok());
        assert!(authorize_web_command(&Page::Onboarding, Some(&login), &same_origin).is_err());
        assert!(authorize_web_command(&Page::Dormant, Some(&login), &same_origin).is_err());
        assert!(
            authorize_web_command(
                &Page::Loading(Status::Starting, None),
                Some(&login),
                &same_origin
            )
            .is_err()
        );
        assert!(authorize_web_command(&Page::Web, None, &same_origin).is_err());
        assert!(authorize_web_command(&Page::Web, Some(&login), &other_port).is_err());
        assert!(authorize_web_command(&Page::Web, Some(&login), &localhost).is_err());
        assert!(authorize_web_command(&Page::Web, Some(&login), &embedded_page).is_err());
        assert!(authorize_web_command(&Page::Web, Some(&login), &with_userinfo).is_err());
        assert!(authorize_web_command(&Page::Web, Some(&login), &same_origin_blob).is_err());
        assert!(authorize_web_command(&Page::Web, Some(&login), &same_origin_media).is_err());
    }

    #[test]
    fn allows_embedded_navigation_only_for_matching_shell_page() {
        let login = Url::parse("http://127.0.0.1:4400/?token=secret").unwrap();
        let spa = Url::parse("http://127.0.0.1:4400/?session=abc").unwrap();
        let onboarding = embedded(ONBOARDING);
        let loading = embedded(LOADING);

        assert_eq!(
            allow_navigation(&Page::Onboarding, None, None, None, &onboarding),
            Navigation::Embedded
        );
        assert_eq!(
            allow_navigation(&Page::Onboarding, None, None, None, &loading),
            Navigation::Block
        );
        assert_eq!(
            allow_navigation(
                &Page::Loading(Status::Starting, None),
                None,
                None,
                None,
                &loading
            ),
            Navigation::Embedded
        );
        assert_eq!(
            allow_navigation(
                &Page::Loading(Status::Starting, None),
                None,
                None,
                None,
                &onboarding
            ),
            Navigation::Block
        );
        assert_eq!(
            allow_navigation(&Page::Web, Some(&login), None, None, &spa),
            Navigation::Web
        );
        assert_eq!(
            allow_navigation(&Page::Web, Some(&login), None, None, &onboarding),
            Navigation::Block
        );
        assert_eq!(
            allow_navigation(&Page::Web, Some(&login), None, None, &loading),
            Navigation::Block
        );
        assert_eq!(
            allow_navigation(&Page::Dormant, Some(&login), None, None, &onboarding),
            Navigation::Block
        );
        assert_eq!(
            allow_navigation(
                &Page::Dormant,
                Some(&login),
                None,
                None,
                &Url::parse("about:blank").unwrap()
            ),
            Navigation::Embedded
        );
        assert_eq!(
            allow_navigation(
                &Page::Web,
                Some(&login),
                None,
                None,
                &Url::parse("about:blank").unwrap()
            ),
            Navigation::Block
        );
    }

    #[test]
    fn enforces_active_origin_for_remote_chrome_and_blocks_privileged_home_commands() {
        let home = Url::parse("http://127.0.0.1:4400/?token=home-secret").unwrap();
        let remote = Url::parse("https://peer.example.com/").unwrap();
        let ssh_tunnel = Url::parse("http://127.0.0.1:54321/").unwrap();
        let unregistered = Url::parse("https://untrusted.example.com/").unwrap();
        let wrong_port = Url::parse("http://127.0.0.1:54322/").unwrap();

        // Registered remote origin can call minimal window-chrome and host-switch commands...
        assert!(
            authorize_active_web_command(&Page::Web, Some(&home), Some(&remote), &remote).is_ok()
        );
        assert!(
            authorize_window_chrome_command(&Page::Web, Some(&home), Some(&remote), &remote)
                .is_ok()
        );
        // ...but NEVER privileged local-only commands (downloads/notifications/sidebar-browser).
        assert!(authorize_web_command(&Page::Web, Some(&home), &remote).is_err());

        // Registered SSH loopback tunnel origin can call active/chrome commands...
        assert!(
            authorize_active_web_command(&Page::Web, Some(&home), Some(&ssh_tunnel), &ssh_tunnel)
                .is_ok()
        );
        assert!(
            authorize_window_chrome_command(
                &Page::Web,
                Some(&home),
                Some(&ssh_tunnel),
                &ssh_tunnel
            )
            .is_ok()
        );
        // ...but still cannot call privileged home commands, and other loopback ports are rejected.
        assert!(authorize_web_command(&Page::Web, Some(&home), &ssh_tunnel).is_err());
        assert!(
            authorize_active_web_command(&Page::Web, Some(&home), Some(&ssh_tunnel), &wrong_port)
                .is_err()
        );

        // Unregistered origins are rejected everywhere.
        assert!(
            authorize_active_web_command(&Page::Web, Some(&home), Some(&remote), &unregistered)
                .is_err()
        );
        assert!(
            authorize_window_chrome_command(&Page::Web, Some(&home), Some(&remote), &unregistered)
                .is_err()
        );
        assert!(authorize_window_chrome_command(&Page::Web, Some(&home), None, &remote).is_err());
        assert_eq!(
            allow_navigation(&Page::Web, Some(&home), Some(&remote), None, &unregistered),
            Navigation::Browser
        );
        assert_eq!(
            allow_navigation(&Page::Web, Some(&home), Some(&remote), None, &remote),
            Navigation::Web
        );
        assert_eq!(
            allow_navigation(
                &Page::Web,
                Some(&home),
                Some(&ssh_tunnel),
                None,
                &ssh_tunnel
            ),
            Navigation::Web
        );
        assert_eq!(
            allow_navigation(
                &Page::Web,
                Some(&home),
                Some(&ssh_tunnel),
                None,
                &wrong_port
            ),
            Navigation::Browser
        );
    }

    #[test]
    fn promotes_pending_origin_only_on_commit_and_preserves_current_authorization_on_failure() {
        let home = Url::parse("http://127.0.0.1:4400/?token=home-secret").unwrap();
        let home_origin = Url::parse("http://127.0.0.1:4400/").unwrap();
        let remote_b = Url::parse("https://peer-b.example.com/").unwrap();
        let remote_c = Url::parse("https://peer-c.example.com/").unwrap();
        let remote_c_token = Url::parse("https://peer-c.example.com/#token=secret").unwrap();
        let remote_c_media = Url::parse("https://peer-c.example.com/api/file?path=x.png").unwrap();
        let mut view = super::View {
            page: Page::Web,
            idle: Default::default(),
            wake_after_destroy: None,
            memory_draft: false,
            pending_notification: None,
            home_login: Some(home.clone()),
            installed_home_origin: None,
            home_nav_seq: 0,
            active_origin: None,
            pending_switch: Some(super::PendingHostSwitch {
                origin: remote_b.clone(),
                is_home: false,
            }),
            session_origins: HashMap::new(),
            recording_shortcut_windows: HashSet::new(),
            home_meta: None,
            pending_route: None,
            host_route_revision: 0,
            host_route_fallback: None,
            web_content_recovery: Default::default(),
        };

        // Pending target is allowed through `on_navigation` (document only), NOT IPC before commit.
        assert_eq!(
            allow_navigation(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                view.pending_origin(),
                &remote_b
            ),
            Navigation::Web
        );
        assert!(
            authorize_active_web_command(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                &home_origin
            )
            .is_ok()
        );
        assert!(
            authorize_active_web_command(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                &remote_b
            )
            .is_err()
        );

        // Provisional failure rolls back pending_switch without affecting Home authorization.
        assert!(!view.rollback_pending_switch(Some(&remote_c)));
        assert!(view.pending_origin().is_some());
        assert!(view.rollback_pending_switch(Some(&remote_b)));
        assert!(view.pending_origin().is_none());
        assert!(view.active_origin.is_none());
        assert_eq!(
            allow_navigation(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                view.pending_origin(),
                &remote_b
            ),
            Navigation::Browser
        );

        // Committing a pending remote switch promotes it to active_origin.
        view.pending_switch = Some(super::PendingHostSwitch {
            origin: remote_b.clone(),
            is_home: false,
        });
        view.commit_page_load_origin(&remote_b);
        assert_eq!(view.active_origin.as_ref(), Some(&remote_b));
        assert!(view.pending_switch.is_none());
        assert!(
            authorize_active_web_command(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                &remote_b
            )
            .is_ok()
        );

        // Switching from Remote B -> Remote C keeps Remote B authorized until C commits.
        view.pending_switch = Some(super::PendingHostSwitch {
            origin: remote_c.clone(),
            is_home: false,
        });
        assert_eq!(
            allow_navigation(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                view.pending_origin(),
                &remote_c_token
            ),
            Navigation::Web
        );
        assert_eq!(
            allow_navigation(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                view.pending_origin(),
                &remote_c_media
            ),
            Navigation::Browser
        );
        assert!(
            authorize_active_web_command(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                &remote_b
            )
            .is_ok()
        );
        assert!(
            authorize_active_web_command(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                &remote_c
            )
            .is_err()
        );

        // If switching to C fails, Remote B keeps active_origin and full window-chrome access.
        assert!(view.rollback_pending_switch(Some(&remote_c_token)));
        assert_eq!(view.active_origin.as_ref(), Some(&remote_b));
        assert!(
            authorize_window_chrome_command(
                &view.page,
                view.home_login.as_ref(),
                view.active_origin.as_ref(),
                &remote_b
            )
            .is_ok()
        );

        // Switching from Remote B -> Home clears active_origin only when Home commits.
        view.pending_switch = Some(super::PendingHostSwitch {
            origin: home_origin.clone(),
            is_home: true,
        });
        assert_eq!(view.active_origin.as_ref(), Some(&remote_b));
        view.commit_page_load_origin(&home);
        assert!(view.active_origin.is_none());
        assert!(view.pending_switch.is_none());
    }

    #[test]
    fn sanitizes_host_switch_failure_reason_and_builds_event_script() {
        assert_eq!(
            super::sanitize_host_switch_failure_reason("Could not connect to the server."),
            "Could not connect to the server."
        );
        assert_eq!(
            super::sanitize_host_switch_failure_reason(
                "Failed loading https://peer.example.com:8443/?token=top-secret#token=abc"
            ),
            "Failed loading https://peer.example.com:8443"
        );
        assert_eq!(
            super::sanitize_host_switch_failure_reason("   \n\t  "),
            "Navigation failed"
        );
        let script = super::host_switch_failed_script("Connection refused").unwrap();
        assert!(script.contains("codexhost:host-switch-failed"));
        assert!(script.contains("\"Connection refused\""));
    }

    #[test]
    fn skips_deferred_home_navigation_if_window_left_home_before_sync_completed() {
        let home = Url::parse("http://127.0.0.1:4400/?token=home-secret").unwrap();
        let next_home = Url::parse("http://127.0.0.1:4401/?token=new-secret").unwrap();

        assert!(super::should_navigate_home_after_sync(
            false,
            &Page::Web,
            Some(&home),
            false,
            &home,
            1,
            1
        ));
        assert!(!super::should_navigate_home_after_sync(
            false,
            &Page::Web,
            Some(&home),
            true,
            &home,
            1,
            1
        ));
        assert!(!super::should_navigate_home_after_sync(
            false,
            &Page::Web,
            Some(&home),
            false,
            &home,
            1,
            2
        ));
        assert!(!super::should_navigate_home_after_sync(
            true,
            &Page::Web,
            Some(&home),
            false,
            &home,
            1,
            1
        ));
        assert!(!super::should_navigate_home_after_sync(
            false,
            &Page::Loading(Status::Reconnecting, None),
            Some(&home),
            false,
            &home,
            1,
            1
        ));
        assert!(!super::should_navigate_home_after_sync(
            false,
            &Page::Web,
            Some(&next_home),
            false,
            &home,
            1,
            1
        ));
    }

    #[test]
    fn restores_main_window_if_top_level_frame_lands_on_bare_preview_resource() {
        let login = Url::parse("http://127.0.0.1:4400/?token=secret").unwrap();
        let spa = Url::parse("http://127.0.0.1:4400/?session=abc").unwrap();
        let blob =
            Url::parse("blob:http://127.0.0.1:4400/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee").unwrap();
        let api_image =
            Url::parse("http://127.0.0.1:4400/api/file?path=%2Ftmp%2Fdemo.png").unwrap();
        let onboarding = embedded(ONBOARDING);
        let loading = embedded(LOADING);

        assert_eq!(
            main_page_recovery_url(&Page::Web, Some(&login), None, &spa),
            None
        );
        assert_eq!(
            main_page_recovery_url(&Page::Web, Some(&login), None, &blob),
            Some(login.clone())
        );
        assert_eq!(
            main_page_recovery_url(&Page::Web, Some(&login), None, &api_image),
            Some(login.clone())
        );
        assert_eq!(
            main_page_recovery_url(&Page::Web, Some(&login), None, &onboarding),
            Some(login.clone())
        );
        assert_eq!(
            main_page_recovery_url(&Page::Web, Some(&login), None, &loading),
            Some(login.clone())
        );
        assert_eq!(
            main_page_recovery_url(&Page::Onboarding, Some(&login), None, &blob),
            None
        );
        assert_eq!(
            main_page_recovery_url(&Page::Onboarding, Some(&login), None, &onboarding),
            None
        );
    }

    #[test]
    fn declares_session_window_chrome_capability_in_tauri_config() {
        let capabilities: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/session-window-chrome.json"))
                .unwrap();
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();

        assert_eq!(capabilities["identifier"], "session-window-chrome");
        assert_eq!(capabilities["webviews"], serde_json::json!(["session-*"]));
        let registered = config["app"]["security"]["capabilities"]
            .as_array()
            .expect("app.security.capabilities array");
        assert!(
            registered
                .iter()
                .any(|entry| entry.as_str() == Some("session-window-chrome")),
            "session-window-chrome must be registered in tauri.conf.json"
        );
    }

    #[test]
    fn session_window_retains_its_own_origin_when_main_switches_or_returns_home() {
        let local = Url::parse("http://127.0.0.1:4400/").unwrap();
        let remote = Url::parse("https://remote.example.test:4443/").unwrap();
        let mut view = super::View {
            page: Page::Web,
            idle: Default::default(),
            wake_after_destroy: None,
            memory_draft: false,
            pending_notification: None,
            home_login: Some(local.clone()),
            installed_home_origin: None,
            home_nav_seq: 0,
            active_origin: Some(remote.clone()),
            pending_switch: None,
            session_origins: HashMap::from([("session-1".to_string(), remote.clone())]),
            recording_shortcut_windows: HashSet::new(),
            home_meta: None,
            pending_route: None,
            host_route_revision: 0,
            host_route_fallback: None,
            web_content_recovery: Default::default(),
        };

        assert_eq!(view.origin_for_window(super::MAIN), Some(&remote));
        assert_eq!(view.origin_for_window("session-1"), Some(&remote));

        // Main window switches back to home (clears active_origin); session-1 keeps its remote origin.
        view.active_origin = None;
        assert_eq!(view.origin_for_window(super::MAIN), None);
        assert_eq!(view.origin_for_window("session-1"), Some(&remote));
        assert!(
            authorize_active_web_command(
                &view.page,
                view.home_login.as_ref(),
                view.origin_for_window("session-1"),
                &remote,
            )
            .is_ok()
        );
        assert!(
            authorize_window_chrome_command(
                &view.page,
                view.home_login.as_ref(),
                view.origin_for_window("session-1"),
                &remote,
            )
            .is_ok()
        );
        assert_eq!(
            allow_navigation(
                &view.page,
                view.home_login.as_ref(),
                view.origin_for_window("session-1"),
                None,
                &remote,
            ),
            Navigation::Web
        );

        // A session opened on home keeps its own pinned origin even if main switches to another remote.
        let other_remote = Url::parse("https://other.example.test:4443/").unwrap();
        view.session_origins
            .insert("session-2".to_string(), local.clone());
        view.active_origin = Some(other_remote.clone());
        assert_eq!(view.origin_for_window("session-2"), Some(&local));
        assert_eq!(view.origin_for_window("session-1"), Some(&remote));
        assert_eq!(view.origin_for_window(super::MAIN), Some(&other_remote));

        // Main window entering Loading/Error must not block already-open session windows.
        view.page = Page::Loading(Status::Reconnecting, None);
        assert!(matches!(
            view.page_for_window(super::MAIN),
            Page::Loading(_, _)
        ));
        assert!(matches!(view.page_for_window("session-1"), Page::Web));
        assert!(
            authorize_active_web_command(
                view.page_for_window("session-1"),
                view.home_login.as_ref(),
                view.origin_for_window("session-1"),
                &remote,
            )
            .is_ok()
        );
        assert!(
            authorize_window_chrome_command(
                view.page_for_window("session-1"),
                view.home_login.as_ref(),
                view.origin_for_window("session-1"),
                &remote,
            )
            .is_ok()
        );
        assert_eq!(
            allow_navigation(
                view.page_for_window("session-1"),
                view.home_login.as_ref(),
                view.origin_for_window("session-1"),
                None,
                &remote,
            ),
            Navigation::Web
        );
    }
}
