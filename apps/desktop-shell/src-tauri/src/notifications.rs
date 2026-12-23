use std::collections::VecDeque;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
#[cfg(not(target_os = "macos"))]
use tauri_plugin_notification::{NotificationExt, PermissionState};

pub(crate) const NOTIFICATIONS_FILE: &str = "desktop-shell-notifications-v1.json";
#[cfg(target_os = "windows")]
pub(crate) const APP_USER_MODEL_ID: &str = "com.codexhost.shell";

const MAX_TITLE_CHARS: usize = 200;
const MAX_BODY_CHARS: usize = 500;
const MAX_TAG_CHARS: usize = 512;
const MAX_SESSION_ID_CHARS: usize = 512;
const MAX_ROOM_ID_CHARS: usize = 512;
const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(5);
const RATE_LIMIT_MAX_SENDS: usize = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum NotificationPermission {
    Granted,
    Denied,
    Prompt,
    #[allow(dead_code)]
    Unsupported,
}

/// How the shell reminds the user once notifications are enabled. Unknown persisted
/// values deserialize as `Banner` so a downgrade or a hand-edited record never turns
/// notifications off.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum NotificationMode {
    Badge,
    Both,
    #[default]
    #[serde(other)]
    Banner,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationStatePayload {
    pub enabled: bool,
    pub permission: NotificationPermission,
    pub mode: NotificationMode,
    pub badge_supported: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationSendPayload {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub room_id: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationClickPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct NotificationRecord {
    enabled: bool,
    #[serde(default)]
    mode: NotificationMode,
}

#[cfg(target_os = "macos")]
mod macos_app_nap {
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2_foundation::{NSActivityOptions, NSObjectProtocol, NSProcessInfo, NSString};

    pub(super) struct AppNapGuard(Retained<ProtocolObject<dyn NSObjectProtocol>>);

    // SAFETY: Apple's NSProcessInfo activity tokens are opaque thread-safe objects
    // whose only operation after creation is passing them back to `endActivity:`.
    unsafe impl Send for AppNapGuard {}

    impl AppNapGuard {
        pub(super) fn acquire() -> Self {
            let reason =
                NSString::from_str("Deliver CodexHost desktop notifications while in background");
            let token = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                &reason,
            );
            Self(token)
        }
    }

    impl Drop for AppNapGuard {
        fn drop(&mut self) {
            unsafe {
                NSProcessInfo::processInfo().endActivity(&self.0);
            }
        }
    }
}

/// Whether this platform can show an unread count on the application icon.
pub(crate) const BADGE_SUPPORTED: bool = cfg!(any(target_os = "macos", target_os = "windows"));

pub(crate) struct NotificationController {
    enabled: bool,
    mode: NotificationMode,
    badge_count: u64,
    recent_sends: VecDeque<Instant>,
}

impl NotificationController {
    pub(crate) fn load(data_dir: &Path) -> Self {
        let path = data_dir.join(NOTIFICATIONS_FILE);
        let record = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<NotificationRecord>(&bytes).ok());
        Self {
            enabled: record.is_some_and(|record| record.enabled),
            mode: record.map_or(NotificationMode::default(), |record| record.mode),
            badge_count: 0,
            recent_sends: VecDeque::new(),
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.enabled
    }

    pub(crate) fn mode(&self) -> NotificationMode {
        self.mode
    }

    pub(crate) fn record(&self) -> NotificationRecord {
        NotificationRecord {
            enabled: self.enabled,
            mode: self.mode,
        }
    }

    /// `true` when system banners should be shown for a notification.
    pub(crate) fn banner_enabled(&self) -> bool {
        self.enabled && self.mode != NotificationMode::Badge
    }

    /// `true` when the application icon badge should reflect the unread session count.
    pub(crate) fn badge_enabled(&self) -> bool {
        self.enabled && self.mode != NotificationMode::Banner
    }

    /// Updates the tracked unread count and returns the effective count to display.
    pub(crate) fn set_badge_count(&mut self, count: u64) -> u64 {
        self.badge_count = count;
        self.effective_badge_count()
    }

    /// Returns the count that should currently appear on the application icon.
    pub(crate) fn effective_badge_count(&self) -> u64 {
        if self.badge_enabled() {
            self.badge_count
        } else {
            0
        }
    }

    pub(crate) fn set_enabled(
        &mut self,
        enabled: bool,
        permission: NotificationPermission,
    ) -> bool {
        let changed = self.enabled != enabled;
        self.enabled = enabled;
        if !enabled {
            self.badge_count = 0;
        }
        self.sync_background_activity(permission);
        changed
    }

    pub(crate) fn set_mode(&mut self, mode: NotificationMode) -> bool {
        let changed = self.mode != mode;
        self.mode = mode;
        if mode == NotificationMode::Banner {
            self.badge_count = 0;
        }
        changed
    }

    pub(crate) fn sync_background_activity(&mut self, permission: NotificationPermission) {
        // App Nap is allowed while idle; macOS delivery acquires a short-lived activity
        // assertion only during `macos_native::show_native`.
        let _ = permission;
    }

    pub(crate) fn release_background_activity(&mut self) {}

    pub(crate) fn try_acquire_send_slot(&mut self, now: Instant) -> bool {
        if !self.banner_enabled() {
            return false;
        }
        while let Some(&oldest) = self.recent_sends.front() {
            if now.saturating_duration_since(oldest) >= RATE_LIMIT_WINDOW {
                self.recent_sends.pop_front();
            } else {
                break;
            }
        }
        if self.recent_sends.len() >= RATE_LIMIT_MAX_SENDS {
            return false;
        }
        self.recent_sends.push_back(now);
        true
    }
}

/// Writes the enabled flag and reminder mode atomically.
pub(crate) fn persist(
    data_dir: &Path,
    record: NotificationRecord,
) -> Result<PathBuf, std::io::Error> {
    fs::create_dir_all(data_dir)?;
    let path = data_dir.join(NOTIFICATIONS_FILE);
    // NamedTempFile creates the temporary file with 0o600 permissions on Unix.
    let mut file = tempfile::NamedTempFile::new_in(data_dir)?;
    serde_json::to_writer(&mut file, &record)?;
    writeln!(file)?;
    file.as_file().sync_all()?;
    file.persist(&path).map_err(|error| error.error)?;
    Ok(path)
}

pub(crate) fn truncate_chars(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_owned()
    } else {
        trimmed.chars().take(max_chars).collect()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SanitizedNotification {
    pub title: String,
    pub body: String,
    pub tag: Option<String>,
    pub session_id: Option<String>,
    pub room_id: Option<String>,
}

pub(crate) fn sanitize_payload(payload: &NotificationSendPayload) -> Option<SanitizedNotification> {
    let title = truncate_chars(&payload.title, MAX_TITLE_CHARS);
    let body = truncate_chars(&payload.body, MAX_BODY_CHARS);
    if title.is_empty() && body.is_empty() {
        return None;
    }
    let tag = payload
        .tag
        .as_deref()
        .map(|value| truncate_chars(value, MAX_TAG_CHARS))
        .filter(|value| !value.is_empty());
    let session_id = payload
        .session_id
        .as_deref()
        .map(|value| truncate_chars(value, MAX_SESSION_ID_CHARS))
        .filter(|value| !value.is_empty());
    let room_id = payload
        .room_id
        .as_deref()
        .map(|value| truncate_chars(value, MAX_ROOM_ID_CHARS))
        .filter(|value| !value.is_empty());
    Some(SanitizedNotification {
        title,
        body,
        tag,
        session_id,
        room_id,
    })
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn map_permission_state(state: PermissionState) -> NotificationPermission {
    match state {
        PermissionState::Granted => NotificationPermission::Granted,
        PermissionState::Denied => NotificationPermission::Denied,
        PermissionState::Prompt | PermissionState::PromptWithRationale => {
            NotificationPermission::Prompt
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_native {
    use std::ffi::{CStr, CString, c_char, c_void};
    use std::sync::{OnceLock, mpsc};
    use std::time::Duration;

    use tauri::AppHandle;

    use super::{NotificationPermission, SanitizedNotification, dispatch_notification_click};

    const CH_PERM_GRANTED: i32 = 0;
    const CH_PERM_DENIED: i32 = 1;
    const CH_PERM_PROMPT: i32 = 2;
    const PERMISSION_QUERY_TIMEOUT: Duration = Duration::from_secs(5);
    const DELIVERY_TIMEOUT: Duration = Duration::from_secs(5);

    type ClickCallback = extern "C" fn(session_id: *const c_char, room_id: *const c_char);
    type PermissionCallback = extern "C" fn(ctx: *mut c_void, permission: i32);
    type RequestPermissionCallback =
        extern "C" fn(ctx: *mut c_void, permission: i32, error: *const c_char);
    type ShowCallback = extern "C" fn(ctx: *mut c_void, error: *const c_char);

    unsafe extern "C" {
        fn codexhost_macos_notifications_install(on_click: ClickCallback);
        fn codexhost_macos_notifications_get_permission(
            ctx: *mut c_void,
            callback: PermissionCallback,
        );
        fn codexhost_macos_notifications_request_permission(
            ctx: *mut c_void,
            callback: RequestPermissionCallback,
        );
        fn codexhost_macos_notifications_show(
            title: *const c_char,
            body: *const c_char,
            tag: *const c_char,
            session_id: *const c_char,
            room_id: *const c_char,
            ctx: *mut c_void,
            callback: ShowCallback,
        );
    }

    static CLICK_APP: OnceLock<AppHandle> = OnceLock::new();

    pub(super) fn map_native_permission(code: i32) -> NotificationPermission {
        match code {
            CH_PERM_GRANTED => NotificationPermission::Granted,
            CH_PERM_DENIED => NotificationPermission::Denied,
            CH_PERM_PROMPT => NotificationPermission::Prompt,
            _ => NotificationPermission::Unsupported,
        }
    }

    unsafe fn optional_c_str(ptr: *const c_char) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        // SAFETY: Caller passes a valid NUL-terminated UTF-8 string for the duration of the callback.
        let value = unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .into_owned();
        (!value.is_empty()).then_some(value)
    }

    extern "C" fn on_notification_click(session_id: *const c_char, room_id: *const c_char) {
        let Some(app) = CLICK_APP.get() else {
            return;
        };
        let session_id = unsafe { optional_c_str(session_id) };
        let room_id = unsafe { optional_c_str(room_id) };
        dispatch_notification_click(app, session_id.as_deref(), room_id.as_deref());
    }

    extern "C" fn on_permission_result(ctx: *mut c_void, permission: i32) {
        if ctx.is_null() {
            return;
        }
        // SAFETY: `ctx` was created with `Box::into_raw` and is invoked exactly once by ObjC.
        let tx = unsafe { Box::from_raw(ctx.cast::<mpsc::SyncSender<NotificationPermission>>()) };
        let _ = tx.send(map_native_permission(permission));
    }

    extern "C" fn on_request_permission_result(
        ctx: *mut c_void,
        permission: i32,
        error: *const c_char,
    ) {
        if ctx.is_null() {
            return;
        }
        // SAFETY: `ctx` was created with `Box::into_raw` and is invoked exactly once by ObjC.
        let tx = unsafe {
            Box::from_raw(ctx.cast::<mpsc::SyncSender<Result<NotificationPermission, String>>>())
        };
        let result = match unsafe { optional_c_str(error) } {
            Some(message) => Err(message),
            None => Ok(map_native_permission(permission)),
        };
        let _ = tx.send(result);
    }

    extern "C" fn on_show_result(ctx: *mut c_void, error: *const c_char) {
        if ctx.is_null() {
            return;
        }
        // SAFETY: `ctx` was created with `Box::into_raw` and is invoked exactly once by ObjC.
        let tx = unsafe { Box::from_raw(ctx.cast::<mpsc::SyncSender<Result<(), String>>>()) };
        let result = match unsafe { optional_c_str(error) } {
            Some(message) => Err(message),
            None => Ok(()),
        };
        let _ = tx.send(result);
    }

    fn to_cstring_sanitized(value: &str) -> CString {
        let cleaned = value.replace('\0', "");
        CString::new(cleaned).expect("nul-stripped string")
    }

    pub(super) fn install_action_handler(app: &AppHandle) {
        let _ = CLICK_APP.set(app.clone());
        unsafe {
            codexhost_macos_notifications_install(on_notification_click);
        }
    }

    pub(super) fn permission_state() -> NotificationPermission {
        let (tx, rx) = mpsc::sync_channel(1);
        let ctx = Box::into_raw(Box::new(tx)).cast::<c_void>();
        unsafe {
            codexhost_macos_notifications_get_permission(ctx, on_permission_result);
        }
        rx.recv_timeout(PERMISSION_QUERY_TIMEOUT)
            .unwrap_or(NotificationPermission::Unsupported)
    }

    pub(super) fn request_permission() -> Result<NotificationPermission, String> {
        let (tx, rx) = mpsc::sync_channel(1);
        let ctx = Box::into_raw(Box::new(tx)).cast::<c_void>();
        unsafe {
            codexhost_macos_notifications_request_permission(ctx, on_request_permission_result);
        }
        rx.recv()
            .unwrap_or_else(|_| Err("macOS notification permission request was cancelled".into()))
    }

    pub(super) fn show_native(sanitized: &SanitizedNotification) -> Result<(), String> {
        let _delivery_guard = super::macos_app_nap::AppNapGuard::acquire();
        let title = to_cstring_sanitized(&sanitized.title);
        let body = to_cstring_sanitized(&sanitized.body);
        let tag = sanitized.tag.as_deref().map(to_cstring_sanitized);
        let session_id = sanitized.session_id.as_deref().map(to_cstring_sanitized);
        let room_id = sanitized.room_id.as_deref().map(to_cstring_sanitized);

        let (tx, rx) = mpsc::sync_channel(1);
        let ctx = Box::into_raw(Box::new(tx)).cast::<c_void>();
        unsafe {
            codexhost_macos_notifications_show(
                title.as_ptr(),
                body.as_ptr(),
                tag.as_ref()
                    .map_or(std::ptr::null(), |value| value.as_ptr()),
                session_id
                    .as_ref()
                    .map_or(std::ptr::null(), |value| value.as_ptr()),
                room_id
                    .as_ref()
                    .map_or(std::ptr::null(), |value| value.as_ptr()),
                ctx,
                on_show_result,
            );
        }
        rx.recv_timeout(DELIVERY_TIMEOUT)
            .unwrap_or_else(|_| Err("Timed out delivering macOS notification".into()))
    }
}

pub(crate) fn permission_state(app: &AppHandle) -> NotificationPermission {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        macos_native::permission_state()
    }
    #[cfg(not(target_os = "macos"))]
    {
        app.notification()
            .permission_state()
            .map(map_permission_state)
            .unwrap_or(NotificationPermission::Unsupported)
    }
}

pub(crate) fn request_permission(app: &AppHandle) -> Result<NotificationPermission, String> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        macos_native::request_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        app.notification()
            .request_permission()
            .map(map_permission_state)
            .map_err(|error| error.to_string())
    }
}

pub(crate) fn show_native(
    app: &AppHandle,
    sanitized: &SanitizedNotification,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        macos_native::show_native(sanitized)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut builder = app.notification().builder();
        if !sanitized.title.is_empty() {
            builder = builder.title(sanitized.title.clone());
        }
        if !sanitized.body.is_empty() {
            builder = builder.body(sanitized.body.clone());
        }
        if let Some(tag) = &sanitized.tag {
            builder = builder.group(tag.clone());
        }
        if let Some(session_id) = &sanitized.session_id {
            builder = builder.extra("sessionId", session_id.clone());
        }
        if let Some(room_id) = &sanitized.room_id {
            builder = builder.extra("roomId", room_id.clone());
        }
        builder.show().map_err(|error| error.to_string())
    }
}

/// Schedules `count` to be shown on the application icon on the main thread; `0` clears it.
/// Returns `true` when badge support is enabled and the main-thread update was scheduled.
pub(crate) fn set_badge_count(app: &AppHandle, count: u64) -> bool {
    if !BADGE_SUPPORTED {
        return false;
    }
    let handle = app.clone();
    app.run_on_main_thread(move || {
        apply_badge_count_on_main_thread(&handle, count);
    })
    .is_ok()
}

/// Publishes the controller's latest effective badge count on the main thread so
/// concurrent mode/enable/restore updates serialize naturally without holding a
/// lock across synchronous main-thread Tauri tray/window calls.
pub(crate) fn sync_badge(app: &AppHandle) {
    if !BADGE_SUPPORTED {
        return;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(shell) = handle.try_state::<crate::Shell>() else {
            return;
        };
        let count = shell.notifications.lock().unwrap().effective_badge_count();
        apply_badge_count_on_main_thread(&handle, count);
    });
}

/// Updates the tracked unread count and schedules a main-thread badge sync.
/// Returns whether badge display is currently enabled.
pub(crate) fn update_badge_count(app: &AppHandle, shell: &crate::Shell, count: u64) -> bool {
    let active = {
        let mut controller = shell.notifications.lock().unwrap();
        let active = controller.badge_enabled();
        controller.set_badge_count(count);
        active
    };
    sync_badge(app);
    active
}

/// Returns the current visibility on Windows so showing from the tray can re-sync
/// the taskbar overlay icon after Explorer recreates the taskbar button.
pub(crate) fn is_window_visible_for_badge(window: &tauri::Window) -> bool {
    #[cfg(target_os = "windows")]
    {
        window.is_visible().unwrap_or(false)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
        false
    }
}

/// Re-applies the Windows taskbar overlay icon after showing the main window from
/// the system tray. Explorer recreates the taskbar button asynchronously after
/// `window.show()`, so re-syncing the overlay icon once more after a short delay
/// ensures the badge survives taskbar button recreation.
pub(crate) fn sync_badge_after_window_show(app: &AppHandle, was_visible: bool, shown: bool) {
    #[cfg(target_os = "windows")]
    {
        if !shown {
            return;
        }
        sync_badge(app);
        if was_visible {
            return;
        }
        let should_reapply = app.try_state::<crate::Shell>().is_some_and(|shell| {
            !shell.launcher.is_stopping()
                && shell.notifications.lock().unwrap().effective_badge_count() > 0
        });
        if !should_reapply {
            return;
        }
        let delayed_app = app.clone();
        drop(tauri::async_runtime::spawn_blocking(move || {
            for delay in [Duration::from_millis(150), Duration::from_millis(350)] {
                std::thread::sleep(delay);
                let keep_going = delayed_app
                    .try_state::<crate::Shell>()
                    .is_some_and(|shell| !shell.launcher.is_stopping());
                if !keep_going {
                    return;
                }
                let handle = delayed_app.clone();
                if delayed_app
                    .run_on_main_thread(move || {
                        let Some(shell) = handle.try_state::<crate::Shell>() else {
                            return;
                        };
                        if shell.launcher.is_stopping() {
                            return;
                        }
                        let Some(window) = handle.get_window(crate::MAIN) else {
                            return;
                        };
                        if !window.is_visible().unwrap_or(false) {
                            return;
                        }
                        let count = shell.notifications.lock().unwrap().effective_badge_count();
                        let icon = crate::windows_badge::render_overlay_icon(count);
                        let _ = window.set_overlay_icon(icon);
                    })
                    .is_err()
                {
                    return;
                }
            }
        }));
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (app, was_visible, shown);
}

fn apply_badge_count_on_main_thread(app: &AppHandle, count: u64) {
    #[cfg(target_os = "macos")]
    {
        // A window that hosts child webviews is no longer resolved as a single
        // webview window; the window itself keeps owning the application icon.
        let Some(window) = app.get_window(crate::MAIN) else {
            return;
        };
        let count = u32::try_from(count).unwrap_or(u32::MAX);
        let badge = (count > 0).then_some(i64::from(count));
        let _ = window.set_badge_count(badge);
    }
    #[cfg(target_os = "windows")]
    {
        // Always update the tray icon + tooltip so badge-only reminders stay visible
        // even after the main window is closed/hidden to the Windows system tray.
        crate::windows_badge::apply_tray_badge(app, count);
        if let Some(window) = app.get_window(crate::MAIN) {
            let icon = crate::windows_badge::render_overlay_icon(count);
            let _ = window.set_overlay_icon(icon);
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, count);
    }
}

pub(crate) fn sanitize_click_session_id(raw: Option<&str>) -> Option<String> {
    raw.map(|value| truncate_chars(value, MAX_SESSION_ID_CHARS))
        .filter(|value| !value.is_empty())
}

pub(crate) fn sanitize_click_room_id(raw: Option<&str>) -> Option<String> {
    raw.map(|value| truncate_chars(value, MAX_ROOM_ID_CHARS))
        .filter(|value| !value.is_empty())
}

pub(crate) fn dispatch_notification_click(
    app: &AppHandle,
    raw_session_id: Option<&str>,
    raw_room_id: Option<&str>,
) {
    let payload = NotificationClickPayload {
        session_id: sanitize_click_session_id(raw_session_id),
        room_id: sanitize_click_room_id(raw_room_id),
    };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let shell = handle.state::<crate::Shell>();
        shell.view.lock().unwrap().pending_notification = Some(payload);
        crate::show_main(&handle, None);
        // Never inject identifiers into a loading or outgoing document. A fresh
        // bridge also pulls the latest click when its first listener subscribes.
        if matches!(shell.view.lock().unwrap().page, crate::Page::Web)
            && let Some(webview) = handle.get_webview(crate::MAIN)
        {
            let _ = webview.eval("window.__codexhostTakeNotificationClick?.();");
        }
    });
}

pub(crate) fn install_action_handler(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        macos_native::install_action_handler(app);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let click_app = app.clone();
        if let Err(error) = app.notification().on_action(move |performed| {
            let session_id = performed
                .notification()
                .and_then(|notification| notification.extra().get("sessionId"))
                .and_then(|value| value.as_str());
            let room_id = performed
                .notification()
                .and_then(|notification| notification.extra().get("roomId"))
                .and_then(|value| value.as_str());
            dispatch_notification_click(&click_app, session_id, room_id);
        }) {
            eprintln!("CodexHost: could not register desktop notification click handler: {error}");
        }
    }
}

pub(crate) fn system_settings_url() -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    {
        Some("x-apple.systempreferences:com.apple.Notifications-Settings.extension")
    }
    #[cfg(target_os = "windows")]
    {
        Some("ms-settings:notifications")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn ensure_windows_aumid() {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    let subkey = format!("Software\\Classes\\AppUserModelId\\{APP_USER_MODEL_ID}");
    if let Ok((key, _)) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(&subkey) {
        let _ = key.set_value("DisplayName", &"CodexHost");
        if let Some(icon_path) = resolve_windows_icon_path() {
            let _ = key.set_value("IconUri", &icon_path);
        }
    }

    let wide: Vec<u16> = APP_USER_MODEL_ID
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let _ =
            windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
}

#[cfg(target_os = "windows")]
fn resolve_windows_icon_path() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    for candidate in [
        dir.join("icon.ico"),
        dir.join("codexhost.ico"),
        dir.join("icons").join("icon.ico"),
        dir.join("..").join("icons").join("icon.ico"),
    ] {
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn ensure_windows_aumid() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_and_reloads_notification_record_atomically() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!NotificationController::load(dir.path()).enabled());

        let record = NotificationRecord {
            enabled: true,
            mode: NotificationMode::Both,
        };
        let saved = persist(dir.path(), record).unwrap();
        assert_eq!(saved, dir.path().join(NOTIFICATIONS_FILE));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&saved).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert_eq!(NotificationController::load(dir.path()).record(), record);

        fs::write(&saved, r#"{"enabled":true}"#).unwrap();
        let legacy = NotificationController::load(dir.path());
        assert!(legacy.enabled());
        assert_eq!(legacy.mode(), NotificationMode::Banner);

        fs::write(&saved, "{corrupt json").unwrap();
        assert!(!NotificationController::load(dir.path()).enabled());
    }

    #[test]
    fn defaults_to_banner_for_missing_or_unknown_mode() {
        assert_eq!(NotificationMode::default(), NotificationMode::Banner);
        let record: NotificationRecord =
            serde_json::from_str(r#"{"enabled":true,"mode":"future-mode"}"#).unwrap();
        assert!(record.enabled);
        assert_eq!(record.mode, NotificationMode::Banner);
    }

    #[test]
    fn gates_banner_slots_and_badges_by_enabled_state_and_mode() {
        use NotificationMode::{Badge, Banner, Both};

        let dir = tempfile::tempdir().unwrap();
        let mut controller = NotificationController::load(dir.path());
        let now = Instant::now();
        for enabled in [false, true] {
            controller.set_enabled(enabled, NotificationPermission::Granted);
            for (mode, banner, badge) in [
                (Banner, true, false),
                (Badge, false, true),
                (Both, true, true),
            ] {
                controller.set_mode(mode);
                assert_eq!(controller.banner_enabled(), enabled && banner, "{mode:?}");
                assert_eq!(controller.badge_enabled(), enabled && badge, "{mode:?}");
                assert_eq!(
                    controller.try_acquire_send_slot(now),
                    enabled && banner,
                    "{mode:?}"
                );
            }
        }
    }

    #[test]
    fn declares_background_command_permissions() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/desktop-notifications.json"))
                .unwrap();
        let permissions = capability["permissions"].as_array().unwrap();
        for command in [
            "notification_set_mode",
            "notification_set_badge_count",
            "notification_take_click",
            "window_set_memory_draft",
        ] {
            let permission = format!("allow-{}", command.replace('_', "-"));
            assert!(
                permissions
                    .iter()
                    .any(|item| item.as_str() == Some(permission.as_str())),
                "{permission}"
            );
            assert!(
                include_str!("../build.rs").contains(&format!(r#""{command}""#)),
                "{command}"
            );
        }
    }

    #[test]
    fn sets_the_badge_on_the_window_that_survives_child_webviews() {
        let source = include_str!("notifications.rs");
        let prod_source = source
            .split("#[cfg(test)]\nmod tests")
            .next()
            .expect("production section of notifications.rs");
        assert!(
            !prod_source.contains("get_webview_window("),
            "get_webview_window returns None once the main window hosts a child webview, so the Dock badge must use get_window(MAIN)"
        );
        assert!(
            prod_source.contains("app.get_window(crate::MAIN)")
                && prod_source.contains("window.set_badge_count(")
                && prod_source.contains("window.set_overlay_icon("),
            "the application icon badge must be set on the main window on both macOS and Windows"
        );
        assert!(
            !prod_source.contains("BADGE_PUBLISH_LOCK")
                && prod_source.contains("app.run_on_main_thread("),
            "badge publishing must serialize on the main thread without holding a mutex across Tauri tray/window calls"
        );
    }

    #[test]
    fn tracks_effective_badge_count_across_mode_and_enabled_changes() {
        let dir = tempfile::tempdir().unwrap();
        let mut controller = NotificationController::load(dir.path());
        assert_eq!(controller.set_badge_count(4), 0);
        assert_eq!(controller.effective_badge_count(), 0);

        controller.set_enabled(true, NotificationPermission::Granted);
        controller.set_mode(NotificationMode::Badge);
        assert_eq!(controller.set_badge_count(4), 4);
        assert_eq!(controller.effective_badge_count(), 4);

        controller.set_mode(NotificationMode::Banner);
        assert_eq!(controller.effective_badge_count(), 0);

        controller.set_mode(NotificationMode::Both);
        assert_eq!(controller.set_badge_count(7), 7);
        controller.set_enabled(false, NotificationPermission::Granted);
        assert_eq!(controller.effective_badge_count(), 0);
    }

    #[test]
    fn truncates_utf8_safely_and_rejects_empty_payloads() {
        let long_title = "你".repeat(250);
        let long_body = "a".repeat(600);
        let sanitized = sanitize_payload(&NotificationSendPayload {
            title: format!("  {long_title}  "),
            body: long_body,
            tag: Some("  thread-1  ".into()),
            session_id: Some("  session-1  ".into()),
            room_id: Some("  room-1  ".into()),
            kind: Some("turn".into()),
        })
        .expect("non-empty payload");
        assert_eq!(sanitized.title.chars().count(), MAX_TITLE_CHARS);
        assert_eq!(sanitized.body.chars().count(), MAX_BODY_CHARS);
        assert_eq!(sanitized.tag.as_deref(), Some("thread-1"));
        assert_eq!(sanitized.session_id.as_deref(), Some("session-1"));
        assert_eq!(sanitized.room_id.as_deref(), Some("room-1"));

        let empty_room = sanitize_payload(&NotificationSendPayload {
            title: "Done".into(),
            body: "Replied".into(),
            tag: None,
            session_id: Some("session-1".into()),
            room_id: Some("   ".into()),
            kind: Some("turn".into()),
        })
        .expect("non-empty payload");
        assert_eq!(empty_room.room_id, None);

        assert!(
            sanitize_payload(&NotificationSendPayload {
                title: "   ".into(),
                body: "\n\t".into(),
                tag: None,
                session_id: None,
                room_id: None,
                kind: None,
            })
            .is_none()
        );
    }

    #[test]
    fn enforces_enabled_gate_and_sliding_window_rate_limit() {
        let dir = tempfile::tempdir().unwrap();
        let mut ctrl = NotificationController::load(dir.path());
        let start = Instant::now();
        assert!(!ctrl.try_acquire_send_slot(start));

        ctrl.set_enabled(true, NotificationPermission::Granted);
        for offset_ms in 0..RATE_LIMIT_MAX_SENDS {
            assert!(ctrl.try_acquire_send_slot(start + Duration::from_millis(offset_ms as u64)));
        }
        assert!(!ctrl.try_acquire_send_slot(start + Duration::from_secs(1)));
        assert!(ctrl.try_acquire_send_slot(start + RATE_LIMIT_WINDOW + Duration::from_millis(1)));
        ctrl.release_background_activity();
    }

    #[test]
    fn serializes_click_targets_for_the_web_bridge() {
        let payload = NotificationClickPayload {
            session_id: Some("session-1".into()),
            room_id: Some("remote:room\"1".into()),
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            serde_json::json!({"sessionId": "session-1", "roomId": "remote:room\"1"})
        );
    }

    #[test]
    fn sanitizes_click_session_and_room_ids() {
        assert_eq!(
            sanitize_click_session_id(Some("  thread-42  ")),
            Some("thread-42".into())
        );
        assert_eq!(sanitize_click_session_id(Some("   ")), None);
        assert_eq!(sanitize_click_session_id(None), None);
        let long_id = "s".repeat(MAX_SESSION_ID_CHARS + 20);
        assert_eq!(
            sanitize_click_session_id(Some(&long_id))
                .unwrap()
                .chars()
                .count(),
            MAX_SESSION_ID_CHARS
        );

        assert_eq!(
            sanitize_click_room_id(Some("  room-42  ")),
            Some("room-42".into())
        );
        assert_eq!(sanitize_click_room_id(Some("   ")), None);
        assert_eq!(sanitize_click_room_id(None), None);
        let long_room = "r".repeat(MAX_ROOM_ID_CHARS + 20);
        assert_eq!(
            sanitize_click_room_id(Some(&long_room))
                .unwrap()
                .chars()
                .count(),
            MAX_ROOM_ID_CHARS
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn maps_macos_native_permission_codes() {
        assert_eq!(
            macos_native::map_native_permission(0),
            NotificationPermission::Granted
        );
        assert_eq!(
            macos_native::map_native_permission(1),
            NotificationPermission::Denied
        );
        assert_eq!(
            macos_native::map_native_permission(2),
            NotificationPermission::Prompt
        );
        assert_eq!(
            macos_native::map_native_permission(3),
            NotificationPermission::Unsupported
        );
        assert_eq!(
            macos_native::map_native_permission(99),
            NotificationPermission::Unsupported
        );
    }
}
