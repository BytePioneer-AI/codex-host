pub(crate) fn menu_labels(
    locale: &str,
) -> impl Fn(&'static str, &'static str, &'static str) -> &'static str {
    let language = locale
        .split(['-', '_'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    move |zh, en, es| match language.as_str() {
        "zh" => zh,
        "es" => es,
        _ => en,
    }
}

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::launcher::{Launcher, Surface};
use crate::readiness::{self, ShellReady};
use crate::{Shell, launcher_action, return_to_home, show_main, show_onboarding};

fn run_action(
    app: &AppHandle,
    action: impl FnOnce(&Launcher) -> Result<(), String> + Send + 'static,
) {
    let launcher = app.state::<Shell>().launcher.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(message) = launcher_action(launcher.clone(), action).await
            && !launcher.is_stopping()
        {
            app.dialog()
                .message(message)
                .title("CodexHost")
                .kind(MessageDialogKind::Error)
                .show(|_| {});
        }
    });
}

pub(crate) fn update(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.launcher.is_stopping() {
        return;
    }
    let prompt = menu_labels(&shell.locale)(
        "检查并安装可用的 CodexHost 更新？",
        "Check for and install available CodexHost updates?",
        "¿Buscar e instalar las actualizaciones disponibles de CodexHost?",
    );
    let launcher = shell.launcher.clone();
    let app = app.clone();
    app.dialog()
        .message(prompt)
        .title("CodexHost")
        .buttons(MessageDialogButtons::OkCancel)
        .show(move |confirmed| {
            if confirmed {
                tauri::async_runtime::spawn(async move {
                    let (message, kind) = match launcher_action(launcher, Launcher::update).await {
                        Ok(message) if message.is_empty() => return,
                        Ok(message) => (message, MessageDialogKind::Info),
                        Err(message) => (message, MessageDialogKind::Error),
                    };
                    app.dialog()
                        .message(message)
                        .title("CodexHost")
                        .kind(kind)
                        .show(|_| {});
                });
            }
        });
}

pub(crate) fn quit(app: &AppHandle) {
    let launcher = app.state::<Shell>().launcher.clone();
    if !launcher.begin_stop() {
        return;
    }
    // `stop` can terminate a registered shell. Unpublish before invoking it
    // so it can shut the other processes down and return its result here.
    app.state::<ShellReady>().remove_if_owned();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match launcher_action(launcher, |launcher| launcher.run(&["stop"])).await {
            Ok(()) => app.exit(0),
            Err(message) => {
                let exit = app.clone();
                app.dialog()
                    .message(message)
                    .title("CodexHost")
                    .kind(MessageDialogKind::Error)
                    .show(move |_| exit.exit(1));
            }
        }
    });
}

pub(crate) fn install(app: &AppHandle, locale: &str) -> tauri::Result<()> {
    let label = menu_labels(locale);
    let item = |id, text| MenuItem::with_id(app, id, text, true, None::<&str>);
    let show = item(
        "show",
        label(
            "打开 CodexHost 窗口",
            "Open CodexHost Window",
            "Abrir ventana de CodexHost",
        ),
    )?;
    let return_home = item(
        "return-home",
        label(
            "返回本机",
            "Return to This Computer",
            "Volver a este equipo",
        ),
    )?;
    let official = item(
        "official",
        label(
            "打开官方 Codex Desktop",
            "Open Official Codex Desktop",
            "Abrir Codex Desktop oficial",
        ),
    )?;
    let web = item("web", label("打开 Web 端", "Open Web", "Abrir versión web"))?;
    let onboarding = item(
        "onboarding",
        label(
            "打开启动引导页",
            "Open Launch Chooser",
            "Elegir cómo iniciar",
        ),
    )?;
    let connect = item(
        "connect",
        label(
            "手机与远程连接",
            "Phone & Remote Access",
            "Teléfono y acceso remoto",
        ),
    )?;
    let native_default = item(
        "native-default",
        label("自有桌面窗口", "CodexHost Window", "Ventana de CodexHost"),
    )?;
    let official_default = item(
        "official-default",
        label(
            "官方 Codex Desktop",
            "Official Codex Desktop",
            "Codex Desktop oficial",
        ),
    )?;
    let ask_default = item(
        "ask-default",
        label("每次启动时询问", "Ask Every Time", "Preguntar siempre"),
    )?;
    let preferences = Submenu::with_items(
        app,
        label(
            "默认启动方式",
            "Default Launch Surface",
            "Inicio predeterminado",
        ),
        true,
        &[&native_default, &official_default, &ask_default],
    )?;
    let console = item(
        "console",
        label(
            "诊断与日志",
            "Diagnostics & Logs",
            "Diagnóstico y registros",
        ),
    )?;
    let update_item = item(
        "update",
        label("检查更新", "Check for Updates", "Buscar actualizaciones"),
    )?;
    let quit_item = item(
        "quit",
        label(
            "完全退出 CodexHost",
            "Quit CodexHost & Stop Services",
            "Salir de CodexHost y detener los servicios",
        ),
    )?;
    let first_separator = PredefinedMenuItem::separator(app)?;
    let second_separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &show,
            &return_home,
            &official,
            &web,
            &first_separator,
            &onboarding,
            &connect,
            &preferences,
            &second_separator,
            &console,
            &update_item,
            &quit_item,
        ],
    )?;
    #[cfg(target_os = "macos")]
    const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/tray-macos.png");
    #[cfg(not(target_os = "macos"))]
    const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/tray.png");

    let builder = TrayIconBuilder::with_id("codexhost")
        .icon(Image::from_bytes(TRAY_ICON_PNG)?)
        .tooltip("CodexHost")
        .menu(&menu)
        .show_menu_on_left_click(false);
    #[cfg(target_os = "macos")]
    let builder = builder.icon_as_template(true);
    builder
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle(), None);
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main(app, None),
            "return-home" => return_to_home(app),
            "official" => run_action(app, Launcher::open_codex),
            "web" => run_action(app, |launcher| {
                let ready = readiness::ensure_web_ready(launcher)?;
                codexhost_platform::open_external_url(ready.login_url.as_str())
                    .map_err(|error| format!("Could not open the system browser: {error}"))
            }),
            "onboarding" => show_onboarding(app),
            "connect" => show_main(app, Some("/#connect-devices")),
            "native-default" => run_action(app, |launcher| {
                launcher.set_surface(Surface::NativeShell, true)
            }),
            "official-default" => run_action(app, |launcher| {
                launcher.set_surface(Surface::CodexDesktop, true)
            }),
            "ask-default" => run_action(app, |launcher| {
                launcher.set_surface(Surface::NativeShell, false)
            }),
            "console" => run_action(app, |launcher| launcher.run(&["console"])),
            "update" => update(app),
            "quit" => quit(app),
            _ => (),
        })
        .build(app)?;
    Ok(())
}
