//! Absolute paths of folders dropped on the WebKitGTK view. WebKit hides them
//! from the page, so the shell reads the drop's URI list and hands it over.

use gtk::prelude::WidgetExt;
use tauri::{AppHandle, Manager};
use webkit2gtk::{
    UserContentInjectedFrames, UserContentManagerExt, UserScript, UserScriptInjectionTime,
    WebViewExt,
};

use crate::Shell;
use crate::drop_paths::{dropped_entries_script, matches_home_origin};

/// Watch the main window's drags. WebKitGTK keeps handling the HTML5 drop.
pub(crate) fn install(view: &webkit2gtk::WebView, app: AppHandle) {
    // Connected handlers run before WebKitGTK's own one, which requests the
    // data when a drag enters and sends the page's drop event only later, so
    // the script reaches the page first.
    view.connect_drag_data_received(move |view, _context, _x, _y, data, _info, _time| {
        let uris = data.uris();
        if uris.is_empty() {
            return;
        }
        let paths = uris
            .iter()
            .filter_map(|uri| webkit2gtk::glib::filename_from_uri(uri).ok())
            .map(|(path, _host)| path);
        report(view, &app, dropped_entries_script(paths));
    });
    // No drag-leave handler: GTK emits drag-leave just before drag-drop too.
    // Every file drag that enters reports again, so a cancelled drag's entries
    // are replaced before the next drop, and the Host checks each path anyway.
}

pub(crate) fn add_document_start_script(view: &webkit2gtk::WebView, script: &str) {
    if let Some(manager) = view.user_content_manager() {
        let user_script = UserScript::new(
            script,
            UserContentInjectedFrames::TopFrame,
            UserScriptInjectionTime::Start,
            &[],
            &[],
        );
        manager.add_script(&user_script);
    }
}

fn report(view: &webkit2gtk::WebView, app: &AppHandle, script: String) {
    let allowed = app.try_state::<Shell>().is_some_and(|shell| {
        let view_state = shell.view.lock().unwrap();
        view.uri()
            .is_some_and(|uri| matches_home_origin(&uri, view_state.home_login.as_ref()))
    });
    if !allowed {
        return;
    }
    view.evaluate_javascript(
        &script,
        None,
        None,
        None::<&webkit2gtk::gio::Cancellable>,
        |_| {},
    );
}
