import './room.css';
import template from './roomPanel.html?raw';
import { applyDomTranslations, getActiveLocale, t } from '../i18n';
import {
  isRoomBreed, isRoomCode, parseRoomInvite, roomPetSizeFor, ROOM_BREEDS, ROOM_LOBBY,
  MAX_ROOM_PET_PERCENT, MIN_ROOM_PET_PERCENT,
  type RoomAction, type RoomBreed, type RoomMember, type RoomProfile, type RoomReaction,
  type RoomRequest, type RoomSession, type RoomTarget, type RoomViewState,
} from './roomProtocol';
import type { RoomCat } from './roomCats';

type RoomCatConstructor = typeof RoomCat;
type LobbyMode = RoomRequest['type'];

interface PanelOptions {
  session: RoomSession;
  desktop?: boolean;
  visible?: boolean;
  defaultBreed?: string;
  code?: string;
}

const PROFILE_KEY = 'kuro-room-profile';

function savedProfile(): Partial<RoomProfile> {
  try {
    const profile = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? '{}');
    return profile && typeof profile === 'object' ? profile : {};
  } catch {
    return {};
  }
}

async function copy(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Desktop WebViews and HTTP LAN pages can require the selection fallback.
    }
  }
  const field = document.createElement('textarea');
  field.className = 'room-visually-hidden';
  field.value = value;
  const focused = document.activeElement;
  document.body.append(field);
  field.select();
  try {
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus();
  }
}

interface Seat {
  el: HTMLLIElement;
  name: HTMLElement;
  self: HTMLElement;
  status: HTMLElement;
  usage: HTMLElement;
  actions: HTMLElement;
  size: HTMLElement;
  sizeRange: HTMLInputElement;
  sizeValue: HTMLOutputElement;
  followSize: HTMLInputElement;
  effect: HTMLElement;
  cat?: RoomCat;
  effectTimer: number;
}

export class RoomPanel {
  private state: RoomViewState = { ...ROOM_LOBBY };
  private readonly form: HTMLFormElement;
  private readonly name: HTMLInputElement;
  private readonly title: HTMLInputElement;
  private readonly code: HTMLInputElement;
  private readonly breed: HTMLSelectElement;
  private readonly submit: HTMLButtonElement;
  private readonly settingsHint: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly messages: HTMLElement;
  private readonly lobbyMessage: HTMLElement;
  private readonly statusToggle: HTMLInputElement;
  private readonly usageToggle: HTMLInputElement;
  private readonly motionToggle: HTMLInputElement;
  private readonly seatList: HTMLElement;
  private readonly feed: HTMLOListElement;
  private readonly copyCode: HTMLButtonElement;
  private readonly copyLink: HTMLButtonElement;
  private readonly seats = new Map<string, Seat>();
  private readonly heroCats: RoomCat[] = [];
  private catConstructor: RoomCatConstructor | null = null;
  private loadingCats: Promise<unknown> | null = null;
  private lobbyMode: LobbyMode = 'create';
  private visible: boolean;
  private roomCode = '';
  private lastReactionId = '';
  private flashText = '';
  private flashTimer = 0;
  private readonly unsubscribe: () => void;

  constructor(private readonly root: HTMLElement, private readonly options: PanelOptions) {
    root.innerHTML = template;
    this.visible = options.visible ?? true;
    this.form = this.el<HTMLFormElement>('form');
    this.name = this.el<HTMLInputElement>('name');
    this.title = this.el<HTMLInputElement>('title');
    this.code = this.el<HTMLInputElement>('code');
    this.breed = this.el<HTMLSelectElement>('breed');
    this.submit = this.el<HTMLButtonElement>('submit');
    this.settingsHint = this.el('share-hint');
    this.heading = this.el('heading');
    this.heading.tabIndex = -1;
    this.messages = this.el('message');
    this.lobbyMessage = this.el('lobby-message');
    this.statusToggle = this.el<HTMLInputElement>('share-status');
    this.usageToggle = this.el<HTMLInputElement>('share-usage');
    this.motionToggle = this.el<HTMLInputElement>('share-motion');
    this.seatList = this.el('seats');
    this.feed = this.el<HTMLOListElement>('activity');
    this.copyCode = this.el<HTMLButtonElement>('copy-code');
    this.copyLink = this.el<HTMLButtonElement>('copy-link');

    for (const id of ROOM_BREEDS) this.breed.add(new Option('', id));
    const profile = savedProfile();
    if (typeof profile.name === 'string') this.name.value = profile.name.slice(0, 24);
    this.el('breed-choice').hidden = options.desktop === true;
    this.breed.value = isRoomBreed(profile.breed) ? profile.breed
      : isRoomBreed(options.defaultBreed) ? options.defaultBreed : 'black';
    root.querySelectorAll<HTMLElement>('[data-room-desktop]').forEach((el) => {
      el.hidden = !options.desktop;
    });
    if (options.code && isRoomCode(options.code)) {
      this.code.value = options.code;
      this.lobbyMode = 'join';
    }
    this.form.addEventListener('submit', this.onSubmit);
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-room-display-mode]')) {
      button.addEventListener('click', () => options.session.setDeskActive(button.dataset.roomDisplayMode === 'desk'));
    }
    for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-room-mode]')) {
      btn.addEventListener('click', () => {
        this.lobbyMode = btn.dataset.roomMode === 'join' ? 'join' : 'create';
        this.renderLobby();
      });
    }
    this.copyCode.addEventListener('click', () => {
      if (this.state.room) void this.copyInvite(this.state.room.code, 'room.code_copied');
    });
    this.copyLink.addEventListener('click', () => {
      if (this.state.invite) void this.copyInvite(this.state.invite, 'room.invite_copied');
    });
    this.el('leave').addEventListener('click', () => this.options.session.leave());
    const share = () => {
      if (!this.state.room) return;
      this.options.session.setSharing({
        status: this.statusToggle.checked,
        usage: this.usageToggle.checked,
        motion: this.motionToggle.checked,
      });
    };
    this.statusToggle.addEventListener('change', share);
    this.usageToggle.addEventListener('change', share);
    this.motionToggle.addEventListener('change', share);

    this.unsubscribe = options.session.subscribe((state) => {
      if (this.state.room && !state.room) this.motionToggle.checked = false;
      this.state = state;
      if (this.visible) this.render();
      else this.lastReactionId = state.room?.activity[state.room.activity.length - 1]?.id ?? '';
    });
    this.refreshLocale();
    document.addEventListener('visibilitychange', this.syncCats);
    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) this.dispose();
    });
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (visible) this.render();
    else this.syncCats();
  }

  prefillInvite(value: string): void {
    this.code.value = value;
    this.lobbyMode = 'join';
    this.renderLobby();
  }

  refreshLocale(): void {
    applyDomTranslations(this.root);
    if (this.options.desktop) {
      this.el('invite-label').textContent = t('room.tailcat_invite');
      this.code.placeholder = t('room.tailcat_placeholder');
    }
    for (const option of this.breed.options) option.textContent = t(`breeds.${option.value}`);
    this.render();
  }

  private el<T extends HTMLElement = HTMLElement>(part: string): T {
    return this.root.querySelector<T>(`[data-room-${part}]`)!;
  }

  private readonly onSubmit = (event: SubmitEvent): void => {
    event.preventDefault();
    const invite = this.lobbyMode === 'join' ? parseRoomInvite(this.code.value) : { code: '' };
    const profile: RoomProfile = { name: this.name.value.trim(), breed: this.breed.value as RoomBreed };
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
    } catch {
      // A private WebView can disable storage.
    }
    const target: RoomTarget = invite.target ?? (this.options.desktop
      ? { kind: 'tailcat' }
      : { kind: 'relay', endpoint: window.location.origin });
    const options = { ...profile, target, shareMotion: this.options.desktop && this.motionToggle.checked };
    const request: RoomRequest = this.lobbyMode === 'join'
      ? { ...options, type: 'join', code: invite.code }
      : { ...options, type: 'create', roomName: this.title.value.trim() };
    this.options.session.start(request);
  };

  private async copyInvite(value: string, successKey: string): Promise<void> {
    window.clearTimeout(this.flashTimer);
    try {
      await copy(value);
      this.el('copy-fallback').hidden = true;
      this.flashText = successKey;
    } catch {
      this.flashText = 'room.copy_failed';
      this.el('copy-fallback').hidden = false;
      const field = this.el<HTMLInputElement>('copy-text');
      field.value = value;
      field.focus();
      field.select();
    }
    this.renderMessage();
    this.flashTimer = window.setTimeout(() => {
      this.flashText = '';
      this.renderMessage();
    }, 2400);
  }

  private renderLobby(): void {
    const creating = this.lobbyMode === 'create';
    const pending = this.state.connection === 'connecting';
    this.root.querySelectorAll<HTMLButtonElement>('[data-room-mode]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.roomMode === this.lobbyMode));
      btn.disabled = pending;
    });
    this.el('create-field').hidden = !creating;
    this.el('join-field').hidden = creating;
    this.title.required = creating;
    this.code.required = !creating;
    for (const el of [this.name, this.title, this.code, this.breed, this.submit]) el.disabled = pending;
    this.submit.textContent = t(pending ? 'room.connecting' : creating ? 'room.create' : 'room.join');
  }

  private render(): void {
    const room = this.state.room;
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-room-display-mode]')) {
      button.setAttribute('aria-pressed', String((button.dataset.roomDisplayMode === 'desk') === this.state.deskActive));
    }
    this.el('lobby').hidden = Boolean(room);
    this.el('active').hidden = !room;
    this.motionToggle.disabled = this.state.connection === 'connecting';
    if (room) {
      const enteringRoom = this.roomCode !== room.code;
      if (enteringRoom) this.lastReactionId = room.activity[room.activity.length - 1]?.id ?? '';
      this.roomCode = room.code;
      this.heading.textContent = room.name;
      this.copyCode.hidden = this.state.transport === 'tailcat';
      this.copyCode.textContent = room.code;
      this.copyCode.setAttribute('aria-label', t('room.copy_code_label', { code: room.code }));
      const online = room.members.filter((member) => member.online).length;
      const connection = this.el('count');
      connection.dataset.online = String(this.state.connection === 'online');
      connection.textContent = this.state.connection === 'online'
        ? t('room.online', { count: online }) : t('room.reconnecting_short');
      this.el('waiting').hidden = online > 1 || this.state.connection !== 'online';
      this.renderSeats(room.members);
      this.renderActivity(room.activity);
      this.renderSharing();
      if (enteringRoom && this.visible) this.heading.focus();
    } else {
      if (this.roomCode) {
        this.roomCode = '';
        this.lastReactionId = '';
        this.flashText = '';
        this.el('copy-fallback').hidden = true;
        this.el<HTMLInputElement>('copy-text').value = '';
        this.clearSeats();
        this.feed.textContent = '';
        if (this.visible) this.name.focus();
      }
      this.renderLobby();
    }
    this.renderMessage();
    this.syncCats();
  }

  private renderMessage(): void {
    const { error, room, connection } = this.state;
    const key = error ? `room.error.${error}` : connection === 'reconnecting'
      ? 'room.reconnecting' : this.flashText;
    const message = room ? this.messages : this.lobbyMessage;
    message.hidden = !key;
    message.textContent = key ? t(key) : '';
  }

  private renderSharing(): void {
    this.statusToggle.checked = this.state.sharing.status;
    this.usageToggle.checked = this.state.sharing.usage;
    this.motionToggle.checked = this.state.sharing.motion;
    const self = this.state.room?.members.find((member) => member.id === this.state.selfId);
    const infoKey = this.state.privacy ? 'room.privacy'
      : this.state.readingUsage ? 'room.reading_usage'
      : this.state.sharing.usage && !self?.usage ? 'room.no_usage'
      : this.state.sharing.status && self?.status == null ? 'room.no_agent'
      : 'room.sharing_hint';
    this.settingsHint.textContent = t(infoKey);
  }

  private makeSeat(id: string): Seat {
    const template = this.el<HTMLTemplateElement>('seat-template');
    const el = template.content.firstElementChild!.cloneNode(true) as HTMLLIElement;
    const get = <T extends HTMLElement = HTMLElement>(part: string) => el.querySelector<T>(`[data-room-seat-${part}]`)!;
    const seat: Seat = {
      el,
      name: get('name'),
      self: get('self'),
      status: get('status'),
      usage: get('usage'),
      actions: el.querySelector<HTMLElement>('.room-seat-actions')!,
      size: get('size'),
      sizeRange: get<HTMLInputElement>('size-range'),
      sizeValue: get<HTMLOutputElement>('percent'),
      followSize: get<HTMLInputElement>('follow-size'),
      effect: el.querySelector<HTMLElement>('.room-seat-effect')!,
      effectTimer: 0,
    };
    seat.sizeRange.min = String(MIN_ROOM_PET_PERCENT);
    seat.sizeRange.max = String(MAX_ROOM_PET_PERCENT);
    seat.sizeRange.addEventListener('input', () => { seat.sizeValue.value = `${seat.sizeRange.value}%`; });
    seat.sizeRange.addEventListener('change', () => {
      this.options.session.setPetSize(id, { percent: seat.sizeRange.valueAsNumber });
    });
    seat.followSize.addEventListener('change', () => {
      this.options.session.setPetSize(id, { followLocal: seat.followSize.checked });
    });
    applyDomTranslations(el);
    el.querySelectorAll<HTMLButtonElement>('[data-room-reaction]').forEach((btn) => {
      btn.addEventListener('click', () => this.options.session.react(id, btn.dataset.roomReaction as RoomAction));
    });
    this.seatList.append(el);
    return seat;
  }

  private renderSeats(members: RoomMember[]): void {
    for (const [id, seat] of this.seats) {
      if (members.some((member) => member.id === id)) continue;
      this.removeSeat(seat);
      this.seats.delete(id);
    }
    for (const member of members) {
      let seat = this.seats.get(member.id);
      if (!seat) {
        seat = this.makeSeat(member.id);
        this.seats.set(member.id, seat);
      }
      const self = member.id === this.state.selfId;
      const online = member.online && this.state.connection === 'online';
      seat.el.dataset.self = String(self);
      seat.el.dataset.online = String(online);
      seat.el.dataset.tone = online ? member.status ?? '' : '';
      seat.name.textContent = member.name;
      seat.self.hidden = !self;
      seat.status.textContent = t(online ? `room.status.${member.status ?? 'online'}` : 'room.status.offline');
      if (member.usage && online) {
        const tokens = member.usage.tokens.toLocaleString(getActiveLocale());
        seat.usage.textContent = t('room.tokens', { count: tokens });
        seat.usage.title = t('room.usage_title', { date: member.usage.day });
      } else {
        seat.usage.textContent = t('room.private_usage');
        seat.usage.title = t('room.usage_hidden_title');
      }
      seat.actions.hidden = self;
      seat.actions.querySelectorAll('button').forEach((btn) => {
        btn.disabled = !online;
        const key = btn.dataset.roomReaction === 'pet' ? 'room.pet' : 'room.high_five';
        btn.setAttribute('aria-label', `${t(key)} · ${member.name}`);
      });
      seat.size.hidden = !this.options.desktop || self || this.state.deskActive;
      if (!seat.size.hidden) {
        const size = roomPetSizeFor(this.state, member.id);
        const percent = String(size.followLocal ? this.state.localPetPercent : size.percent);
        seat.followSize.checked = size.followLocal;
        seat.sizeRange.disabled = size.followLocal;
        seat.sizeRange.setAttribute('aria-label', `${t('room.pet_size')} · ${member.name}`);
        seat.followSize.setAttribute('aria-label', `${t('room.follow_local_size')} · ${member.name}`);
        // Ignore unrelated room updates while the user is moving the slider.
        if (seat.sizeRange.dataset.savedPercent !== percent || size.followLocal) {
          seat.sizeRange.dataset.savedPercent = percent;
          seat.sizeRange.value = percent;
          seat.sizeValue.value = `${percent}%`;
        }
      }
      seat.cat?.setAppearance(member);
      seat.cat?.setStatus(online ? member.status : null);
    }
  }

  private renderActivity(activity: RoomReaction[]): void {
    this.el('empty-activity').hidden = activity.length > 0;
    const fresh = activity[activity.length - 1];
    if (fresh && fresh.id !== this.lastReactionId) {
      const oldIndex = activity.findIndex((event) => event.id === this.lastReactionId);
      for (const event of activity.slice(oldIndex + 1)) {
        this.playReaction(event.targetId, event.action);
        if (event.action === 'high-five') this.playReaction(event.authorId, event.action);
      }
      this.lastReactionId = fresh.id;
    }
    const keep = new Set(activity.map(({ id }) => id));
    for (const item of Array.from(this.feed.children) as HTMLElement[]) {
      if (!keep.has(item.dataset.reactionId ?? '')) item.remove();
    }
    for (const event of activity) {
      let item = (Array.from(this.feed.children) as HTMLElement[]).find((li) => li.dataset.reactionId === event.id);
      const key = event.action === 'pet' ? 'room.activity_pet' : 'room.activity_high_five';
      const message = t(key).replace(/\{(author|target)\}/g, (_, field) => field === 'author' ? event.authorName : event.targetName);
      if (!item) {
        item = document.createElement('li');
        item.dataset.reactionId = event.id;
        item.textContent = message;
        this.feed.append(item);
      } else if (item.textContent !== message) {
        item.textContent = message;
      }
    }
  }

  private playReaction(id: string, action: RoomAction): void {
    const seat = this.seats.get(id);
    if (!seat || !this.visible || document.hidden) return;
    seat.cat?.react(action);
    window.clearTimeout(seat.effectTimer);
    seat.effect.hidden = true;
    void seat.effect.offsetWidth;
    seat.effect.textContent = action === 'pet' ? '♥' : '✦';
    seat.effect.hidden = false;
    seat.effectTimer = window.setTimeout(() => { seat.effect.hidden = true; }, 1650);
  }

  private readonly syncCats = (): void => {
    const visible = this.visible && !document.hidden;
    if (visible && !this.catConstructor && !this.loadingCats) {
      this.loadingCats = import('./roomCats').then(({ RoomCat }) => {
        this.catConstructor = RoomCat;
        this.syncCats();
      }).catch((error) => console.warn('Could not render KuroCat room cats', error));
    }
    const Cat = this.catConstructor;
    const room = this.state.room;
    if (visible && !room && Cat && !this.heroCats.length) {
      this.root.querySelectorAll<HTMLCanvasElement>('[data-room-hero-cat]').forEach((canvas) => {
        this.heroCats.push(new Cat(canvas, { breed: canvas.dataset.roomHeroCat as RoomBreed }));
      });
    }
    this.heroCats.forEach((cat) => cat.setVisible(visible && !room));
    for (const member of room?.members ?? []) {
      const seat = this.seats.get(member.id);
      if (!seat) continue;
      if (visible && Cat && !seat.cat) {
        seat.cat = new Cat(seat.el.querySelector('canvas')!, member);
        seat.cat.setStatus(member.online && this.state.connection === 'online' ? member.status : null);
      }
      seat.cat?.setVisible(visible);
    }
  };

  private removeSeat(seat: Seat): void {
    window.clearTimeout(seat.effectTimer);
    seat.cat?.dispose();
    seat.el.remove();
  }

  private clearSeats(): void {
    for (const seat of this.seats.values()) this.removeSeat(seat);
    this.seats.clear();
  }

  private readonly dispose = (): void => {
    this.visible = false;
    this.unsubscribe();
    document.removeEventListener('visibilitychange', this.syncCats);
    window.clearTimeout(this.flashTimer);
    this.heroCats.forEach((cat) => cat.dispose());
    this.clearSeats();
  };
}
