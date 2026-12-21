use tauri::menu::{Menu, MenuItem};
use tauri::{LogicalPosition, Manager, WebviewWindow};

struct PageMenu(Menu<tauri::Wry>);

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
    let reload = MenuItem::with_id(window, "reload-page", label, true, None::<&str>)?;
    let menu = Menu::with_items(window, &[&reload])?;
    window.app_handle().manage(PageMenu(menu));
    let target = window.clone();
    window.on_menu_event(move |_, event| {
        if event.id().as_ref() == "reload-page" {
            if let Err(error) = target.reload() {
                eprintln!("CodexHost: could not reload the desktop page: {error}");
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub(crate) fn show_page_menu(
    webview: tauri::Webview,
    shell: tauri::State<'_, crate::Shell>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    crate::require_window_chrome_window(&webview, &shell)?;
    let menu = webview.state::<PageMenu>();
    let scale = shell.zoom.lock().unwrap().scale();
    webview
        .window()
        .popup_menu_at(&menu.0, LogicalPosition::new(x * scale, y * scale))
        .map_err(|error| error.to_string())
}
