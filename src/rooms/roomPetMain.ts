import '../pet.css';
import './roomDesk.css';
import './roomPet.css';
import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { normalizeLanguageSetting, setActiveLocaleAsync, t } from '../i18n';
import { RoomCat } from './roomCats';
import type { RoomAction } from './roomProtocol';
import {
  ROOM_PET_EFFECT, ROOM_PET_POINTER, ROOM_PET_REACTION, ROOM_PET_STATE,
  type RoomPetEffect, type RoomPetPointer, type RoomPetView,
} from './roomPetWindows';

const root = document.querySelector<HTMLElement>('.room-pet')!;
const catButton = root.querySelector<HTMLButtonElement>('[data-room-pet]')!;
const deskButton = root.querySelector<HTMLButtonElement>('[data-room-pet-desk]')!;
const fiveButton = root.querySelector<HTMLButtonElement>('[data-room-pet-five]')!;
const name = root.querySelector<HTMLElement>('[data-room-pet-name]')!;
const effect = root.querySelector<HTMLElement>('[data-room-pet-effect]')!;
let cat: RoomCat | null = null;
let current: RoomPetView | null = null;
let effectTimer = 0;
let locale = '';
let lastNativePointer = -Infinity;
let dragSequence = 0;
let dragging = false;
let dragWatchdog = 0;

function render(view: RoomPetView): void {
  current = view;
  const { member, visible } = view;
  if (locale !== view.locale) {
    locale = view.locale;
    void setActiveLocaleAsync(normalizeLanguageSetting(locale)).then(() => {
      if (current) labelControls(current);
    });
  }
  root.hidden = !visible;
  root.dataset.online = String(member.online);
  name.textContent = member.name;
  fiveButton.hidden = !member.online;
  labelControls(view);
  if (cat) cat.setAppearance(member);
  else cat = new RoomCat(root.querySelector('canvas')!, member, { mouse: true, liveMotion: true });
  cat.setStatus(member.online ? member.status : null);
  syncVisibility();
}

function syncVisibility(): void {
  const visible = Boolean(current?.visible && !document.hidden);
  if (!visible) endDrag();
  cat?.setVisible(visible);
}

function labelControls({ member }: RoomPetView): void {
  catButton.title = `${member.name} · ${t('room.drag_pet')}`;
  catButton.setAttribute('aria-label', `${t('room.pet')} · ${member.name}`);
  deskButton.title = t('room.drag_pet');
  deskButton.setAttribute('aria-label', deskButton.title);
  fiveButton.title = `${t('room.high_five')} · ${member.name}`;
  fiveButton.setAttribute('aria-label', fiveButton.title);
}

function react(action: RoomAction): void {
  if (current?.member.online) {
    void emitTo('main', ROOM_PET_REACTION, { targetId: current.member.id, action }).catch(() => {});
  }
}

function playEffect(message: RoomPetEffect): void {
  if (!current?.visible || document.hidden) return;
  if ('actions' in message) {
    cat?.animate(message.actions);
    return;
  }
  cat?.react(message.reaction);
  window.clearTimeout(effectTimer);
  effect.hidden = true;
  void effect.offsetWidth;
  effect.textContent = message.reaction === 'pet' ? '♥' : '✦';
  effect.dataset.action = message.reaction;
  effect.hidden = false;
  effectTimer = window.setTimeout(() => { effect.hidden = true; }, 1050);
}

function startDrag(): void {
  const sequence = ++dragSequence;
  dragging = true;
  cat?.setDragging(true);
  window.clearTimeout(dragWatchdog);
  dragWatchdog = window.setTimeout(endDrag, 15_000);
  void invoke<boolean>('start_room_pet_drag').then((finished) => {
    if (finished && sequence === dragSequence) endDrag();
  }).catch((error) => {
    if (sequence === dragSequence) endDrag();
    console.warn('Could not drag room pet', error);
  });
}

function endDrag(): void {
  window.clearTimeout(dragWatchdog);
  if (!dragging) return;
  dragging = false;
  cat?.setDragging(false);
}

function followPointer(pointer: RoomPetPointer): void {
  if (!current?.visible || document.hidden) return;
  lastNativePointer = performance.now();
  if (dragging) {
    if (pointer.held === false) endDrag();
    else {
      if (pointer.held) window.clearTimeout(dragWatchdog);
      cat?.swayWhileDragging(pointer.vx, pointer.vy);
    }
  } else {
    cat?.lookAt(pointer.x, pointer.y, pointer.interactive && !pointer.held);
  }
}

async function initialize(): Promise<void> {
  const petWindow = getCurrentWindow();
  for (const button of [catButton, deskButton]) {
    let press: { id: number; x: number; y: number } | null = null;
    let dragged = false;
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      press = { id: event.pointerId, x: event.screenX, y: event.screenY };
      dragged = false;
      button.setPointerCapture(event.pointerId);
    });
    button.addEventListener('pointermove', (event) => {
      if (!press || press.id !== event.pointerId || !(event.buttons & 1) ||
          Math.hypot(event.screenX - press.x, event.screenY - press.y) < 4) return;
      press = null;
      dragged = true;
      button.releasePointerCapture(event.pointerId);
      startDrag();
    });
    button.addEventListener('lostpointercapture', () => { press = null; });
    if (button === catButton) button.addEventListener('click', (event) => {
      if (!dragged || event.detail === 0) react('pet');
    });
  }
  fiveButton.addEventListener('click', () => react('high-five'));
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointermove', (event) => {
    // Compositors that do not expose a global pointer still support local hover.
    if (dragging || performance.now() - lastNativePointer < 150) return;
    cat?.lookAt(event.clientX / window.innerWidth, event.clientY / window.innerHeight, event.buttons === 0);
  });
  document.addEventListener('visibilitychange', syncVisibility);
  root.addEventListener('contextmenu', (event) => event.preventDefault());
  const unlistenState = await listen<RoomPetView>(ROOM_PET_STATE, ({ payload }) => render(payload), { target: petWindow.label });
  const unlistenEffect = await listen<RoomPetEffect>(ROOM_PET_EFFECT, ({ payload }) => playEffect(payload), { target: petWindow.label });
  const unlistenPointer = await listen<RoomPetPointer>(ROOM_PET_POINTER, ({ payload }) => followPointer(payload), { target: petWindow.label });
  const initial = await invoke<RoomPetView | null>('get_room_pet_view');
  if (initial && !current) render(initial);
  window.addEventListener('pagehide', ({ persisted }) => {
    if (persisted) return;
    unlistenState();
    unlistenEffect();
    unlistenPointer();
    endDrag();
    cat?.dispose();
    window.clearTimeout(effectTimer);
  });
}

void initialize().catch((error) => console.warn('Could not start room pet', error));
