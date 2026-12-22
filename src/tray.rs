//! The Windows notification area (system tray) icon. Closing Herdr's main
//! window hides it there instead of quitting: terminals in `hc`, mods and
//! their windows (the notch) keep running. The tray icon's menu brings the
//! window back, restarts Herdr, or closes it for real.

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

#[cfg(windows)]
mod imp {
    use crate::mods::Request;
    use gpui::Window;
    use windows_sys::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        CreateFontIndirectW, CreateSolidBrush, DeleteObject, DrawTextW, FillRect, GetDC, GetTextExtentPoint32W, HDC,
        HFONT, HGDIOBJ, LOGFONTW, ReleaseDC, SelectObject, SetBkMode, SetTextColor, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE,
        DT_VCENTER, TRANSPARENT,
    };
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::Shell::{NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW, Shell_NotifyIconW};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DestroyWindow, DispatchMessageW,
        GWLP_HINSTANCE, GetCursorPos, GetMessageW, GetWindowLongPtrW, HICON, IDI_APPLICATION, IMAGE_ICON, IsIconic,
        IsWindowVisible, LR_DEFAULTSIZE, LR_SHARED, LoadIconW, LoadImageW, MENUINFO, MF_OWNERDRAW, MIM_APPLYTOSUBMENUS,
        MIM_BACKGROUND, MSG, NONCLIENTMETRICSW, PostMessageW, PostQuitMessage, RegisterClassW, RegisterWindowMessageW,
        SPI_GETNONCLIENTMETRICS, SW_HIDE, SW_RESTORE, SW_SHOW, SetForegroundWindow, SetMenuInfo, ShowWindow,
        SystemParametersInfoW, TPM_RETURNCMD, TPM_RIGHTBUTTON, TrackPopupMenu, TranslateMessage, WM_APP, WM_CLOSE,
        WM_CONTEXTMENU, WM_DESTROY, WM_DRAWITEM, WM_LBUTTONDBLCLK, WM_LBUTTONUP, WM_MEASUREITEM, WM_NULL, WM_RBUTTONUP,
        WNDCLASSW,
    };
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};

    /// Mouse and menu notifications from the shell arrive on this message.
    const TRAY_MSG: u32 = WM_APP + 1;
    const TRAY_ICON: u32 = 1;
    const ID_SHOW: usize = 1;
    const ID_QUIT: usize = 2;
    const ID_RESTART: usize = 3;

    // Win32_UI_Controls isn't enabled in Cargo.toml, so the owner-draw
    // messages' structs (same layout as DRAWITEMSTRUCT / MEASUREITEMSTRUCT)
    // live here.
    const ODT_MENU_TYPE: u32 = 1;
    const ODS_SELECTED_FLAG: u32 = 1;

    #[repr(C)]
    struct DrawItemStruct {
        ctl_type: u32,
        ctl_id: u32,
        item_id: u32,
        item_action: u32,
        item_state: u32,
        hwnd_item: HWND,
        hdc: HDC,
        rc_item: RECT,
        item_data: usize,
    }

    #[repr(C)]
    struct MeasureItemStruct {
        ctl_type: u32,
        ctl_id: u32,
        item_id: u32,
        item_width: u32,
        item_height: u32,
        item_data: usize,
    }

    static STARTED: AtomicBool = AtomicBool::new(false);
    static TRAY_HWND: AtomicIsize = AtomicIsize::new(0);
    static ICON: AtomicIsize = AtomicIsize::new(0);
    static TASKBAR_CREATED: AtomicU32 = AtomicU32::new(0);
    static SENDER: OnceLock<async_channel::Sender<Request>> = OnceLock::new();

    /// The menu is drawn by hand (WM_DRAWITEM) in the app's theme colors.
    #[derive(Clone, Copy)]
    struct Colors {
        bg: u32,
        fg: u32,
        hover: u32,
        separator: u32,
    }

    /// COLORREF is 0x00BBGGRR.
    const DARK: Colors = Colors { bg: 0x00221f1e, fg: 0x00efeeee, hover: 0x00363332, separator: 0x003c3c3e };
    const LIGHT: Colors = Colors { bg: 0x00ffffff, fg: 0x001e1b1b, hover: 0x00eeefef, separator: 0x00e6e6e6 };

    static MENU_BG: AtomicU32 = AtomicU32::new(DARK.bg);
    static MENU_FG: AtomicU32 = AtomicU32::new(DARK.fg);
    static MENU_HOVER: AtomicU32 = AtomicU32::new(DARK.hover);
    static MENU_SEPARATOR: AtomicU32 = AtomicU32::new(DARK.separator);

    impl Colors {
        fn current() -> Colors {
            Colors {
                bg: MENU_BG.load(Ordering::Relaxed),
                fg: MENU_FG.load(Ordering::Relaxed),
                hover: MENU_HOVER.load(Ordering::Relaxed),
                separator: MENU_SEPARATOR.load(Ordering::Relaxed),
            }
        }
    }

    /// One owner-drawn entry of the tray menu; its address is the item's dwItemData.
    struct MenuItem {
        id: usize,
        text: Vec<u16>,
        separator: bool,
    }

    impl MenuItem {
        fn action(id: usize, label: &str) -> Self {
            MenuItem { id, text: label.encode_utf16().collect(), separator: false }
        }

        fn separator() -> Self {
            MenuItem { id: 0, text: Vec::new(), separator: true }
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    fn rgba(v: &str) -> Option<(u8, u8, u8, u8)> {
        let h = v.trim().trim_start_matches('#');
        let n = u32::from_str_radix(h, 16).ok()?;
        match h.len() {
            6 => Some(((n >> 16) as u8, (n >> 8) as u8, n as u8, 255)),
            8 => Some(((n >> 24) as u8, (n >> 16) as u8, (n >> 8) as u8, n as u8)),
            _ => None,
        }
    }

    fn pack((r, g, b): (u8, u8, u8)) -> u32 {
        (b as u32) << 16 | (g as u32) << 8 | r as u32
    }

    /// `c` composited over the opaque color `under`, as a COLORREF.
    fn over(c: (u8, u8, u8, u8), under: (u8, u8, u8)) -> u32 {
        let a = c.3 as u32;
        let mix = |x: u8, y: u8| ((x as u32 * a + y as u32 * (255 - a) + 127) / 255) as u8;
        pack((mix(c.0, under.0), mix(c.1, under.1), mix(c.2, under.2)))
    }

    /// Picks the tray menu's colors from the app's resolved theme (`popover`,
    /// `foreground`, `selected`/`raised`, `border`), so the menu turns dark
    /// and light with the rest of Herdr.
    pub(super) fn sync_theme() {
        let settings = crate::settings::get();
        let theme = crate::settings::theme();
        let dark = settings.dark;
        let get = |key: &str| theme.get(key).and_then(|v| rgba(v));
        let under = get("popover").or_else(|| get("background")).map(|c| (c.0, c.1, c.2)).unwrap_or(if dark { (0x1e, 0x1f, 0x22) } else { (255, 255, 255) });
        let fallback = if dark { DARK } else { LIGHT };
        let bg = pack(under);
        let fg = get("foreground").map(|c| over(c, under)).unwrap_or(fallback.fg);
        let hover = get("selected")
            .or_else(|| get("raised"))
            .map(|c| over(c, under))
            .unwrap_or(fallback.hover);
        let separator = get("border").map(|c| over(c, under)).unwrap_or(fallback.separator);
        MENU_BG.store(bg, Ordering::Relaxed);
        MENU_FG.store(fg, Ordering::Relaxed);
        MENU_HOVER.store(hover, Ordering::Relaxed);
        MENU_SEPARATOR.store(separator, Ordering::Relaxed);
    }

    fn scale(hwnd: HWND) -> f32 {
        let dpi = unsafe { GetDpiForWindow(hwnd) };
        if dpi == 0 { 1.0 } else { dpi as f32 / 96.0 }
    }

    /// The system menu font, at the screen's DPI.
    unsafe fn menu_font() -> HFONT {
        let mut ncm: NONCLIENTMETRICSW = unsafe { std::mem::zeroed() };
        ncm.cbSize = std::mem::size_of::<NONCLIENTMETRICSW>() as u32;
        let ok = unsafe { SystemParametersInfoW(SPI_GETNONCLIENTMETRICS, ncm.cbSize, &mut ncm as *mut _ as *mut _, 0) };
        if ok == 0 {
            return std::ptr::null_mut();
        }
        unsafe { CreateFontIndirectW(&ncm.lfMenuFont as *const LOGFONTW) }
    }

    fn item_metrics(hwnd: HWND, item: &MenuItem) -> (i32, i32) {
        let s = scale(hwnd);
        if item.separator {
            return (1, (9.0 * s).round() as i32);
        }
        let pad = (18.0 * s).round() as i32;
        let mut size = SIZE { cx: 0, cy: 0 };
        unsafe {
            let hdc = GetDC(hwnd);
            if !hdc.is_null() {
                let font = menu_font();
                let old = if font.is_null() { std::ptr::null_mut() } else { SelectObject(hdc, font as HGDIOBJ) };
                GetTextExtentPoint32W(hdc, item.text.as_ptr(), item.text.len() as i32, &mut size);
                if !old.is_null() {
                    SelectObject(hdc, old);
                }
                if !font.is_null() {
                    DeleteObject(font as HGDIOBJ);
                }
                ReleaseDC(hwnd, hdc);
            }
        }
        let width = (size.cx + pad * 2).max((150.0 * s).round() as i32);
        let text_height = size.cy.max((15.0 * s).round() as i32);
        let height = text_height + (14.0 * s).round() as i32;
        (width, height)
    }

    unsafe fn draw_item(hwnd: HWND, dis: &DrawItemStruct, item: &MenuItem) {
        let colors = Colors::current();
        let rc = dis.rc_item;
        let back = unsafe { CreateSolidBrush(colors.bg) };
        unsafe {
            FillRect(dis.hdc, &rc, back);
        }
        if item.separator {
            let pad = (10.0 * scale(hwnd)).round() as i32;
            let mid = rc.top + (rc.bottom - rc.top) / 2;
            let line = RECT { left: rc.left + pad, top: mid, right: (rc.right - pad).max(rc.left + pad), bottom: mid + 1 };
            let brush = unsafe { CreateSolidBrush(colors.separator) };
            unsafe {
                FillRect(dis.hdc, &line, brush);
                DeleteObject(brush as HGDIOBJ);
                DeleteObject(back as HGDIOBJ);
            }
            return;
        }
        let selected = dis.item_state & ODS_SELECTED_FLAG != 0;
        if selected {
            let brush = unsafe { CreateSolidBrush(colors.hover) };
            unsafe {
                FillRect(dis.hdc, &rc, brush);
                DeleteObject(brush as HGDIOBJ);
            }
        }
        let pad = (18.0 * scale(hwnd)).round() as i32;
        let font = unsafe { menu_font() };
        let old = if font.is_null() { std::ptr::null_mut() } else { unsafe { SelectObject(dis.hdc, font as HGDIOBJ) } };
        unsafe {
            SetBkMode(dis.hdc, TRANSPARENT as i32);
            SetTextColor(dis.hdc, colors.fg);
            let mut text_rc = rc;
            text_rc.left += pad;
            DrawTextW(
                dis.hdc,
                item.text.as_ptr(),
                item.text.len() as i32,
                &mut text_rc,
                DT_SINGLELINE | DT_VCENTER | DT_LEFT | DT_NOPREFIX,
            );
            if !old.is_null() {
                SelectObject(dis.hdc, old);
            }
            if !font.is_null() {
                DeleteObject(font as HGDIOBJ);
            }
            DeleteObject(back as HGDIOBJ);
        }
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
        let menu = unsafe { CreatePopupMenu() };
        if menu.is_null() {
            return;
        }
        // Boxed so the pointers handed to the menu stay put until it closes.
        let items: Vec<Box<MenuItem>> = vec![
            Box::new(MenuItem::action(ID_SHOW, "显示 Herdr")),
            Box::new(MenuItem::action(ID_RESTART, "重启 Herdr")),
            Box::new(MenuItem::separator()),
            Box::new(MenuItem::action(ID_QUIT, "关闭 Herdr")),
        ];
        let colors = Colors::current();
        let back = unsafe { CreateSolidBrush(colors.bg) };
        let info = MENUINFO {
            cbSize: std::mem::size_of::<MENUINFO>() as u32,
            fMask: MIM_BACKGROUND | MIM_APPLYTOSUBMENUS,
            dwStyle: 0,
            cyMax: 0,
            hbrBack: back,
            dwContextHelpID: 0,
            dwMenuData: 0,
        };
        let mut pt = POINT { x: 0, y: 0 };
        unsafe {
            for item in &items {
                AppendMenuW(menu, MF_OWNERDRAW, item.id, &**item as *const MenuItem as *const u16);
            }
            SetMenuInfo(menu, &info);
            GetCursorPos(&mut pt);
            // The documented tray-menu dance: make our window foreground first
            // so the menu closes on a click elsewhere; a WM_NULL afterwards
            // lets the next menu open right away (KB Q135788).
            SetForegroundWindow(hwnd);
            let cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, std::ptr::null());
            PostMessageW(hwnd, WM_NULL, 0, 0);
            DestroyMenu(menu);
            if !back.is_null() {
                DeleteObject(back as HGDIOBJ);
            }
            match cmd as usize {
                ID_SHOW => send(Request::TrayShow),
                ID_RESTART => send(Request::TrayRestart),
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
            WM_MEASUREITEM => {
                let mis = lparam as *mut MeasureItemStruct;
                if !mis.is_null() && unsafe { (*mis).ctl_type } == ODT_MENU_TYPE {
                    let item = unsafe { (*mis).item_data } as *const MenuItem;
                    if !item.is_null() {
                        let (width, height) = item_metrics(hwnd, unsafe { &*item });
                        unsafe {
                            (*mis).item_width = width as u32;
                            (*mis).item_height = height as u32;
                        }
                        return 1;
                    }
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            WM_DRAWITEM => {
                let dis = lparam as *const DrawItemStruct;
                if !dis.is_null() && unsafe { (*dis).ctl_type } == ODT_MENU_TYPE {
                    let item = unsafe { (*dis).item_data } as *const MenuItem;
                    if !item.is_null() {
                        unsafe { draw_item(hwnd, &*dis, &*item) };
                        return 1;
                    }
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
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
