//! Native macOS application menu bar for the desktop shell.
//!
//! The Web UI already owns every product action through its shortcut command
//! registry (`settings.open`, `session.new`, `workspace.add`, …). The menu bar
//! reuses those commands by pushing a `codexhost:menu-command` event into the
//! live Web page, plus a few native window actions (close, quit) that the shell
//! handles directly.

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Wry};

use crate::tray::quit;
use crate::{MAIN, set_visible};

/// Accelerated menu items with their key bindings, so recording a shortcut can
/// take the keys away from the native menu and give them back afterwards.
struct MenuAccelerators(Vec<(MenuItem<Wry>, &'static str)>);

/// Remove (`suppressed`) or restore the native menu accelerators. Idempotent; a failed
/// suppression rolls back so the menu is never left half-disabled.
pub(crate) fn set_accelerators_suppressed(app: &AppHandle, suppressed: bool) -> Result<(), String> {
    let Some(items) = app.try_state::<MenuAccelerators>() else {
        return if suppressed {
            Err("Menu accelerators are not available".into())
        } else {
            Ok(())
        };
    };
    let mut error = None;
    for (item, accelerator) in &items.0 {
        if let Err(err) = item.set_accelerator(if suppressed { None } else { Some(*accelerator) }) {
            error = Some(err.to_string());
        }
    }
    if let Some(error) = error {
        if suppressed {
            for (item, accelerator) in &items.0 {
                let _ = item.set_accelerator(Some(*accelerator));
            }
        }
        return Err(error);
    }
    Ok(())
}

/// Run JavaScript in the live main window. A no-op when the window is still on
/// an embedded onboarding/loading page (where the Web UI bridges don't exist).
fn eval_main(app: &AppHandle, script: &str) {
    if let Some(window) = app.get_webview_window(MAIN)
        && window.eval(script).is_err()
    {
        eprintln!("CodexHost: could not run a menu action in the main window");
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
    let label = |zh: &'static str, en: &'static str| if locale.starts_with("zh") { zh } else { en };
    let accelerators = std::cell::RefCell::new(Vec::new());
    let item = |id: &'static str, text: &'static str, accelerator: Option<&'static str>| {
        let item = MenuItem::with_id(app, id, text, true, accelerator)?;
        if let Some(accelerator) = accelerator {
            accelerators.borrow_mut().push((item.clone(), accelerator));
        }
        Ok::<_, tauri::Error>(item)
    };

    // Application menu (macOS shows this as the app name).
    let about =
        PredefinedMenuItem::about(app, Some(label("关于 CodexHost", "About CodexHost")), None)?;
    let settings = item("settings", label("设置…", "Settings…"), Some("Cmd+,"))?;
    let hide = PredefinedMenuItem::hide(app, Some(label("隐藏 CodexHost", "Hide CodexHost")))?;
    let hide_others = PredefinedMenuItem::hide_others(app, Some(label("隐藏其他", "Hide Others")))?;
    let quit_item = item(
        "quit",
        label("退出 CodexHost", "Quit CodexHost"),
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
    let new_chat = item("new-chat", label("新聊天", "New Chat"), Some("Cmd+N"))?;
    let open_folder = item(
        "open-folder",
        label("打开文件夹…", "Open Folder…"),
        Some("Cmd+O"),
    )?;
    let close_window = item(
        "close-window",
        label("关闭窗口", "Close Window"),
        Some("Cmd+W"),
    )?;
    let file_menu = Submenu::with_items(
        app,
        label("文件", "File"),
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
        label("编辑", "Edit"),
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(label("撤销", "Undo")))?,
            &PredefinedMenuItem::redo(app, Some(label("重做", "Redo")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some(label("剪切", "Cut")))?,
            &PredefinedMenuItem::copy(app, Some(label("拷贝", "Copy")))?,
            &PredefinedMenuItem::paste(app, Some(label("粘贴", "Paste")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::select_all(app, Some(label("全选", "Select All")))?,
        ],
    )?;

    // View menu.
    let view_menu = Submenu::with_items(
        app,
        label("视图", "View"),
        true,
        &[
            &item("zoom-in", label("放大", "Zoom In"), Some("Cmd+="))?,
            &item("zoom-out", label("缩小", "Zoom Out"), Some("Cmd+-"))?,
            &item(
                "zoom-reset",
                label("实际大小", "Actual Size"),
                Some("Cmd+0"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &item("reload", label("重新加载", "Reload"), Some("Cmd+R"))?,
        ],
    )?;

    // Window menu.
    let window_menu = Submenu::with_items(
        app,
        label("窗口", "Window"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(label("最小化", "Minimize")))?,
            &PredefinedMenuItem::maximize(app, Some(label("缩放", "Zoom")))?,
        ],
    )?;

    // Help menu.
    let help_menu = Submenu::with_items(
        app,
        label("帮助", "Help"),
        true,
        &[&item(
            "update",
            label("检查更新", "Check for Updates"),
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

    app.on_menu_event(|app, event| match event.id().as_ref() {
        "settings" => menu_command(app, "settings.open"),
        "new-chat" => menu_command(app, "session.new"),
        "open-folder" => menu_command(app, "workspace.add"),
        "close-window" => {
            if let Some(window) = app
                .webview_windows()
                .into_values()
                .find(|window| window.is_focused().unwrap_or(false))
            {
                let _ = window.close();
            } else {
                set_visible(app, false);
            }
        }
        "zoom-in" => eval_main(app, "window.__codexhostZoom?.step(1)"),
        "zoom-out" => eval_main(app, "window.__codexhostZoom?.step(-1)"),
        "zoom-reset" => eval_main(app, "window.__codexhostZoom?.setPercent(100)"),
        "reload" => {
            if let Some(window) = app.get_webview_window(MAIN) {
                let _ = window.reload();
            }
        }
        "quit" => quit(app),
        _ => (),
    });

    app.set_menu(menu)?;
    app.manage(MenuAccelerators(accelerators.into_inner()));
    Ok(())
}
