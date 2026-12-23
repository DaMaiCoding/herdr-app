//! Mod-owned OS windows: extra native windows a mod opens outside the Herdr
//! window (`herdr.openWindow`). Used, for example, by a Windows 11 "notch"
//! bar pinned to the top-center of the screen: frameless, transparent,
//! always on top and not in the taskbar or Alt-Tab.
//!
//! GPUI already gives us most of this with `WindowKind::PopUp` (on Windows:
//! `WS_EX_TOOLWINDOW | WS_EX_TOPMOST`, no caption, shown without activating
//! when `focus` is false; on macOS an `NSPanel` at pop-up level). What GPUI
//! does not expose is moving a window after it opens, so this module calls
//! `SetWindowPos` through the raw window handle on Windows. Other platforms
//! can resize (`window.resize`), which keeps the top-left corner anchored.

use gpui::{Bounds, DisplayId, Pixels, PlatformDisplay, Window, WindowBackgroundAppearance, WindowBounds, WindowKind, WindowOptions, point, px, size};
use serde_json::{Value, json};

/// Logical pixels from the screen's top-left corner.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// Where a mod window sits on its screen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Placement {
    /// Top-center of the screen: `x` is computed from `width` (centered) and `y`
    /// is the distance from the screen's top edge (0 by default). The anchor a
    /// "notch" bar uses; resizing re-centers it.
    Notch,
    /// At `x`/`y` from the screen's top-left corner.
    Free,
}

impl Placement {
    pub fn as_str(self) -> &'static str {
        match self {
            Placement::Notch => "notch",
            Placement::Free => "free",
        }
    }
}

/// The screen a mod window opens on, in GPUI's logical pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Screen {
    /// The screen's top-left corner in GPUI's logical space (nonzero on secondary displays).
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    /// The work area (without the taskbar/dock), relative to the screen's top-left corner.
    pub work_x: f32,
    pub work_y: f32,
    pub work_width: f32,
    pub work_height: f32,
    pub scale: f32,
}

impl Screen {
    pub fn from_display(display: &dyn PlatformDisplay, scale: f32) -> Self {
        let bounds = display.bounds();
        let visible = display.visible_bounds();
        let (ox, oy) = (bounds.origin.x.as_f32(), bounds.origin.y.as_f32());
        Self {
            x: ox,
            y: oy,
            width: bounds.size.width.as_f32(),
            height: bounds.size.height.as_f32(),
            work_x: visible.origin.x.as_f32() - ox,
            work_y: visible.origin.y.as_f32() - oy,
            work_width: visible.size.width.as_f32(),
            work_height: visible.size.height.as_f32(),
            scale,
        }
    }

    /// What a mod gets as `props().screen`.
    pub fn json(&self) -> Value {
        json!({
            "width": round2(self.width),
            "height": round2(self.height),
            "scale": self.scale,
            "workArea": {
                "x": round2(self.work_x),
                "y": round2(self.work_y),
                "width": round2(self.work_width),
                "height": round2(self.work_height),
            },
        })
    }
}

/// The DPI scale of the primary screen, which mod windows open on. GPUI's
/// `PlatformDisplay` doesn't expose it, so Windows asks the OS (the same
/// `GetDpiForMonitor` call GPUI makes) and other platforms use the main
/// window's scale, a close enough stand-in for the sizing they do.
pub fn primary_scale(window: &Window) -> f32 {
    #[cfg(windows)]
    {
        let _ = window;
        win::primary_scale()
    }
    #[cfg(not(windows))]
    {
        window.scale_factor()
    }
}

const MIN_SIZE: f32 = 1.0;
const MAX_SIZE: f32 = 8192.0;
const MAX_OFFSET: f32 = 32768.0;

/// The shipped mod that draws the notch bar (defaults/mods/notch-island).
pub const NOTCH_MOD: &str = "notch-island";

/// The notch bar Herdr opens at start on Windows: the top-center of the
/// primary screen, non-activating, collapsed to the mod's small size (the
/// 163 x 30 island plus its 20 px shoulder margins on each side). Hovering
/// expands it through `setWindowFrame`.
pub fn notch_spec() -> Value {
    json!({ "mod": NOTCH_MOD, "width": 203, "height": 30, "y": 0, "noActivate": true })
}

fn round2(n: f32) -> f32 {
    (n * 100.0).round() / 100.0
}

fn number(v: Option<&Value>) -> Option<f32> {
    v.and_then(Value::as_f64).map(|n| n as f32).filter(|n| n.is_finite())
}

fn flag(spec: &Value, key: &str, default: bool) -> bool {
    spec.get(key).and_then(Value::as_bool).unwrap_or(default)
}

/// A parsed `herdr.openWindow` spec.
#[derive(Clone, Debug)]
pub struct OpenSpec {
    /// The mod folder whose view fills the window.
    pub name: String,
    pub props: Value,
    pub width: f32,
    pub height: f32,
    pub placement: Placement,
    pub x: f32,
    pub y: f32,
    pub transparent: bool,
    pub blur: bool,
    pub always_on_top: bool,
    pub focus: bool,
    pub no_activate: bool,
}

pub fn parse_spec(spec: &Value) -> Result<OpenSpec, String> {
    if !spec.is_object() {
        return Err("openWindow needs { mod: \"<folder>\", width, height }".into());
    }
    let name = spec
        .get("mod")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("openWindow needs { mod: \"<folder>\" }")?
        .to_owned();
    let placement = match spec.get("placement").and_then(Value::as_str) {
        None | Some("notch") => Placement::Notch,
        Some("free") => Placement::Free,
        Some(other) => return Err(format!("placement is \"notch\" or \"free\", not {other:?}")),
    };
    let dim = |key: &str| -> Result<f32, String> {
        let n = number(spec.get(key)).ok_or_else(|| format!("openWindow needs {key} in pixels"))?;
        if n <= 0.0 {
            return Err(format!("openWindow {key} must be greater than 0"));
        }
        Ok(n.clamp(MIN_SIZE, MAX_SIZE))
    };
    let width = dim("width")?;
    let height = dim("height")?;
    let offset = |key: &str| number(spec.get(key)).unwrap_or(0.0).clamp(-MAX_OFFSET, MAX_OFFSET);
    let props = match spec.get("props") {
        Some(p) if p.is_object() => p.clone(),
        _ => json!({}),
    };
    let blur = flag(spec, "blur", false);
    Ok(OpenSpec {
        name,
        props,
        width,
        height,
        placement,
        x: offset("x"),
        y: offset("y"),
        // Blur implies transparency; an explicit false gives an opaque window.
        transparent: flag(spec, "transparent", true) && !blur,
        blur,
        always_on_top: flag(spec, "alwaysOnTop", true),
        focus: flag(spec, "focus", false),
        no_activate: flag(spec, "noActivate", false),
    })
}

impl OpenSpec {
    /// Where the window first sits on `screen`.
    pub fn frame_on(&self, screen: &Screen) -> Frame {
        let x = match self.placement {
            Placement::Notch => (screen.width - self.width) / 2.0,
            Placement::Free => self.x,
        };
        Frame { x, y: self.y, width: self.width, height: self.height }
    }

    pub fn background(&self) -> WindowBackgroundAppearance {
        if self.blur {
            WindowBackgroundAppearance::Blurred
        } else if self.transparent {
            WindowBackgroundAppearance::Transparent
        } else {
            WindowBackgroundAppearance::Opaque
        }
    }
}

/// A partial `herdr.setWindowFrame` change.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct FrameChange {
    pub x: Option<f32>,
    pub y: Option<f32>,
    pub width: Option<f32>,
    pub height: Option<f32>,
    /// Switch between the top-center anchor ("notch") and a free position
    /// ("free"): a drag lifts a notch off the screen edge by switching to
    /// "free" with an explicit x/y, and pinning puts it back on "notch".
    pub placement: Option<Placement>,
}

pub fn parse_frame_change(v: &Value) -> FrameChange {
    FrameChange {
        x: number(v.get("x")).map(|n| n.clamp(-MAX_OFFSET, MAX_OFFSET)),
        y: number(v.get("y")).map(|n| n.clamp(-MAX_OFFSET, MAX_OFFSET)),
        width: number(v.get("width")).map(|n| n.clamp(MIN_SIZE, MAX_SIZE)),
        height: number(v.get("height")).map(|n| n.clamp(MIN_SIZE, MAX_SIZE)),
        placement: match v.get("placement").and_then(Value::as_str) {
            Some("notch") => Some(Placement::Notch),
            Some("free") => Some(Placement::Free),
            _ => None,
        },
    }
}

/// The frame after applying `change`. The placement after the change decides
/// how x is resolved: in "notch" placement `x` stays centered (a passed `x`
/// is ignored), in "free" placement it is kept (the current x when not given,
/// so lifting a notch keeps its place until the next move). Every other field
/// is replaced when given.
pub fn moved(placement: Placement, screen: &Screen, from: Frame, change: &FrameChange) -> Frame {
    let placement = change.placement.unwrap_or(placement);
    let width = change.width.unwrap_or(from.width);
    let height = change.height.unwrap_or(from.height);
    let x = match placement {
        Placement::Notch => (screen.width - width) / 2.0,
        Placement::Free => change.x.unwrap_or(from.x),
    };
    let y = change.y.unwrap_or(from.y);
    Frame { x: round2(x), y: round2(y), width: round2(width), height: round2(height) }
}

/// A clip rectangle for `herdr.setWindowRegion`: logical pixels from the
/// window's top-left; None clears the clip.
pub fn parse_region(v: &Value) -> Option<(f32, f32, f32, f32)> {
    let o = v.as_object()?;
    let x = number(o.get("x"))?;
    let y = number(o.get("y"))?;
    let width = number(o.get("width"))?;
    let height = number(o.get("height"))?;
    (width > 0.0 && height > 0.0).then_some((x, y, width, height))
}

/// Windows: clips the window (drawing and mouse hit-testing) to a rectangle
/// relative to its top-left, or restores the full window for None.
#[cfg(windows)]
pub fn apply_region(handle: isize, region: Option<(f32, f32, f32, f32)>, scale: f32) {
    win::apply_region_handle(handle, region, scale);
}

#[cfg(not(windows))]
pub fn apply_region(_handle: isize, _region: Option<(f32, f32, f32, f32)>, _scale: f32) {}

/// The opening bounds in GPUI's logical screen coordinates.
pub fn absolute_bounds(screen: &Screen, frame: &Frame) -> Bounds<Pixels> {
    Bounds {
        origin: point(px(screen.x + frame.x), px(screen.y + frame.y)),
        size: size(px(frame.width), px(frame.height)),
    }
}

/// The window options for a mod window. `PopUp`: no frame or caption, not in
/// the taskbar or Alt-Tab, above normal windows, and non-activating on macOS.
pub fn options(spec: &OpenSpec, screen: &Screen, frame: &Frame, display_id: DisplayId) -> WindowOptions {
    WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(absolute_bounds(screen, frame))),
        display_id: Some(display_id),
        titlebar: None,
        focus: spec.focus,
        show: true,
        kind: WindowKind::PopUp,
        is_movable: false,
        is_resizable: false,
        is_minimizable: false,
        // A non-activating pop-up (the notch bar) never becomes the active
        // window, so GPUI's default 30 fps cap for inactive windows would
        // throttle every hover/expand animation to ~34 ms frames. Mod windows
        // only draw on demand (notify), so lift the cap and present at vsync.
        inactive_frame_interval: None,
        app_id: Some(crate::app_id()),
        window_background: spec.background(),
        window_decorations: None,
        ..Default::default()
    }
}

/// Windows: the native handle of a mod window, to apply a frame later.
#[cfg(windows)]
pub fn native_frame_target(window: &Window) -> Option<isize> {
    win::handle(window)
}

/// Windows: moves and resizes the window to its frame in physical pixels,
/// outside the app update (a foreground task). A popup has no caption frame:
/// clearing WS_CAPTION keeps the client area equal to the outer rectangle and
/// stops DWM drawing a rounded border and shadow around the transparent
/// canvas; the restyle also removes that frame.
#[cfg(windows)]
pub fn apply_native_frame(handle: isize, screen: &Screen, frame: &Frame, always_on_top: bool, no_activate: bool) {
    win::apply_frame_handle(handle, screen, frame, always_on_top, no_activate);
}

/// Elsewhere only the size changes (the window keeps its top-left corner).
#[cfg(not(windows))]
pub fn apply_frame(window: &mut Window, _screen: &Screen, frame: &Frame, _always_on_top: bool, _no_activate: bool) {
    window.resize(size(px(frame.width), px(frame.height)));
}

/// A mod window the app holds open.
pub struct ModWindow {
    pub id: String,
    /// The window copy's instance: original props plus `window` and `screen`.
    pub inst: crate::mods::Instance,
    pub spec: OpenSpec,
    /// Its number for `mods::prepare_load`, refreshes and closing.
    pub copy: u64,
    pub root: gpui::Entity<herdr_shell::ShellRoot>,
    pub handle: gpui::WindowHandle<herdr_shell::ShellRoot>,
    /// The frame now (after `setWindowFrame` moves), relative to `screen`.
    pub frame: Frame,
    pub screen: Screen,
}

impl ModWindow {
    /// What `herdr.windows()` lists.
    pub fn json(&self) -> Value {
        json!({
            "id": self.id,
            "mod": self.inst.name,
            "placement": self.spec.placement.as_str(),
            "x": round2(self.frame.x),
            "y": round2(self.frame.y),
            "width": round2(self.frame.width),
            "height": round2(self.frame.height),
            "alwaysOnTop": self.spec.always_on_top,
        })
    }
}

#[cfg(windows)]
mod win {
    use super::{Frame, Screen};
    use gpui::Window;
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows_sys::Win32::Foundation::{HWND, POINT};
    use windows_sys::Win32::Graphics::Gdi::{HMONITOR, MONITOR_DEFAULTTOPRIMARY, MonitorFromPoint};
    use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GWL_EXSTYLE, GWL_STYLE, GetWindowLongPtrW, HWND_NOTOPMOST, HWND_TOPMOST, IsWindow, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOOWNERZORDER, SetWindowLongPtrW, SetWindowPos, USER_DEFAULT_SCREEN_DPI, WS_CAPTION, WS_EX_APPWINDOW,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_WINDOWEDGE, WS_POPUP,
    };

    /// The primary monitor's effective DPI as GPUI's `WindowsDisplay` computes it.
    pub(super) fn primary_scale() -> f32 {
        unsafe {
            let monitor: HMONITOR = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
            if monitor.is_null() {
                return 1.0;
            }
            let (mut dx, mut dy) = (0u32, 0u32);
            if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dx, &mut dy) != 0 || dx == 0 {
                return 1.0;
            }
            dx as f32 / USER_DEFAULT_SCREEN_DPI as f32
        }
    }

    fn hwnd(window: &Window) -> Option<HWND> {
        match HasWindowHandle::window_handle(window).ok()?.as_raw() {
            RawWindowHandle::Win32(h) => Some(h.hwnd.get() as HWND),
            _ => None,
        }
    }

    pub(super) fn handle(window: &Window) -> Option<isize> {
        hwnd(window).map(|h| h as isize)
    }

    /// GPUI's logical pixels to Windows' physical pixels (the same rounding
    /// `Bounds::to_device_pixels` uses when it opens the window).
    fn device(logical: f32, scale: f32) -> i32 {
        (logical * scale).round() as i32
    }

    pub(super) fn apply_frame_handle(handle: isize, screen: &Screen, frame: &Frame, always_on_top: bool, no_activate: bool) {
        let hwnd = handle as HWND;
        if unsafe { IsWindow(hwnd) } == 0 {
            return;
        }
        let x = device(screen.x + frame.x, screen.scale);
        let y = device(screen.y + frame.y, screen.scale);
        let width = device(frame.width, screen.scale).max(1);
        let height = device(frame.height, screen.scale).max(1);
        unsafe {
            // A frameless popup tool window: no taskbar button, no Alt-Tab
            // entry and no DWM caption frame around the transparent canvas.
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            let wanted_style = (style & !WS_CAPTION) | WS_POPUP;
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            let mut wanted_ex = (ex | WS_EX_TOOLWINDOW) & !WS_EX_APPWINDOW & !WS_EX_WINDOWEDGE;
            if no_activate {
                wanted_ex |= WS_EX_NOACTIVATE;
            }
            let restyled = wanted_style != style || wanted_ex != ex;
            if wanted_style != style {
                SetWindowLongPtrW(hwnd, GWL_STYLE, wanted_style as isize);
            }
            if wanted_ex != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted_ex as isize);
            }
            let after = if always_on_top { HWND_TOPMOST } else { HWND_NOTOPMOST };
            let mut flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER;
            if restyled {
                flags |= SWP_FRAMECHANGED;
            }
            SetWindowPos(hwnd, after, x, y, width, height, flags);
        }
    }

    pub(super) fn apply_region_handle(handle: isize, region: Option<(f32, f32, f32, f32)>, scale: f32) {
        use windows_sys::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject};
        use windows_sys::Win32::UI::WindowsAndMessaging::SetWindowRgn;
        let hwnd = handle as HWND;
        if unsafe { IsWindow(hwnd) } == 0 {
            return;
        }
        match region {
            None => unsafe {
                SetWindowRgn(hwnd, std::ptr::null_mut(), 1);
            },
            Some((x, y, width, height)) => {
                let l = (x * scale).round() as i32;
                let t = (y * scale).round() as i32;
                let r = l + ((width * scale).round() as i32).max(1);
                let b = t + ((height * scale).round() as i32).max(1);
                let rgn = unsafe { CreateRectRgn(l, t, r, b) };
                if !rgn.is_null() && unsafe { SetWindowRgn(hwnd, rgn, 1) } == 0 {
                    unsafe {
                        DeleteObject(rgn);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn screen(width: f32) -> Screen {
        Screen { x: 0.0, y: 0.0, width, height: 1080.0, work_x: 0.0, work_y: 0.0, work_width: width, work_height: 1032.0, scale: 1.0 }
    }

    #[test]
    fn notch_centers_at_the_top_and_recenters_on_resize() {
        let spec = parse_spec(&json!({ "mod": "island", "width": 240, "height": 36 })).unwrap();
        assert_eq!(spec.placement, Placement::Notch);
        assert!(spec.transparent);
        let s = screen(1920.0);
        let frame = spec.frame_on(&s);
        assert_eq!(frame, Frame { x: 840.0, y: 0.0, width: 240.0, height: 36.0 });
        let grown = moved(spec.placement, &s, frame, &parse_frame_change(&json!({ "width": 600, "height": 140, "x": 5 })));
        assert_eq!(grown, Frame { x: 660.0, y: 0.0, width: 600.0, height: 140.0 });
        let lowered = moved(spec.placement, &s, grown, &parse_frame_change(&json!({ "y": 8 })));
        assert_eq!(lowered, Frame { x: 660.0, y: 8.0, width: 600.0, height: 140.0 });
    }

    #[test]
    fn free_placement_honors_x_and_y() {
        let spec = parse_spec(&json!({ "mod": "island", "width": 100, "height": 50, "placement": "free", "x": 12, "y": 20 })).unwrap();
        let s = screen(1000.0);
        assert_eq!(spec.frame_on(&s), Frame { x: 12.0, y: 20.0, width: 100.0, height: 50.0 });
        let moved = moved(spec.placement, &s, spec.frame_on(&s), &parse_frame_change(&json!({ "x": 30 })));
        assert_eq!(moved, Frame { x: 30.0, y: 20.0, width: 100.0, height: 50.0 });
    }

    #[test]
    fn frame_change_can_lift_a_notch_and_dock_it_again() {
        let spec = parse_spec(&json!({ "mod": "island", "width": 200, "height": 30 })).unwrap();
        let s = screen(1000.0);
        let docked = spec.frame_on(&s);
        assert_eq!(docked.x, 400.0);
        // Lifting keeps the place when x is not given, and honors an explicit one.
        let lifted = moved(spec.placement, &s, docked, &parse_frame_change(&json!({ "placement": "free", "y": 40 })));
        assert_eq!(lifted, Frame { x: 400.0, y: 40.0, width: 200.0, height: 30.0 });
        let dragged = moved(Placement::Free, &s, lifted, &parse_frame_change(&json!({ "x": 120, "y": 50 })));
        assert_eq!(dragged, Frame { x: 120.0, y: 50.0, width: 200.0, height: 30.0 });
        // Docking again recenters on the screen and keeps width/height.
        let redocked = moved(Placement::Free, &s, dragged, &parse_frame_change(&json!({ "placement": "notch", "y": 0 })));
        assert_eq!(redocked, Frame { x: 400.0, y: 0.0, width: 200.0, height: 30.0 });
    }

    #[test]
    fn spec_flags_and_errors() {
        let blur = parse_spec(&json!({ "mod": "m", "width": 10, "height": 10, "blur": true })).unwrap();
        assert!(!blur.transparent);
        assert_eq!(blur.background(), WindowBackgroundAppearance::Blurred);
        let opaque = parse_spec(&json!({ "mod": "m", "width": 10, "height": 10, "transparent": false })).unwrap();
        assert_eq!(opaque.background(), WindowBackgroundAppearance::Opaque);
        let plain = parse_spec(&json!({ "mod": "m", "width": 10, "height": 10 })).unwrap();
        assert_eq!(plain.background(), WindowBackgroundAppearance::Transparent);
        assert!(plain.always_on_top);
        assert!(!plain.focus);
        assert!(!plain.no_activate);
        assert!(parse_spec(&json!({ "width": 1, "height": 1 })).is_err());
        assert!(parse_spec(&json!({ "mod": "m", "height": 1 })).is_err());
        assert!(parse_spec(&json!({ "mod": "m", "width": 0, "height": 1 })).is_err());
        assert!(parse_spec(&json!({ "mod": "m", "width": 1, "height": 1, "placement": "top" })).is_err());
    }

    #[test]
    fn notch_spec_is_a_top_center_non_activating_window() {
        let spec = parse_spec(&notch_spec()).unwrap();
        assert_eq!(spec.name, NOTCH_MOD);
        assert_eq!(spec.placement, Placement::Notch);
        assert!(spec.transparent && spec.always_on_top && !spec.focus && spec.no_activate && !spec.blur);
        let s = screen(1920.0);
        // The island is 163 wide with 20px shoulders on each side, docked to the top edge.
        assert_eq!(spec.frame_on(&s), Frame { x: (1920.0 - 203.0) / 2.0, y: 0.0, width: 203.0, height: 30.0 });
    }

    #[test]
    fn injected_props_and_listing() {
        let spec = parse_spec(&json!({ "mod": "m", "width": 1920, "height": 40, "props": { "a": 1 } })).unwrap();
        let s = screen(1920.0);
        assert_eq!(spec.frame_on(&s), Frame { x: 0.0, y: 0.0, width: 1920.0, height: 40.0 });
        assert_eq!(s.json()["workArea"]["height"], json!(1032.0));
    }
}
