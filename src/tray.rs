//! The Windows notification area (system tray) icon. Closing Herdr's main
//! window hides it there instead of quitting: terminals in `hc`, mods and
//! their windows (the notch) keep running. The tray icon's menu brings the
//! window back, restarts Herdr, or exits it for real.

use gpui::Window;

/// Starts the notification-area icon for the main window. Windows only;
/// other platforms have their own way to hide and restore the window.
pub fn start(window: &Window) {
    #[cfg(windows)]
    imp::start(window);
    #[cfg(not(windows))]
    let _ = window;
}

/// Hides the main window in the tray; returns whether the tray took it (else
/// the caller closes the app as usual).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn hide_main(window: &Window) -> bool {
    #[cfg(windows)]
    {
        imp::hide(window)
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        false
    }
}

/// Shows the main window again if it was hidden in the tray.
pub fn show_main(window: &Window) {
    #[cfg(windows)]
    imp::show(window);
    #[cfg(not(windows))]
    let _ = window;
}

/// Removes the tray icon as the app quits.
pub fn shutdown() {
    #[cfg(windows)]
    imp::shutdown();
}

/// Follows the app's current light or dark theme in the tray menu (Windows only).
pub fn sync_theme() {
    #[cfg(windows)]
    imp::sync_theme();
}

/// Keeps the tray menu's notch toggle in step with settings.json `notch`.
pub fn sync_notch(on: bool) {
    #[cfg(windows)]
    imp::sync_notch(on);
    #[cfg(not(windows))]
    let _ = on;
}

#[cfg(windows)]
mod imp {
    use crate::mods::Request;
    use gpui::Window;
    use windows_sys::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows_sys::Win32::UI::Shell::{NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW, Shell_NotifyIconW};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DestroyWindow, DispatchMessageW,
        GWLP_HINSTANCE, GetCursorPos, GetMessageW, GetWindowLongPtrW, HICON, IDI_APPLICATION, IMAGE_ICON, IsIconic,
        IsWindowVisible, LR_DEFAULTSIZE, LR_SHARED, LoadIconW, LoadImageW, MF_CHECKED, MF_DISABLED, MF_GRAYED,
        MF_SEPARATOR, MF_STRING, MSG, PostMessageW, BringWindowToTop, PostQuitMessage, RegisterClassW,
        RegisterWindowMessageW, SW_HIDE, SW_RESTORE, SW_SHOW, SetForegroundWindow,
        ShowWindow, TPM_RETURNCMD, TPM_RIGHTBUTTON, TrackPopupMenu, TranslateMessage, WM_APP, WM_CLOSE, WM_CONTEXTMENU,
        WM_DESTROY, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_NULL, WM_RBUTTONUP, WNDCLASSW,
    };
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};

    /// uxtheme's undocumented per-process theming mode (Windows 10 1903+).
    /// Without it the shell draws popup menus in its default light theme,
    /// leaving a white frame around Herdr's dark UI.
    #[link(name = "uxtheme", kind = "raw-dylib")]
    unsafe extern "system" {
        /// 1 AllowDark, 2 ForceDark, 3 ForceLight.
        #[link_ordinal(135)]
        fn SetPreferredAppMode(mode: u32) -> u32;
        #[link_ordinal(136)]
        fn FlushMenuThemes();
    }

    /// Mouse and menu notifications from the shell arrive on this message.
    const TRAY_MSG: u32 = WM_APP + 1;
    const TRAY_ICON: u32 = 1;
    const ID_SHOW: usize = 1;
    const ID_QUIT: usize = 2;
    const ID_RESTART: usize = 3;
    const ID_NOTCH: usize = 4;

    static STARTED: AtomicBool = AtomicBool::new(false);
    static TRAY_HWND: AtomicIsize = AtomicIsize::new(0);
    static ICON: AtomicIsize = AtomicIsize::new(0);
    static TASKBAR_CREATED: AtomicU32 = AtomicU32::new(0);
    static MENU_DARK: AtomicBool = AtomicBool::new(true);
    static NOTCH_ON: AtomicBool = AtomicBool::new(true);
    static SENDER: OnceLock<async_channel::Sender<Request>> = OnceLock::new();

    /// Tells uxtheme whether the next menus should be drawn dark or light.
    fn apply_menu_mode(dark: bool) {
        unsafe {
            SetPreferredAppMode(if dark { 2 } else { 3 });
            FlushMenuThemes();
        }
    }

    /// Remembers the app's current appearance for the tray menu (popup menus
    /// get their dark or light look from uxtheme, so only the bit is needed).
    pub(super) fn sync_theme() {
        let dark = crate::settings::get().dark;
        MENU_DARK.store(dark, Ordering::Relaxed);
        apply_menu_mode(dark);
    }

    pub(super) fn sync_notch(on: bool) {
        NOTCH_ON.store(on, Ordering::Relaxed);
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    fn win_hwnd(window: &Window) -> Option<HWND> {
        match raw_window_handle::HasWindowHandle::window_handle(window).ok()?.as_raw() {
            raw_window_handle::RawWindowHandle::Win32(h) => Some(h.hwnd.get() as HWND),
            _ => None,
        }
    }

    fn add_icon(hwnd: HWND) {
        let mut nid = NOTIFYICONDATAW::default();
        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = TRAY_ICON;
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        nid.uCallbackMessage = TRAY_MSG;
        nid.hIcon = ICON.load(Ordering::Relaxed) as HICON;
        let tip = wide("Herdr");
        let n = tip.len().min(nid.szTip.len());
        nid.szTip[..n].copy_from_slice(&tip[..n]);
        unsafe {
            Shell_NotifyIconW(NIM_ADD, &nid);
        }
    }

    fn remove_icon(hwnd: HWND) {
        let mut nid = NOTIFYICONDATAW::default();
        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = TRAY_ICON;
        unsafe {
            Shell_NotifyIconW(NIM_DELETE, &nid);
        }
    }

    fn send(req: Request) {
        if let Some(tx) = SENDER.get() {
            let _ = tx.try_send(req);
        }
    }

    fn show_menu(hwnd: HWND) {
        // Keep the popup in step with Herdr's light or dark mode right now.
        apply_menu_mode(MENU_DARK.load(Ordering::Relaxed));
        let menu = unsafe { CreatePopupMenu() };
        if menu.is_null() {
            return;
        }
        let version = wide(&format!("Herdr {}", env!("CARGO_PKG_VERSION")));
        let show = wide("打开 Herdr");
        let restart = wide("重启 Herdr");
        let notch = wide("显示刘海");
        let close = wide("退出 Herdr");
        let notch_on = NOTCH_ON.load(Ordering::Relaxed);
        let mut pt = POINT { x: 0, y: 0 };
        unsafe {
            AppendMenuW(menu, MF_STRING, ID_SHOW, show.as_ptr());
            AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            AppendMenuW(menu, MF_STRING | if notch_on { MF_CHECKED } else { 0 }, ID_NOTCH, notch.as_ptr());
            AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            AppendMenuW(menu, MF_STRING | MF_DISABLED | MF_GRAYED, 0, version.as_ptr());
            AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            AppendMenuW(menu, MF_STRING, ID_RESTART, restart.as_ptr());
            AppendMenuW(menu, MF_STRING, ID_QUIT, close.as_ptr());
            GetCursorPos(&mut pt);
            // The documented tray-menu dance: make our window foreground first
            // so the menu closes on a click elsewhere; a WM_NULL afterwards
            // lets the next menu open right away (KB Q135788).
            SetForegroundWindow(hwnd);
            let cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, std::ptr::null());
            PostMessageW(hwnd, WM_NULL, 0, 0);
            DestroyMenu(menu);
            match cmd as usize {
                ID_SHOW => send(Request::TrayShow),
                ID_RESTART => send(Request::TrayRestart),
                ID_NOTCH => send(Request::TrayToggleNotch),
                ID_QUIT => send(Request::TrayQuit),
                _ => {}
            }
        }
    }

    unsafe extern "system" fn tray_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        let taskbar_created = TASKBAR_CREATED.load(Ordering::Relaxed);
        if taskbar_created != 0 && msg == taskbar_created {
            // Explorer restarted: the shell forgot the icon, add it again.
            add_icon(hwnd);
            return 0;
        }
        match msg {
            WM_CLOSE => {
                remove_icon(hwnd);
                unsafe { DestroyWindow(hwnd) };
                0
            }
            WM_DESTROY => {
                unsafe { PostQuitMessage(0) };
                0
            }
            TRAY_MSG => {
                // Version 0 callbacks: lParam is the mouse message itself.
                match lparam as u32 {
                    WM_RBUTTONUP | WM_CONTEXTMENU => show_menu(hwnd),
                    WM_LBUTTONUP | WM_LBUTTONDBLCLK => send(Request::TrayShow),
                    _ => {}
                }
                0
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }

    fn run(hinstance: isize) {
        let hinstance = hinstance as HINSTANCE;
        let class = wide("HerdrTrayWindow");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(tray_proc),
            hInstance: hinstance,
            lpszClassName: class.as_ptr(),
            ..Default::default()
        };
        unsafe {
            RegisterClassW(&wc);
        }
        // A hidden top-level window (not message-only) so Explorer's
        // "TaskbarCreated" broadcast reaches it after a restart.
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                class.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hinstance,
                std::ptr::null(),
            )
        };
        if hwnd.is_null() {
            tracing::warn!("tray: cannot create the notification window");
            STARTED.store(false, Ordering::SeqCst);
            return;
        }
        let created = wide("TaskbarCreated");
        TASKBAR_CREATED.store(unsafe { RegisterWindowMessageW(created.as_ptr()) }, Ordering::Relaxed);
        TRAY_HWND.store(hwnd as isize, Ordering::SeqCst);
        add_icon(hwnd);
        let mut msg = MSG::default();
        unsafe {
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        TRAY_HWND.store(0, Ordering::SeqCst);
    }

    pub(super) fn start(window: &Window) {
        let Some(main) = win_hwnd(window) else { return };
        if STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(tx) = crate::mods::request_sender() else {
            STARTED.store(false, Ordering::SeqCst);
            return;
        };
        let hinstance = unsafe { GetWindowLongPtrW(main, GWLP_HINSTANCE) } as HINSTANCE;
        let icon = unsafe { LoadImageW(hinstance, TRAY_ICON as usize as *const u16, IMAGE_ICON, 0, 0, LR_DEFAULTSIZE | LR_SHARED) } as HICON;
        let icon = if icon.is_null() {
            unsafe { LoadIconW(std::ptr::null_mut(), IDI_APPLICATION) }
        } else {
            icon
        };
        ICON.store(icon as isize, Ordering::Relaxed);
        let _ = SENDER.set(tx);
        let handle = hinstance as isize;
        let spawned = std::thread::Builder::new().name("herdr-tray".into()).spawn(move || run(handle));
        if let Err(e) = spawned {
            STARTED.store(false, Ordering::SeqCst);
            tracing::warn!("tray: cannot start: {e}");
        }
    }

    pub(super) fn hide(window: &Window) -> bool {
        if TRAY_HWND.load(Ordering::SeqCst) == 0 {
            return false;
        }
        let Some(hwnd) = win_hwnd(window) else { return false };
        unsafe {
            ShowWindow(hwnd, SW_HIDE);
        }
        true
    }

    pub(super) fn show(window: &Window) {
        let Some(hwnd) = win_hwnd(window) else { return };
        unsafe {
            if IsWindowVisible(hwnd) == 0 {
                ShowWindow(hwnd, SW_SHOW);
            }
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            // Restoring is not enough: a background app's window opens behind
            // the current foreground one unless it is raised and focused here.
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
    }

    pub(super) fn shutdown() {
        let hwnd = TRAY_HWND.swap(0, Ordering::SeqCst) as HWND;
        if hwnd.is_null() {
            return;
        }
        remove_icon(hwnd);
        unsafe {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
    }
}
