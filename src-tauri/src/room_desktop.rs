use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

type Rect = [f64; 4];

#[derive(Clone, Default)]
pub(crate) struct RoomDesktopBounds {
    pub regions: Option<Arc<[Rect]>>,
}

impl RoomDesktopBounds {
    pub fn new(regions: Option<Vec<Rect>>) -> Self {
        let valid = |&[left, top, right, bottom]: &Rect| {
            0.0 <= left
                && left < right
                && right <= 1.0
                && 0.0 <= top
                && top < bottom
                && bottom <= 1.0
        };
        Self {
            regions: regions.map(|rects| rects.into_iter().take(32).filter(valid).collect()),
        }
    }

    pub fn over_pet(&self, x: f64, y: f64) -> Option<bool> {
        self.regions
            .as_ref()
            .map(|rects| rects.iter().any(|&rect| contains(rect, x, y)))
    }
}

fn contains([left, top, right, bottom]: Rect, x: f64, y: f64) -> bool {
    x >= left && x <= right && y >= top && y <= bottom
}

pub(crate) const PET_WIDTH: i32 = 210;
pub(crate) const PET_HEIGHT: i32 = 220;
pub(crate) const PET_RECTS: [Rect; 2] = [[0.20, 0.16, 0.80, 0.71], [0.05, 0.71, 0.93, 0.91]];
pub(crate) const PET_STATE_EVENT: &str = "kuro-room-pet-state";
pub(crate) const PET_POINTER_EVENT: &str = "kuro-room-pet-pointer";

pub(crate) fn room_pet_size(percent: i32) -> (i32, i32) {
    let width = ((PET_WIDTH * percent.clamp(20, 150) + 25) / 50).max(100);
    (width, (width * PET_HEIGHT + PET_WIDTH / 2) / PET_WIDTH)
}

pub(crate) fn physical_room_pet_size((width, height): (i32, i32), scale: f64) -> (i32, i32) {
    (
        (f64::from(width) * scale).round() as i32,
        (f64::from(height) * scale).round() as i32,
    )
}

pub(crate) fn pet_label(slot: u32) -> String {
    format!("room-cat-{slot}")
}

#[derive(Deserialize)]
pub(crate) struct RoomPetSpec {
    pub slot: u32,
    pub percent: i32,
    pub view: Value,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomPetPlan {
    pub pets: Vec<RoomPetSpec>,
    pub visible: bool,
    pub locked: bool,
}

#[derive(Default)]
pub(crate) struct RoomPetWindows {
    pub pending_sync: Mutex<HashSet<u32>>,
    plan: Mutex<Arc<RoomPetPlan>>,
}

impl RoomPetWindows {
    pub fn replace(&self, mut plan: RoomPetPlan) -> (Arc<RoomPetPlan>, Arc<RoomPetPlan>) {
        let mut slots = HashSet::new();
        plan.pets
            .retain(|pet| pet.slot > 0 && slots.len() < 11 && slots.insert(pet.slot));
        let plan = Arc::new(plan);
        let previous = std::mem::replace(&mut *self.plan.lock().unwrap(), Arc::clone(&plan));
        (previous, plan)
    }

    pub fn visible_slots(&self) -> (Vec<u32>, bool) {
        let plan = self.plan();
        let slots = if plan.visible {
            plan.pets.iter().map(|pet| pet.slot).collect()
        } else {
            Vec::new()
        };
        (slots, plan.locked)
    }

    pub fn plan(&self) -> Arc<RoomPetPlan> {
        Arc::clone(&self.plan.lock().unwrap())
    }

    pub fn view(&self, label: &str) -> Option<Value> {
        let slot = pet_slot(label)?;
        self.plan
            .lock()
            .unwrap()
            .pets
            .iter()
            .find(|pet| pet.slot == slot)
            .map(|pet| pet.view.clone())
    }

    pub fn can_drag(&self, label: &str, alt_override: bool) -> bool {
        let Some(slot) = pet_slot(label) else {
            return false;
        };
        let plan = self.plan.lock().unwrap();
        plan.visible
            && (!plan.locked || alt_override)
            && plan.pets.iter().any(|pet| pet.slot == slot)
    }
}

fn pet_slot(label: &str) -> Option<u32> {
    label.strip_prefix("room-cat-")?.parse().ok()
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn over_room_pet(x: f64, y: f64) -> bool {
    PET_RECTS.iter().any(|&rect| contains(rect, x, y))
}

pub(crate) type DesktopRect = (i32, i32, i32, i32);

pub(crate) fn fit_room_pet_origin(
    (x, y): (i32, i32),
    (width, height): (i32, i32),
    (left, top, area_w, area_h): DesktopRect,
) -> (i32, i32) {
    (
        x.clamp(left, left + (area_w - width).max(0)),
        y.clamp(top, top + (area_h - height).max(0)),
    )
}

#[derive(Clone, Copy, PartialEq, Serialize)]
pub(crate) struct RoomPetPointer {
    x: f64,
    y: f64,
    held: Option<bool>,
    interactive: bool,
    vx: f64,
    vy: f64,
}

#[derive(Default)]
pub(crate) struct RoomPetPointerTracker {
    last: HashMap<u32, ((i32, i32), RoomPetPointer)>,
}

impl RoomPetPointerTracker {
    pub fn retain(&mut self, slots: &[u32]) {
        self.last.retain(|slot, _| slots.contains(slot));
    }

    pub fn sample(
        &mut self,
        slot: u32,
        rect: DesktopRect,
        cursor: (f64, f64),
        held: Option<bool>,
        interactive: bool,
    ) -> Option<RoomPetPointer> {
        let (x, y, w, h) = rect;
        let (rel_x, rel_y) = room_pet_pointer_position(rect, cursor)?;
        let (dx, dy) = (rel_x - 0.5, rel_y - 0.42);
        // Keep the gaze direction when the pointer moves beyond the window.
        let scale = 1.0 / dx.hypot(dy).max(1.0);
        let previous = self.last.get(&slot);
        let (old_x, old_y) = previous.map_or((x, y), |(origin, _)| *origin);
        let quantize = |value: f64| (value * 100.0).round() / 100.0;
        let pointer = RoomPetPointer {
            x: quantize(0.5 + dx * scale),
            y: quantize(0.42 + dy * scale),
            interactive,
            held,
            vx: quantize((f64::from(x - old_x) * 10.0 / f64::from(w)).clamp(-2.8, 2.8)),
            vy: quantize((f64::from(y - old_y) * 10.0 / f64::from(h)).clamp(-2.8, 2.8)),
        };
        let changed = previous.is_none_or(|(_, last)| *last != pointer);
        self.last.insert(slot, ((x, y), pointer));
        changed.then_some(pointer)
    }
}

pub(crate) fn room_pet_pointer_position(
    (x, y, w, h): DesktopRect,
    (cx, cy): (f64, f64),
) -> Option<(f64, f64)> {
    (w > 0 && h > 0).then(|| {
        (
            (cx - f64::from(x)) / f64::from(w),
            (cy - f64::from(y)) / f64::from(h),
        )
    })
}

/// Find a free spot near the local cat without moving any already placed cat.
pub(crate) fn place_room_pet(
    work: DesktopRect,
    local: DesktopRect,
    size: (i32, i32),
    occupied: &[DesktopRect],
) -> (i32, i32) {
    let (x, y, width, height) = work;
    let (pet_w, pet_h) = size;
    let (local_x, local_y, local_w, local_h) = local;
    let gap = (pet_w / 15).max(6);
    let columns = (width / (pet_w + gap)).clamp(1, 64);
    let rows = (height / (pet_h + gap)).clamp(1, 64);
    let right = x + (width - pet_w - gap).max(0);
    let bottom = y + (height - pet_h - gap).max(0);
    let candidates = (0..rows).flat_map(|row| {
        (0..columns).map(move |column| {
            (
                (right - column * (pet_w + gap)).max(x),
                (bottom - row * (pet_h + gap)).max(y),
            )
        })
    });
    candidates
        .min_by_key(|&(left, top)| {
            let overlap = std::iter::once(&local)
                .chain(occupied)
                .map(|&(ox, oy, ow, oh)| {
                    let w = (left + pet_w).min(ox + ow) - left.max(ox);
                    let h = (top + pet_h).min(oy + oh) - top.max(oy);
                    i64::from(w.max(0)) * i64::from(h.max(0))
                })
                .sum::<i64>();
            let dx = i64::from(left + pet_w / 2 - (local_x + local_w / 2));
            let dy = i64::from(top + pet_h / 2 - (local_y + local_h / 2));
            (overlap, dx * dx + dy * dy)
        })
        .unwrap_or((x, y))
}
