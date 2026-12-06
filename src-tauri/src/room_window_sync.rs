use crate::room_desktop::{
    fit_room_pet_origin, pet_label, physical_room_pet_size, place_room_pet, room_pet_size,
    DesktopRect, RoomPetPlan, RoomPetWindows, PET_STATE_EVENT,
};
use std::collections::HashSet;
use tauri::{Emitter, LogicalSize, Manager, PhysicalPosition, WebviewWindow};

pub(crate) fn client_rect(window: &WebviewWindow) -> Option<DesktopRect> {
    let pos = window
        .inner_position()
        .or_else(|_| window.outer_position())
        .ok()?;
    let size = window.inner_size().or_else(|_| window.outer_size()).ok()?;
    Some((pos.x, pos.y, size.width as i32, size.height as i32))
}

fn work_area(monitor: &tauri::Monitor) -> DesktopRect {
    let area = monitor.work_area();
    (
        area.position.x,
        area.position.y,
        area.size.width as i32,
        area.size.height as i32,
    )
}

fn resize_pet(pet: &WebviewWindow, (width, height): (i32, i32)) -> tauri::Result<()> {
    let rect = client_rect(pet);
    let monitor = pet.current_monitor().ok().flatten();
    pet.set_size(LogicalSize::new(f64::from(width), f64::from(height)))?;
    if let Some(((x, y, _, _), monitor)) = rect.zip(monitor) {
        let physical = physical_room_pet_size((width, height), monitor.scale_factor());
        let (left, top) = fit_room_pet_origin((x, y), physical, work_area(&monitor));
        if (left, top) != (x, y) {
            pet.set_position(PhysicalPosition::new(left, top))?;
        }
    }
    Ok(())
}

struct PetPlacement {
    work: DesktopRect,
    local: DesktopRect,
    scale: f64,
    occupied: Vec<DesktopRect>,
}

impl PetPlacement {
    fn new(main: &WebviewWindow, plan: &RoomPetPlan) -> Self {
        let monitor = main
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| main.primary_monitor().ok().flatten());
        let work = monitor.as_ref().map_or((0, 0, 1920, 1030), work_area);
        Self {
            work,
            local: client_rect(main).unwrap_or((work.0, work.1, 1, 1)),
            scale: monitor
                .as_ref()
                .map_or(1.0, |monitor| monitor.scale_factor()),
            occupied: plan
                .pets
                .iter()
                .filter_map(|spec| {
                    let window = main
                        .app_handle()
                        .get_webview_window(&pet_label(spec.slot))?;
                    client_rect(&window)
                })
                .collect(),
        }
    }

    fn place(&mut self, pet: &WebviewWindow, size: (i32, i32)) -> tauri::Result<()> {
        let physical = physical_room_pet_size(size, self.scale);
        let (x, y) = place_room_pet(self.work, self.local, physical, &self.occupied);
        pet.set_position(PhysicalPosition::new(x, y))?;
        self.occupied.push((x, y, physical.0, physical.1));
        Ok(())
    }
}

pub(crate) fn sync_room_pets(
    main: &WebviewWindow,
    windows: &RoomPetWindows,
    plan: RoomPetPlan,
    mut create: impl FnMut(&str, (i32, i32)) -> Result<WebviewWindow, String>,
    mut apply_input: impl FnMut(&WebviewWindow, (i32, i32), bool),
) -> Result<(), String> {
    let app = main.app_handle();
    let mut pending = windows.pending_sync.lock().unwrap();
    let retry = std::mem::take(&mut *pending);
    // Publish the view before creating windows so their first IPC request can read it.
    let (previous, plan) = windows.replace(plan);
    let mut failure = None;
    let previous_slots: HashSet<_> = previous
        .pets
        .iter()
        .map(|spec| spec.slot)
        .chain(retry.iter().copied())
        .collect();
    for slot in previous_slots {
        if plan.pets.iter().any(|spec| spec.slot == slot) {
            continue;
        }
        if let Some(pet) = app.get_webview_window(&pet_label(slot)) {
            if let Err(error) = pet.destroy() {
                pending.insert(slot);
                failure.get_or_insert_with(|| error.to_string());
            }
        }
    }

    let mut placement = None;
    for spec in &plan.pets {
        let label = pet_label(spec.slot);
        let old = previous
            .pets
            .iter()
            .find(|pet| pet.slot == spec.slot && !retry.contains(&pet.slot));
        let size = room_pet_size(spec.percent);
        let resized = old.is_none_or(|old| room_pet_size(old.percent) != size);
        let (pet, created) = if let Some(pet) = app.get_webview_window(&label) {
            if resized {
                if let Err(error) = resize_pet(&pet, size) {
                    pending.insert(spec.slot);
                    failure.get_or_insert_with(|| error.to_string());
                }
            }
            (pet, false)
        } else if plan.visible {
            let placement = placement.get_or_insert_with(|| PetPlacement::new(main, &plan));
            match create(&label, size) {
                Ok(pet) => {
                    if let Err(error) = placement.place(&pet, size) {
                        pending.insert(spec.slot);
                        failure.get_or_insert_with(|| error.to_string());
                    }
                    (pet, true)
                }
                Err(error) => {
                    failure.get_or_insert(error);
                    continue;
                }
            }
        } else {
            continue;
        };
        let visibility_changed = created || old.is_none() || plan.visible != previous.visible;
        if visibility_changed {
            let result = if plan.visible { pet.show() } else { pet.hide() };
            if let Err(error) = result {
                pending.insert(spec.slot);
                failure.get_or_insert_with(|| error.to_string());
            }
        }
        if resized || visibility_changed || plan.locked != previous.locked {
            apply_input(&pet, size, plan.locked);
        }
        if created || old.is_none_or(|old| old.view != spec.view) {
            let _ = app.emit_to(&label, PET_STATE_EVENT, &spec.view);
        }
    }
    failure.map_or(Ok(()), Err)
}

#[cfg(target_os = "linux")]
#[derive(Default)]
pub(crate) struct RoomPetTopmost(std::collections::HashMap<u32, bool>);

#[cfg(target_os = "linux")]
impl RoomPetTopmost {
    pub fn update(&mut self, app: &tauri::AppHandle, slots: &[u32], on_top: bool) {
        self.0.retain(|slot, _| slots.contains(slot));
        for &slot in slots {
            if self.0.get(&slot) != Some(&on_top) {
                if let Some(pet) = app.get_webview_window(&pet_label(slot)) {
                    if pet.set_always_on_top(on_top).is_ok() {
                        self.0.insert(slot, on_top);
                    }
                }
            }
        }
    }
}
