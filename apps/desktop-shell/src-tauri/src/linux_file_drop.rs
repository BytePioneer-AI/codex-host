//! Absolute paths of folders dropped on the WebKitGTK view. WebKit hides them
//! from the page, so the shell reads the drop's URI list and hands it over.

use gtk::prelude::WidgetExt;
use webkit2gtk::WebViewExt;

use crate::drop_paths::{dropped_entries_script, is_loopback_page};

/// Watch the main window's drags. WebKitGTK keeps handling the HTML5 drop.
pub(crate) fn install(view: &webkit2gtk::WebView) {
    // Connected handlers run before WebKitGTK's own one, which requests the
    // data when a drag enters and sends the page's drop event only later, so
    // the script reaches the page first.
    view.connect_drag_data_received(|view, _context, _x, _y, data, _info, _time| {
        let uris = data.uris();
        if uris.is_empty() {
            return;
        }
        let paths = uris
            .iter()
            .filter_map(|uri| webkit2gtk::glib::filename_from_uri(uri).ok())
            .map(|(path, _host)| path);
        report(view, dropped_entries_script(paths));
    });
    // No drag-leave handler: GTK emits drag-leave just before drag-drop too.
    // Every file drag that enters reports again, so a cancelled drag's entries
    // are replaced before the next drop, and the Host checks each path anyway.
}

fn report(view: &webkit2gtk::WebView, script: String) {
    if !view.uri().is_some_and(|uri| is_loopback_page(&uri)) {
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
