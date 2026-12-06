//! Absolute paths of folders dropped on the WebView2 view. WebView2 owns the
//! drop target in its browser process, so the page asks per dropped folder:
//! it posts the File with `postMessageWithAdditionalObjects`, and the shell
//! answers with that File's path.

use std::path::PathBuf;

use webview2_com::{
    ExecuteScriptCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2Controller, ICoreWebView2File,
        ICoreWebView2WebMessageReceivedEventArgs, ICoreWebView2WebMessageReceivedEventArgs2,
    },
    WebMessageReceivedEventHandler, take_pwstr,
};
use windows::core::{HSTRING, Interface, PWSTR};

use crate::drop_paths::{is_loopback_page, settle_path_script};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathRequest {
    codexhost_dropped_path: u64,
    name: String,
}

/// Answer the page's path requests. Tauri's IPC handler also sees these
/// messages and ignores them as malformed invokes.
pub(crate) fn install(controller: &ICoreWebView2Controller) -> windows::core::Result<()> {
    unsafe {
        let webview = controller.CoreWebView2()?;
        let mut token = 0;
        webview.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(|sender, args| {
                if let (Some(sender), Some(args)) = (sender, args) {
                    answer(&sender, &args);
                }
                Ok(())
            })),
            &mut token,
        )
    }
}

unsafe fn answer(webview: &ICoreWebView2, args: &ICoreWebView2WebMessageReceivedEventArgs) {
    unsafe {
        let mut source = PWSTR::null();
        if args.Source(&mut source).is_err() || !is_loopback_page(&take_pwstr(source)) {
            return;
        }
        let mut message = PWSTR::null();
        if args.TryGetWebMessageAsString(&mut message).is_err() {
            return;
        }
        let Ok(request) = serde_json::from_str::<PathRequest>(&take_pwstr(message)) else {
            return;
        };
        let script = settle_path_script(
            request.codexhost_dropped_path,
            &request.name,
            first_file_path(args),
        );
        let _ = webview.ExecuteScript(
            &HSTRING::from(script),
            &ExecuteScriptCompletedHandler::create(Box::new(|_, _| Ok(()))),
        );
    }
}

/// Path of the one File the page attached, when WebView2 reports one.
unsafe fn first_file_path(args: &ICoreWebView2WebMessageReceivedEventArgs) -> Option<PathBuf> {
    unsafe {
        let objects = args
            .cast::<ICoreWebView2WebMessageReceivedEventArgs2>()
            .ok()?
            .AdditionalObjects()
            .ok()?;
        let mut count = 0;
        objects.Count(&mut count).ok()?;
        if count != 1 {
            return None;
        }
        let file = objects
            .GetValueAtIndex(0)
            .ok()?
            .cast::<ICoreWebView2File>()
            .ok()?;
        let mut path = PWSTR::null();
        file.Path(&mut path).ok()?;
        let path = take_pwstr(path);
        (!path.is_empty()).then(|| PathBuf::from(path))
    }
}
