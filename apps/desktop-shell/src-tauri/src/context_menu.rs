use std::collections::HashMap;
use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem};
use tauri::{AppHandle, LogicalPosition, Manager, WebviewWindow};

#[derive(Default)]
struct PageMenus(Mutex<HashMap<String, Menu<tauri::Wry>>>);

fn reload_menu_id(label: &str) -> String {
    format!("reload-page:{label}")
}

pub(crate) fn install(window: &WebviewWindow) -> tauri::Result<()> {
    // Use the same system translation as WebKit's native page menu.
    #[cfg(target_os = "macos")]
    let label = {
        use objc2_foundation::{NSBundle, ns_string};
        NSBundle::bundleWithIdentifier(ns_string!("com.apple.WebCore"))
            .map(|bundle| {
                bundle
                    .localizedStringForKey_value_table(ns_string!("Reload"), None, None)
                    .to_string()
            })
            .unwrap_or_else(|| "Reload".into())
    };
    #[cfg(not(target_os = "macos"))]
    let label = "Reload";
    let window_label = window.label().to_owned();
    let expected_id = reload_menu_id(&window_label);
    let reload = MenuItem::with_id(window, &expected_id, label, true, None::<&str>)?;
    let menu = Menu::with_items(window, &[&reload])?;
    let app = window.app_handle();
    let _ = app.manage(PageMenus::default());
    app.state::<PageMenus>()
        .0
        .lock()
        .unwrap()
        .insert(window_label, menu);
    let target = window.clone();
    window.on_menu_event(move |_, event| {
        if event.id().as_ref() == expected_id
            && let Err(error) = target.reload()
        {
            eprintln!("CodexHost: could not reload the desktop page: {error}");
        }
    });
    Ok(())
}

pub(crate) fn remove(app: &AppHandle, label: &str) {
    if let Some(menus) = app.try_state::<PageMenus>() {
        menus.0.lock().unwrap().remove(label);
    }
}

#[tauri::command]
pub(crate) fn show_page_menu(
    webview: tauri::Webview,
    shell: tauri::State<'_, crate::Shell>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    crate::require_window_chrome_window(&webview, &shell)?;
    let menu = webview
        .try_state::<PageMenus>()
        .and_then(|menus| menus.0.lock().unwrap().get(webview.label()).cloned())
        .ok_or_else(|| "Page context menu is not available for this window".to_owned())?;
    let scale = shell.zoom.lock().unwrap().scale();
    webview
        .window()
        .popup_menu_at(&menu, LogicalPosition::new(x * scale, y * scale))
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::reload_menu_id;

    #[test]
    fn reload_menu_ids_are_scoped_per_window() {
        assert_eq!(reload_menu_id("main"), "reload-page:main");
        assert_eq!(reload_menu_id("session-1"), "reload-page:session-1");
        assert_ne!(reload_menu_id("main"), reload_menu_id("session-1"));
        assert_ne!(reload_menu_id("session-1"), reload_menu_id("session-2"));
    }
}
