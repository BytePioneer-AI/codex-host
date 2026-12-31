//! Reuse Explorer's existing folder view, including background tabs on Windows 11.
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, CoCreateInstance, CoTaskMemFree, IServiceProvider,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationSelectionItemPattern, TreeScope_Children,
    TreeScope_Descendants, UIA_AutomationIdPropertyId, UIA_NamePropertyId,
    UIA_SelectionItemPatternId,
};
use windows::Win32::UI::Shell::{
    Common::ITEMIDLIST, ILFindLastID, ILIsParent, IShellBrowser, IShellWindows, IWebBrowser2,
    SHGetIDListFromObject, SHOpenFolderAndSelectItems, SID_STopLevelBrowser, SVSI_DESELECTOTHERS,
    SVSI_ENSUREVISIBLE, SVSI_FOCUSED, SVSI_SELECT, ShellWindows,
};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, GA_ROOT, GetAncestor, GetForegroundWindow, IsIconic, SW_RESTORE,
    SetForegroundWindow, ShowWindow,
};
use windows::core::{Interface, Result, w};

/// The caller keeps COM initialized and the absolute Shell item ID list alive throughout.
pub(super) unsafe fn reveal(item: *const ITEMIDLIST) -> Result<()> {
    unsafe {
        let Ok(windows) =
            CoCreateInstance::<_, IShellWindows>(&ShellWindows, None, CLSCTX_LOCAL_SERVER)
        else {
            return SHOpenFolderAndSelectItems(item, None, 0);
        };
        let count = || windows.Count().unwrap_or(0);
        let existing = count();
        let focus = |index, reuse| focus_view(&windows, index, item, reuse).unwrap_or(false);
        if (0..existing).rev().any(|i| focus(i, true)) {
            return Ok(());
        }

        // Poll only newly registered views. One final scan covers reuse or a reordered list.
        SHOpenFolderAndSelectItems(item, None, 0)?;
        let deadline = Instant::now() + Duration::from_millis(800);
        loop {
            let done = Instant::now() >= deadline;
            let start = if done { 0 } else { existing };
            if (start..count()).rev().any(|i| focus(i, false)) || done {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(60));
        }
    }
}

unsafe fn focus_view(
    windows: &IShellWindows,
    index: i32,
    item: *const ITEMIDLIST,
    reuse: bool,
) -> Result<bool> {
    unsafe {
        let window = windows.Item(&index.into())?;
        let browser: IShellBrowser = window
            .cast::<IServiceProvider>()?
            .QueryService(&SID_STopLevelBrowser)?;
        let view = browser.QueryActiveShellView()?;
        let folder = SHGetIDListFromObject(&view)?;
        let matches = ILIsParent(folder, item, true).as_bool();
        CoTaskMemFree(Some(folder.cast()));
        if !matches {
            return Ok(false);
        }

        let tab = browser.GetWindow()?;
        let frame = GetAncestor(tab, GA_ROOT);
        if frame.is_invalid() {
            return Ok(false);
        }
        // On Windows 11, background tabs share the frame and can report themselves visible.
        let active = || {
            tab == frame
                || FindWindowExW(Some(frame), None, w!("ShellTabWindowClass"), None) == Ok(tab)
        };
        if !active() {
            if !reuse {
                return Ok(false);
            }
            let target = window.cast::<IWebBrowser2>()?;
            if !select_tab(windows, frame, &target)? || !active() {
                return Ok(false);
            }
        }
        if reuse {
            let flags =
                SVSI_SELECT.0 | SVSI_DESELECTOTHERS.0 | SVSI_ENSUREVISIBLE.0 | SVSI_FOCUSED.0;
            view.SelectItem(ILFindLastID(item), flags as u32)?;
        }
        if IsIconic(frame).as_bool() {
            let _ = ShowWindow(frame, SW_RESTORE);
        }
        // Focus is best effort. Reopening after a denied foreground request creates duplicates.
        if GetForegroundWindow() != frame && !SetForegroundWindow(frame).as_bool() {
            let _ = automation().and_then(|ui| ui.ElementFromHandle(view.GetWindow()?)?.SetFocus());
        }
        Ok(true)
    }
}

fn automation() -> Result<IUIAutomation> {
    unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }
}

fn select_tab(windows: &IShellWindows, frame: HWND, target: &IWebBrowser2) -> Result<bool> {
    unsafe {
        let name = target.LocationName()?;
        // Minimized frames expose no UIA tab strip. Avoid restoring an ambiguous window.
        if IsIconic(frame).as_bool() {
            for i in 0..windows.Count()? {
                let tab = windows.Item(&i.into())?.cast::<IWebBrowser2>()?;
                if tab.HWND()?.0 == frame.0 as isize
                    && tab != *target
                    && tab.LocationName()? == name
                {
                    return Ok(false);
                }
            }
            let _ = ShowWindow(frame, SW_RESTORE);
        }
        let ui = automation()?;
        let strip = ui.ElementFromHandle(frame)?.FindFirst(
            TreeScope_Descendants,
            &ui.CreatePropertyCondition(UIA_AutomationIdPropertyId, &"TabListView".into())?,
        )?;
        let label = ui.CreatePropertyCondition(UIA_NamePropertyId, &name.into())?;
        let tabs = strip.FindAll(TreeScope_Children, &label)?;
        // Different folders may have identical display names. Do not guess by tab order.
        if tabs.Length()? != 1 {
            return Ok(false);
        }
        tabs.GetElement(0)?
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)?
            .Select()?;
        Ok(true)
    }
}
