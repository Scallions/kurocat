#[cfg(any(windows, target_os = "macos"))]
use crate::room_desktop::{over_room_pet, room_pet_pointer_position};
use crate::room_desktop::{
    pet_label, DesktopRect, RoomPetPlan, RoomPetPointerTracker, PET_POINTER_EVENT,
};
use crate::room_window_sync::sync_room_pets;
use crate::{AppState, APP_SHUTTING_DOWN, WEBVIEW_BROWSER_ARGS};
#[cfg(any(windows, target_os = "macos"))]
use std::collections::HashMap;
use std::sync::atomic::Ordering;
#[cfg(any(windows, target_os = "macos"))]
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

fn client_rect(window: &WebviewWindow) -> Option<DesktopRect> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{POINT, RECT};
        use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect;
        let hwnd = window.hwnd().ok()?.0 as _;
        let mut point = POINT { x: 0, y: 0 };
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if unsafe { GetClientRect(hwnd, &mut rect) != 0 && ClientToScreen(hwnd, &mut point) != 0 } {
            Some((point.x, point.y, rect.right, rect.bottom))
        } else {
            None
        }
    }
    #[cfg(not(windows))]
    {
        crate::room_window_sync::client_rect(window)
    }
}

fn create_pet(
    app: &AppHandle,
    label: &str,
    (width, height): (i32, i32),
) -> tauri::Result<WebviewWindow> {
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("room-pet.html".into()))
        .title("KuroCat")
        .inner_size(f64::from(width), f64::from(height))
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .accept_first_mouse(true)
        .visible(false)
        .additional_browser_args(WEBVIEW_BROWSER_ARGS)
        .build()?;
    #[cfg(any(windows, target_os = "macos"))]
    let _ = window.set_ignore_cursor_events(true);
    #[cfg(windows)]
    crate::win_apply_webview_low_memory(&window);
    #[cfg(target_os = "macos")]
    crate::macos_window::apply_webview_low_memory(&window);
    #[cfg(target_os = "linux")]
    {
        crate::linux_webview::apply_low_memory(&window);
        let pet = window.clone();
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Resized(_)) {
                let state = pet.state::<AppState>();
                let locked = state.room_pet_windows.plan().locked;
                apply_shape(&pet, locked);
            }
        });
    }
    Ok(window)
}

#[tauri::command]
pub(crate) async fn sync_room_pet_windows(
    window: WebviewWindow,
    plan: RoomPetPlan,
) -> Result<(), String> {
    if window.label() != "main" || APP_SHUTTING_DOWN.load(Ordering::Acquire) {
        return Ok(());
    }
    #[cfg(windows)]
    if crate::win_needs_win7_ulw() {
        return Ok(());
    }

    // Creating WebView2 windows must run off the UI thread.
    let app = window.app_handle();
    let state = app.state::<AppState>();
    sync_room_pets(
        &window,
        &state.room_pet_windows,
        plan,
        |label, size| create_pet(app, label, size).map_err(|error| error.to_string()),
        |pet, _, locked| {
            #[cfg(target_os = "linux")]
            apply_shape(pet, locked);
            #[cfg(not(target_os = "linux"))]
            let _ = (pet, locked);
        },
    )
}

#[tauri::command]
pub(crate) fn get_room_pet_view(window: WebviewWindow) -> Option<serde_json::Value> {
    window
        .state::<AppState>()
        .room_pet_windows
        .view(window.label())
}

#[tauri::command]
pub(crate) async fn start_room_pet_drag(window: WebviewWindow) -> Result<bool, String> {
    if !window
        .state::<AppState>()
        .room_pet_windows
        .can_drag(window.label(), crate::input_hook::is_alt_pressed())
    {
        return Ok(true);
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || drag_windows_pet(window))
            .await
            .map(|()| true)
            .map_err(|error| error.to_string())
    }
    #[cfg(not(windows))]
    {
        window
            .start_dragging()
            .map(|()| false)
            .map_err(|error| error.to_string())
    }
}

#[cfg(windows)]
fn drag_windows_pet(window: WebviewWindow) {
    use std::time::Duration;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, IsWindowVisible, SetWindowPos, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
    };

    let Ok(handle) = window.hwnd() else { return };
    let hwnd = handle.0 as _;
    let Some((start_x, start_y, w, h)) = client_rect(&window) else {
        return;
    };
    let Some((cursor_x, cursor_y)) = crate::get_cursor_pos(1.0) else {
        return;
    };
    let (desktop_x, desktop_y, desktop_w, desktop_h) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    let mut last = (start_x, start_y);
    while primary_button_down() && unsafe { IsWindowVisible(hwnd) } != 0 {
        if let Some((x, y)) = crate::get_cursor_pos(1.0) {
            let next = crate::clamp_pet_drag_position(
                start_x + x - cursor_x,
                start_y + y - cursor_y,
                w,
                h,
                desktop_x,
                desktop_y,
                desktop_w,
                desktop_h,
            );
            if next != last {
                let moved = unsafe {
                    SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        next.0,
                        next.1,
                        0,
                        0,
                        SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER,
                    )
                };
                if moved == 0 {
                    break;
                }
                last = next;
            }
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}

#[cfg(target_os = "linux")]
fn apply_shape(window: &WebviewWindow, locked: bool) {
    use crate::linux_webview::{
        apply_input_region, norm_box_to_logical_rect, LinuxInputRegionShape,
    };
    use crate::room_desktop::PET_RECTS;
    use gtk::prelude::WidgetExt;
    let window = window.clone();
    let _ = window.clone().run_on_main_thread(move || {
        let Ok(native) = window.gtk_window() else {
            return;
        };
        let width = native.allocated_width();
        let height = native.allocated_height();
        let shape = if locked {
            LinuxInputRegionShape::Empty
        } else {
            LinuxInputRegionShape::Rects(
                PET_RECTS
                    .into_iter()
                    .map(|rect| norm_box_to_logical_rect(rect, width, height))
                    .collect(),
            )
        };
        apply_input_region(&window, &shape);
    });
}

#[cfg(windows)]
#[derive(PartialEq)]
enum PetLayer {
    Normal,
    Topmost,
    Below(isize),
}

#[cfg(windows)]
fn update_windows_layer(
    window: &WebviewWindow,
    foreground: windows_sys::Win32::Foundation::HWND,
    (on_top, yield_on_fullscreen): (bool, bool),
    previous: Option<&PetLayer>,
) -> Option<PetLayer> {
    let hwnd = window.hwnd().ok()?.0 as _;
    let layer = if !on_top {
        PetLayer::Normal
    } else if crate::win_detect_fg_yield_action(hwnd, foreground, yield_on_fullscreen).decision
        != crate::WinFgYieldDecision::None
    {
        PetLayer::Below(foreground as isize)
    } else {
        PetLayer::Topmost
    };
    if previous == Some(&layer) {
        return None;
    }
    match layer {
        PetLayer::Below(target) => {
            let pet = window.clone();
            window
                .run_on_main_thread(move || {
                    if let Ok(handle) = pet.hwnd() {
                        crate::win_place_below_hwnd(handle.0 as _, target as _, true);
                    }
                })
                .ok()?;
        }
        PetLayer::Normal | PetLayer::Topmost => {
            window.set_always_on_top(layer == PetLayer::Topmost).ok()?;
        }
    }
    Some(layer)
}

#[derive(Default)]
pub(crate) struct RoomPetTracking {
    pointers: RoomPetPointerTracker,
    #[cfg(any(windows, target_os = "macos"))]
    ignored: HashMap<u32, bool>,
    #[cfg(windows)]
    layers: HashMap<u32, PetLayer>,
    #[cfg(target_os = "macos")]
    layers: HashMap<u32, (bool, bool, bool, bool)>,
    #[cfg(any(windows, target_os = "macos"))]
    last_stack_check: Option<Instant>,
}

impl RoomPetTracking {
    pub(crate) fn update(&mut self, app: &AppHandle, slots: &[u32], locked: bool) {
        #[cfg(any(windows, target_os = "macos"))]
        {
            self.ignored.retain(|slot, _| slots.contains(slot));
            self.layers.retain(|slot, _| slots.contains(slot));
        }
        self.pointers.retain(slots);
        if slots.is_empty() {
            return;
        }
        let locked = locked && !crate::input_hook::is_alt_pressed();
        #[cfg(any(windows, target_os = "macos"))]
        let held = Some(primary_button_down());
        #[cfg(windows)]
        let cursor = crate::get_cursor_pos(1.0).map(|(x, y)| (f64::from(x), f64::from(y)));
        #[cfg(target_os = "macos")]
        let cursor_points = crate::input_hook::macos_hook::cursor_pos_points();
        #[cfg(target_os = "linux")]
        let (cursor, held) = {
            let pointer = crate::input_hook::linux_hook::query_pointer_state();
            let position = pointer
                .map(|(x, y, _)| (x, y))
                .or_else(|| crate::get_cursor_pos(1.0));
            (
                position.map(|(x, y)| (f64::from(x), f64::from(y))),
                pointer.map(|(_, _, down)| down),
            )
        };
        #[cfg(any(windows, target_os = "macos"))]
        let stack_settings = self
            .last_stack_check
            .is_none_or(|last| last.elapsed() >= Duration::from_millis(240))
            .then(|| {
                self.last_stack_check = Some(Instant::now());
                let state = app.state::<AppState>();
                let settings = state.settings.lock().unwrap();
                (settings.always_on_top, settings.yield_on_fullscreen)
            });
        #[cfg(windows)]
        let foreground = stack_settings.map(|_| crate::win_foreground_hwnd());
        #[cfg(target_os = "macos")]
        let stack_settings = stack_settings.map(|(on_top, yield_fullscreen)| {
            (
                on_top,
                yield_fullscreen,
                crate::macos_window::is_yielded_below_remote_desktop(),
                app.state::<AppState>().menu_open.load(Ordering::Acquire),
            )
        });
        for &slot in slots {
            let label = pet_label(slot);
            let Some(window) = app.get_webview_window(&label) else {
                continue;
            };
            #[cfg(windows)]
            if let Some((foreground, settings)) = foreground.zip(stack_settings) {
                if let Some(layer) =
                    update_windows_layer(&window, foreground, settings, self.layers.get(&slot))
                {
                    self.layers.insert(slot, layer);
                }
            }
            #[cfg(target_os = "macos")]
            if let Some(layer) =
                stack_settings.filter(|layer| self.layers.get(&slot) != Some(layer))
            {
                crate::macos_window::configure_fullscreen(&window, layer.0, layer.1);
                self.layers.insert(slot, layer);
            }
            #[cfg(target_os = "macos")]
            let cursor = cursor_points.map(|(x, y)| {
                let scale = window.scale_factor().unwrap_or(1.0);
                (x * scale, y * scale)
            });
            let rect = client_rect(&window);
            if let Some((cursor, rect)) = cursor.zip(rect) {
                if let Some(pointer) = self.pointers.sample(slot, rect, cursor, held, !locked) {
                    let _ = app.emit_to(&label, PET_POINTER_EVENT, pointer);
                }
            }
            #[cfg(any(windows, target_os = "macos"))]
            {
                let over = cursor
                    .zip(rect)
                    .and_then(|(cursor, rect)| room_pet_pointer_position(rect, cursor))
                    .is_some_and(|(x, y)| over_room_pet(x, y));
                let capturing_drag = held == Some(true) && self.ignored.get(&slot) == Some(&false);
                let next = locked || (!over && !capturing_drag);
                if self.ignored.get(&slot) != Some(&next)
                    && window.set_ignore_cursor_events(next).is_ok()
                {
                    self.ignored.insert(slot, next);
                }
            }
        }
    }
}

#[cfg(windows)]
fn primary_button_down() -> bool {
    crate::input_hook::win_async_primary_button_down()
        || crate::input_hook::win_hook_left_button_down()
}

#[cfg(target_os = "macos")]
fn primary_button_down() -> bool {
    crate::input_hook::macos_hook::is_left_mouse_down()
}
