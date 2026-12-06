import './roomDesk.css';
import { t } from '../i18n';
import { getKeyboardLayout } from '../keyboardLayout';
import { RoomCat } from './roomCats';
import type { RoomClient } from './roomClient';
import { ROOM_LOBBY, type RoomAction, type RoomMember, type RoomSnapshot, type RoomViewState } from './roomProtocol';

export type RoomBounds = [number, number, number, number];

interface DeskSeat {
  el: HTMLLIElement;
  name: HTMLElement;
  pet: HTMLButtonElement;
  five: HTMLButtonElement;
  effect: HTMLElement;
  effectTimer: number;
  cat: RoomCat;
}

const ANIMATED_KEYS = new Set(['a', 's', 'j', 'k', 'enter', 'space']);

export class RoomDesk {
  private state: RoomViewState = { ...ROOM_LOBBY };
  private readonly north: HTMLUListElement;
  private readonly south: HTMLUListElement;
  private readonly keyboard: HTMLButtonElement;
  private readonly seats = new Map<string, DeskSeat>();
  private readonly keys: HTMLElement[] = [];
  private readonly resizeObserver: ResizeObserver | null;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeTaps: () => void;
  private lastReactionId = '';
  private lastBounds = '';
  private keyIndex = 0;
  private lastButton: HTMLButtonElement | null = null;
  private lastClickAt = -Infinity;

  constructor(
    private readonly root: HTMLElement,
    private readonly client: RoomClient,
    private readonly isSuspended: () => boolean,
    private readonly setBounds: (bounds: RoomBounds[] | null) => void,
  ) {
    this.north = this.find<HTMLUListElement>('north');
    this.south = this.find<HTMLUListElement>('south');
    this.keyboard = this.find<HTMLButtonElement>('keyboard');
    this.keyboard.addEventListener('click', () => this.tapLocal());
    this.root.addEventListener('click', this.recordClick, true);

    const layout = getKeyboardLayout('65');
    const keybed = this.find('keys');
    for (const spec of layout.keys) {
      const key = document.createElement('span');
      key.dataset.accent = spec.accent ?? '';
      key.textContent = spec.label;
      key.style.left = `${spec.uStart / layout.totalUnits * 100}%`;
      key.style.width = `${spec.uWidth / layout.totalUnits * 100}%`;
      key.style.top = `${(spec.rowY ?? spec.row) / layout.totalRows * 100}%`;
      key.style.height = `${(spec.rowSpan ?? 1) / layout.totalRows * 100}%`;
      keybed.append(key);
      if (ANIMATED_KEYS.has(spec.id)) this.keys.push(key);
    }

    this.resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(this.fit);
    if (this.resizeObserver) this.resizeObserver.observe(root);
    else window.addEventListener('resize', this.fit);
    document.addEventListener('visibilitychange', this.refresh);
    this.unsubscribe = client.subscribe((state) => {
      this.state = state;
      this.refresh();
    });
    this.unsubscribeTaps = client.subscribeMotion((id, actions) => {
      if (actions.includes('key')) this.tap(id);
    });
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  tapLocal(): void {
    if (!this.visible || !this.state.selfId || this.state.privacy) return;
    this.tap(this.state.selfId);
    this.client.tapDesk();
  }

  tapAtPoint(x: number, y: number): void {
    if (!this.visible) return;
    const button = document.elementFromPoint(x, y)?.closest<HTMLButtonElement>('button');
    if (!button || button.disabled || !this.root.contains(button)) return;
    if (button === this.lastButton && performance.now() - this.lastClickAt < 150) return;
    button.click();
  }

  readonly refresh = (): void => {
    const { room, connection, deskActive, privacy } = this.state;
    const wasVisible = this.visible;
    const visible = Boolean(room && deskActive && !this.isSuspended() && !document.hidden);
    this.root.hidden = !visible;
    this.root.parentElement?.classList.toggle('room-desk-open', visible);
    if (!visible || !room) {
      this.clearSeats();
      this.lastReactionId = '';
      this.fit();
      return;
    }
    this.keyboard.setAttribute('aria-label', t('room.desk_keyboard'));
    this.keyboard.disabled = privacy || connection !== 'online';
    this.renderSeats(room);

    const fresh = room.activity[room.activity.length - 1];
    if (wasVisible && fresh && fresh.id !== this.lastReactionId) {
      const last = room.activity.findIndex(({ id }) => id === this.lastReactionId);
      for (const reaction of room.activity.slice(last + 1)) {
        this.react(reaction.targetId, reaction.action);
        if (reaction.action === 'high-five') this.react(reaction.authorId, reaction.action);
      }
    }
    this.lastReactionId = fresh?.id ?? '';
    this.fit();
  };

  dispose(): void {
    this.unsubscribe();
    this.unsubscribeTaps();
    this.resizeObserver?.disconnect();
    window.removeEventListener('resize', this.fit);
    document.removeEventListener('visibilitychange', this.refresh);
    this.root.removeEventListener('click', this.recordClick, true);
    this.root.hidden = true;
    this.root.parentElement?.classList.remove('room-desk-open');
    this.clearSeats();
    this.fit();
  }

  private find<T extends HTMLElement>(part: string): T {
    return this.root.querySelector<T>(`[data-desk-${part}]`)!;
  }

  private readonly recordClick = (event: MouseEvent): void => {
    this.lastButton = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    this.lastClickAt = performance.now();
  };

  private readonly fit = (): void => {
    if (!this.visible) {
      if (this.lastBounds) this.setBounds(null);
      this.lastBounds = '';
      return;
    }
    const stage = this.root.getBoundingClientRect();
    if (stage.width <= 16 || stage.height <= 16) return;
    const buttons = Array.from(this.seats.values()).flatMap(({ pet, five }) => [pet, five]);
    buttons.push(this.keyboard);
    const bounds: RoomBounds[] = [];
    const clamp = (value: number) => Math.min(1, Math.max(0, value));
    for (const button of buttons) {
      if (button.hidden || button.disabled) continue;
      const rect = button.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      bounds.push([
        clamp((rect.left - stage.left) / stage.width),
        clamp((rect.top - stage.top) / stage.height),
        clamp((rect.right - stage.left) / stage.width),
        clamp((rect.bottom - stage.top) / stage.height),
      ]);
    }
    const key = JSON.stringify(bounds);
    if (key !== this.lastBounds) {
      this.lastBounds = key;
      this.setBounds(bounds);
    }
  };

  private makeSeat(member: RoomMember): DeskSeat {
    const template = this.find<HTMLTemplateElement>('seat');
    const el = template.content.firstElementChild!.cloneNode(true) as HTMLLIElement;
    const canvas = el.querySelector('canvas')!;
    const pet = el.querySelector<HTMLButtonElement>('[data-desk-pet]')!;
    const five = el.querySelector<HTMLButtonElement>('[data-desk-five]')!;
    pet.addEventListener('click', () => {
      if (member.id !== this.state.selfId) this.client.react(member.id, 'pet');
    });
    five.addEventListener('click', () => this.client.react(member.id, 'high-five'));
    return {
      el, pet, five, name: el.querySelector<HTMLElement>('[data-desk-name]')!,
      effect: el.querySelector<HTMLElement>('[data-desk-effect]')!, effectTimer: 0,
      cat: new RoomCat(canvas, member, { catOnly: true }),
    };
  }

  private renderSeats(room: RoomSnapshot): void {
    for (const [id, seat] of this.seats) {
      if (room.members.some((member) => member.id === id)) continue;
      this.removeSeat(seat);
      this.seats.delete(id);
    }
    const ordered = [...room.members].sort((left, right) =>
      Number(right.id === this.state.selfId) - Number(left.id === this.state.selfId));
    ordered.forEach((member, index) => {
      let seat = this.seats.get(member.id);
      if (!seat) {
        seat = this.makeSeat(member);
        this.seats.set(member.id, seat);
      }
      const row = index % 2 === 0 ? this.south : this.north;
      const before = row.children.item(Math.floor(index / 2));
      if (before !== seat.el) row.insertBefore(seat.el, before);
      const self = member.id === this.state.selfId;
      const online = member.online && this.state.connection === 'online';
      seat.el.dataset.self = String(self);
      seat.el.dataset.online = String(online);
      seat.name.textContent = member.name;
      seat.name.title = `${member.name} · ${t(online ? `room.status.${member.status ?? 'online'}` : 'room.status.offline')}`;
      seat.pet.disabled = !self && !online;
      seat.pet.tabIndex = self ? -1 : 0;
      seat.five.hidden = self;
      seat.five.disabled = !online;
      seat.pet.title = self ? member.name : `${t('room.pet')} · ${member.name}`;
      seat.five.title = `${t('room.high_five')} · ${member.name}`;
      seat.pet.setAttribute('aria-label', seat.pet.title);
      seat.five.setAttribute('aria-label', seat.five.title);
      seat.cat.setVisible(true);
      seat.cat.setAppearance(member);
      seat.cat.setStatus(online ? member.status : null);
    });
  }

  private react(id: string, action: RoomAction): void {
    const seat = this.seats.get(id);
    if (!seat) return;
    seat.cat.react(action);
    window.clearTimeout(seat.effectTimer);
    seat.effect.hidden = true;
    void seat.effect.offsetWidth;
    seat.effect.textContent = action === 'pet' ? '♥' : '✦';
    seat.effect.dataset.action = action;
    seat.effect.hidden = false;
    seat.effectTimer = window.setTimeout(() => { seat.effect.hidden = true; }, 1050);
  }

  private tap(id: string): void {
    if (!this.visible) return;
    const seat = this.seats.get(id);
    if (!seat) return;
    seat.cat.tap();
    const key = this.keys[this.keyIndex++ % this.keys.length];
    key.classList.remove('is-tapped');
    void key.offsetWidth;
    key.classList.add('is-tapped');
  }

  private removeSeat(seat: DeskSeat): void {
    window.clearTimeout(seat.effectTimer);
    seat.cat.dispose();
    seat.el.remove();
  }

  private clearSeats(): void {
    for (const seat of this.seats.values()) this.removeSeat(seat);
    this.seats.clear();
  }
}
