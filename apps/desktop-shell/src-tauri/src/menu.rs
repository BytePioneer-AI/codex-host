//! Native macOS application menu bar for the desktop shell.
//!
//! The Web UI already owns every product action through its shortcut command
//! registry (`settings.open`, `session.new`, `workspace.add`, …). The menu bar
//! reuses those commands by pushing a `codexhost:menu-command` event into the
//! live Web page, plus a few native window actions (close, quit) that the shell
//! handles directly.

use std::cell::RefCell;
use std::sync::mpsc;

use objc2::{MainThreadMarker, rc::Retained};
use objc2_app_kit::{NSApplication, NSEventModifierFlags, NSMenu, NSMenuItem};
use objc2_foundation::{NSString, ns_string};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager};

use crate::tray::quit;
use crate::{MAIN, return_to_home, set_visible};

/// A native menu item's original key equivalent, saved while recording a shortcut.
struct SavedKey {
    item: Retained<NSMenuItem>,
    key: Retained<NSString>,
    modifiers: NSEventModifierFlags,
}

thread_local! {
    /// Saved key equivalents while suppressed; AppKit objects stay on the main thread.
    static SUPPRESSED: RefCell<Option<Vec<SavedKey>>> = const { RefCell::new(None) };
}

/// Clear every key equivalent in `menu` and its submenus, returning the originals.
fn suppress_menu(menu: &NSMenu) -> Vec<SavedKey> {
    let mut saved = Vec::new();
    for item in menu.itemArray().iter() {
        let key = item.keyEquivalent();
        if !key.is_empty() {
            let modifiers = item.keyEquivalentModifierMask();
            item.setKeyEquivalent(ns_string!(""));
            item.setKeyEquivalentModifierMask(NSEventModifierFlags::empty());
            saved.push(SavedKey {
                item: item.clone(),
                key,
                modifiers,
            });
        }
        if let Some(submenu) = item.submenu() {
            saved.extend(suppress_menu(&submenu));
        }
    }
    saved
}

fn restore_keys(saved: Vec<SavedKey>) {
    for entry in saved {
        entry.item.setKeyEquivalent(&entry.key);
        entry.item.setKeyEquivalentModifierMask(entry.modifiers);
    }
}

fn update_suppression(menu: Option<&NSMenu>, suppressed: bool) -> Result<(), String> {
    SUPPRESSED.with_borrow_mut(|state| {
        if suppressed {
            if state.is_none() {
                let menu = menu.ok_or("Main menu is not available")?;
                *state = Some(suppress_menu(menu));
            }
        } else if let Some(saved) = state.take() {
            restore_keys(saved);
        }
        Ok(())
    })
}

fn set_suppressed_on_main_thread(mtm: MainThreadMarker, suppressed: bool) -> Result<(), String> {
    let menu = if suppressed {
        NSApplication::sharedApplication(mtm).mainMenu()
    } else {
        None
    };
    update_suppression(menu.as_deref(), suppressed)
}

/// Remove or restore native menu key equivalents while recording a shortcut.
pub(crate) fn set_accelerators_suppressed(app: &AppHandle, suppressed: bool) -> Result<(), String> {
    if let Some(mtm) = MainThreadMarker::new() {
        return set_suppressed_on_main_thread(mtm, suppressed);
    }
    let (sender, receiver) = mpsc::channel();
    app.run_on_main_thread(move || {
        let result = MainThreadMarker::new()
            .ok_or_else(|| "Menu operation did not run on the main thread".to_string())
            .and_then(|mtm| set_suppressed_on_main_thread(mtm, suppressed));
        let _ = sender.send(result);
    })
    .map_err(|err| err.to_string())?;
    receiver.recv().map_err(|err| err.to_string())?
}

/// Run JavaScript in the main webview. A no-op when the target bridge is
/// absent (for example on `about:blank` or embedded pages without Web UI
/// menu command handlers).
fn eval_main(app: &AppHandle, script: &str) {
    if let Some(webview) = app.get_webview(MAIN)
        && webview.eval(script).is_err()
    {
        eprintln!("CodexHost: could not run a menu action in the main window");
    }
}

/// Resolve the JavaScript snippet executed in the main webview for a menu item.
fn main_webview_script(id: &str) -> Option<&'static str> {
    match id {
        "zoom-in" => Some("void window.__codexhostZoom?.step(1)?.catch?.(() => {})"),
        "zoom-out" => Some("void window.__codexhostZoom?.step(-1)?.catch?.(() => {})"),
        "zoom-reset" => Some("void window.__codexhostZoom?.setPercent(100)?.catch?.(() => {})"),
        _ => None,
    }
}

/// Dispatch a native menu selection to the Web UI's shortcut registry.
fn menu_command(app: &AppHandle, command_id: &str) {
    eval_main(
        app,
        &format!("window.__codexhostDispatchMenuCommand?.({command_id:?})"),
    );
}

/// Build and install the macOS application menu bar, localized by `locale`.
pub(crate) fn install(app: &AppHandle, locale: &str) -> tauri::Result<()> {
    let label = crate::tray::menu_labels(locale);
    let item = |id: &'static str, text: &'static str, accelerator: Option<&'static str>| {
        MenuItem::with_id(app, id, text, true, accelerator)
    };

    // Application menu (macOS shows this as the app name).
    let about = PredefinedMenuItem::about(
        app,
        Some(label(
            "关于 CodexHost",
            "About CodexHost",
            "Acerca de CodexHost",
        )),
        None,
    )?;
    let settings = item(
        "settings",
        label("设置…", "Settings…", "Configuración…"),
        Some("Cmd+,"),
    )?;
    let hide = PredefinedMenuItem::hide(
        app,
        Some(label(
            "隐藏 CodexHost",
            "Hide CodexHost",
            "Ocultar CodexHost",
        )),
    )?;
    let hide_others = PredefinedMenuItem::hide_others(
        app,
        Some(label("隐藏其他", "Hide Others", "Ocultar los demás")),
    )?;
    let quit_item = item(
        "quit",
        label("退出 CodexHost", "Quit CodexHost", "Salir de CodexHost"),
        Some("Cmd+Q"),
    )?;
    let app_menu = Submenu::with_items(
        app,
        "CodexHost",
        true,
        &[
            &about,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &hide,
            &hide_others,
            &PredefinedMenuItem::separator(app)?,
            &quit_item,
        ],
    )?;

    // File menu.
    let new_chat = item(
        "new-chat",
        label("新聊天", "New Chat", "Nuevo chat"),
        Some("Cmd+N"),
    )?;
    let open_folder = item(
        "open-folder",
        label("打开文件夹…", "Open Folder…", "Abrir carpeta…"),
        Some("Cmd+O"),
    )?;
    let close_window = item(
        "close-window",
        label("关闭窗口", "Close Window", "Cerrar ventana"),
        Some("Cmd+W"),
    )?;
    let file_menu = Submenu::with_items(
        app,
        label("文件", "File", "Archivo"),
        true,
        &[
            &new_chat,
            &open_folder,
            &PredefinedMenuItem::separator(app)?,
            &close_window,
        ],
    )?;

    // Edit menu.
    let edit_menu = Submenu::with_items(
        app,
        label("编辑", "Edit", "Edición"),
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(label("撤销", "Undo", "Deshacer")))?,
            &PredefinedMenuItem::redo(app, Some(label("重做", "Redo", "Rehacer")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some(label("剪切", "Cut", "Cortar")))?,
            &PredefinedMenuItem::copy(app, Some(label("拷贝", "Copy", "Copiar")))?,
            &PredefinedMenuItem::paste(app, Some(label("粘贴", "Paste", "Pegar")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::select_all(
                app,
                Some(label("全选", "Select All", "Seleccionar todo")),
            )?,
        ],
    )?;

    // View menu.
    let view_menu = Submenu::with_items(
        app,
        label("视图", "View", "Ver"),
        true,
        &[
            &item(
                "zoom-in",
                label("放大", "Zoom In", "Acercar"),
                Some("Cmd+="),
            )?,
            &item(
                "zoom-out",
                label("缩小", "Zoom Out", "Alejar"),
                Some("Cmd+-"),
            )?,
            &item(
                "zoom-reset",
                label("实际大小", "Actual Size", "Tamaño real"),
                Some("Cmd+0"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &item(
                "reload",
                label("重新加载", "Reload", "Volver a cargar"),
                Some("Cmd+R"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &item(
                "return-home",
                label(
                    "返回本机",
                    "Return to This Computer",
                    "Volver a este equipo",
                ),
                None,
            )?,
        ],
    )?;

    // Window menu.
    let window_menu = Submenu::with_items(
        app,
        label("窗口", "Window", "Ventana"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(label("最小化", "Minimize", "Minimizar")))?,
            &PredefinedMenuItem::maximize(app, Some(label("缩放", "Zoom", "Zoom")))?,
        ],
    )?;

    // Help menu.
    let help_menu = Submenu::with_items(
        app,
        label("帮助", "Help", "Ayuda"),
        true,
        &[&item(
            "update",
            label("检查更新", "Check for Updates", "Buscar actualizaciones"),
            None,
        )?],
    )?;

    let menu = Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &window_menu,
            &help_menu,
        ],
    )?;

    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if let Some(script) = main_webview_script(id) {
            eval_main(app, script);
            return;
        }
        match id {
            "settings" => menu_command(app, "settings.open"),
            "new-chat" => menu_command(app, "session.new"),
            "open-folder" => menu_command(app, "workspace.add"),
            "close-window" => {
                if let Some(window) = app
                    .windows()
                    .into_values()
                    .find(|window| window.is_focused().unwrap_or(false))
                {
                    let _ = window.close();
                } else {
                    set_visible(app, false);
                }
            }
            "reload" => {
                if let Some(webview) = app
                    .windows()
                    .into_values()
                    .find(|window| window.is_focused().unwrap_or(false))
                    .and_then(|window| app.get_webview(window.label()))
                    .or_else(|| app.get_webview(MAIN))
                {
                    let _ = webview.reload();
                }
            }
            "return-home" => return_to_home(app),
            "quit" => quit(app),
            _ => (),
        }
    });

    app.set_menu(menu)?;
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn suppresses_and_restores_nested_menu_keys() {
        // SAFETY: These detached menu objects are never shown or shared with AppKit's UI.
        let mtm = unsafe { MainThreadMarker::new_unchecked() };
        let menu = NSMenu::new(mtm);
        let submenu = NSMenu::new(mtm);
        let close = NSMenuItem::new(mtm);
        let hide = NSMenuItem::new(mtm);
        let nested = NSMenuItem::new(mtm);
        let empty = NSMenuItem::new(mtm);
        let parent = NSMenuItem::new(mtm);
        let command = NSEventModifierFlags::Command;
        let option = command | NSEventModifierFlags::Option;
        for (item, key, modifiers) in [
            (&close, ns_string!("w"), command),
            (&hide, ns_string!("h"), option),
            (&nested, ns_string!("n"), command),
        ] {
            item.setKeyEquivalent(key);
            item.setKeyEquivalentModifierMask(modifiers);
        }
        empty.setKeyEquivalentModifierMask(NSEventModifierFlags::empty());
        submenu.addItem(&nested);
        parent.setSubmenu(Some(&submenu));
        for item in [&close, &hide, &parent, &empty] {
            menu.addItem(item);
        }
        update_suppression(Some(&menu), true).unwrap();
        update_suppression(Some(&menu), true).unwrap();
        for item in [&close, &hide, &nested, &empty] {
            assert!(item.keyEquivalent().is_empty());
            assert!(item.keyEquivalentModifierMask().is_empty());
        }
        update_suppression(None, false).unwrap();
        update_suppression(None, false).unwrap();
        for (item, key, modifiers) in [
            (&close, "w", command),
            (&hide, "h", option),
            (&nested, "n", command),
            (&empty, "", NSEventModifierFlags::empty()),
        ] {
            assert_eq!(item.keyEquivalent().to_string(), key);
            assert_eq!(item.keyEquivalentModifierMask(), modifiers);
        }
    }

    #[test]
    fn resolves_zoom_menu_scripts_without_returning_unhandled_promises() {
        assert_eq!(
            main_webview_script("zoom-in"),
            Some("void window.__codexhostZoom?.step(1)?.catch?.(() => {})")
        );
        assert_eq!(
            main_webview_script("zoom-out"),
            Some("void window.__codexhostZoom?.step(-1)?.catch?.(() => {})")
        );
        assert_eq!(
            main_webview_script("zoom-reset"),
            Some("void window.__codexhostZoom?.setPercent(100)?.catch?.(() => {})")
        );
        assert_eq!(main_webview_script("reload"), None);
    }

    #[test]
    fn avoids_single_webview_window_lookups_that_break_when_child_webviews_exist() {
        let source = include_str!("menu.rs");
        let prod_source = source
            .split("#[cfg(all(test, target_os = \"macos\"))]")
            .next()
            .expect("production section of menu.rs");
        assert!(
            !prod_source.contains("get_webview_window(")
                && !prod_source.contains("webview_windows("),
            "menu actions must use get_webview(MAIN) / windows() so child sidebar webviews do not disable main-window actions"
        );
        assert!(
            prod_source.contains("app.get_webview(MAIN)") && prod_source.contains(".windows()"),
            "menu actions must target the main webview and windows directly"
        );
    }
}
