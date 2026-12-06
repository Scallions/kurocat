import {
  isDesktopRoomAddress, isRoomCode, normalizeRoomPetPercent, readRoomSnapshot, roomEndpoint,
  roomError, roomInvite, roomPetSizeFor, ROOM_LOBBY,
  type RoomAction, type RoomAppearance, type RoomError, type RoomLink, type RoomLinkEvents,
  type RoomMotion, type RoomOperation, type RoomPetSize,
  type RoomPresence, type RoomRequest, type RoomSession, type RoomTarget, type RoomSharing, type RoomUsage, type RoomViewState,
} from './roomProtocol';
import { readRoomAppearance, readRoomMotion } from './roomMotion.mjs';

interface UsageDay { day: string; start: string; end: string }

interface LocalPresence {
  agent: () => Pick<RoomPresence, 'status'> & { privacy: boolean };
  usage: (start: string, end: string) => Promise<number | null>;
  appearance?: () => RoomAppearance;
}

interface ResumeRequest {
  type: 'resume';
  code: string;
  id: string;
  secret: string;
}

function localUsageDay(now: Date): UsageDay {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  return {
    day: `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    start: new Date(year, month, day).toISOString(),
    end: new Date(year, month, day + 1).toISOString(),
  };
}

type TailcatDial = (address: string | undefined, events: RoomLinkEvents) => RoomLink;

function openWebSocket(endpoint: string, events: RoomLinkEvents): RoomLink {
  const url = new URL('/rooms', endpoint);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url.href);
  ws.addEventListener('open', () => events.open());
  ws.addEventListener('message', (event) => {
    if (typeof event.data === 'string') events.message(event.data);
  });
  ws.addEventListener('close', (event) => events.close(event.code === 4001 ? 'room_missing' : undefined));
  return {
    send(raw) {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(raw);
      return true;
    },
    close: () => ws.close(),
  };
}

export class RoomClient implements RoomSession {
  private state: RoomViewState = { ...ROOM_LOBBY };
  private readonly listeners = new Set<(state: RoomViewState) => void>();
  private readonly motionListeners = new Set<(memberId: string, actions: readonly RoomMotion[]) => void>();
  private link: RoomLink | null = null;
  private linkGeneration = 0;
  private target: RoomTarget | null = null;
  private isTailcatHost = false;
  private session: ResumeRequest | null = null;
  private handshake = 0;
  private retryTimer = 0;
  private retryStartedAt = 0;
  private retryDelay = 400;
  private presenceTimer = 0;
  private lastPresence = '';
  private nextUsageRead = 0;
  private lastUsageDay = '';
  private usageReadId = 0;
  private cachedUsage: RoomUsage | null = null;
  private supportsDeskTaps = false;
  private lastDeskTapAt = -Infinity;
  private supportsPetMotion = false;
  private motionTimer = 0;
  private readonly pendingMotion = new Set<RoomMotion>();
  private pointer: { x: number; y: number } | null = null;
  private pendingMove: RoomMotion | null = null;

  constructor(private readonly local?: LocalPresence, private readonly dialTailcat?: TailcatDial) {}

  subscribe(listener: (state: RoomViewState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  subscribeMotion(listener: (memberId: string, actions: readonly RoomMotion[]) => void): () => void {
    this.motionListeners.add(listener);
    return () => this.motionListeners.delete(listener);
  }

  start(request: RoomRequest): void {
    if (this.state.connection !== 'lobby') return;
    const { target, shareMotion, ...op } = request;
    if (target.kind === 'tailcat' && !this.dialTailcat) {
      return this.update({ error: 'tailcat_unavailable' });
    }
    if (target.kind === 'tailcat' && op.type === 'join' && !isDesktopRoomAddress(target.address)) {
      return this.update({ error: 'invalid_invite' });
    }
    const url = target.kind === 'relay' ? roomEndpoint(target.endpoint) : null;
    if (target.kind === 'relay' && !url) return this.update({ error: 'invalid_endpoint' });
    if (!op.name.trim() || (op.type === 'create' && !op.roomName.trim())) {
      return this.update({ error: 'invalid_name' });
    }
    if (op.type === 'join' && !isRoomCode(op.code)) {
      return this.update({ error: target.kind === 'tailcat' ? 'invalid_invite' : 'invalid_code' });
    }
    this.target = target.kind === 'relay' ? { kind: 'relay', endpoint: url!.origin } : { ...target };
    this.isTailcatHost = target.kind === 'tailcat' && op.type === 'create';
    this.update({
      connection: 'connecting', transport: target.kind, error: null,
      sharing: { ...ROOM_LOBBY.sharing, motion: Boolean(this.local) && shareMotion === true },
    });
    this.open(op);
  }

  leave(): void {
    if (this.state.connection === 'online') this.send({ type: 'leave' });
    this.reset(null);
  }

  setSharing(sharing: RoomSharing): void {
    if (!this.local || !this.session) return;
    const next = {
      status: sharing.status === true,
      usage: sharing.usage === true,
      motion: sharing.motion ?? this.state.sharing.motion,
    };
    if (!next.motion) this.clearMotion();
    const usageChanged = next.usage !== this.state.sharing.usage;
    if (usageChanged) this.clearUsage();
    this.update({ sharing: next, readingUsage: !usageChanged && this.state.readingUsage, error: null });
    this.refreshPresence();
  }

  setDeskActive(active: boolean): void {
    if (!this.local || this.state.deskActive === active) return;
    this.update({ deskActive: active });
  }

  setLocalPetPercent(percent: number): void {
    if (!this.local || !Number.isFinite(percent)) return;
    const localPetPercent = normalizeRoomPetPercent(percent);
    if (localPetPercent !== this.state.localPetPercent) this.update({ localPetPercent });
  }

  setPetSize(memberId: string, change: Partial<RoomPetSize>): void {
    if (!this.local || !change || memberId === this.state.selfId ||
        !this.state.room?.members.some(({ id }) => id === memberId)) return;
    const previous = roomPetSizeFor(this.state, memberId);
    const percent = typeof change.percent === 'number' && Number.isFinite(change.percent)
      ? normalizeRoomPetPercent(change.percent) : previous.percent;
    const followLocal = typeof change.followLocal === 'boolean' ? change.followLocal : previous.followLocal;
    if (previous.percent === percent && previous.followLocal === followLocal) return;
    this.update({
      petSizes: [
        ...this.state.petSizes.filter((size) => size.memberId !== memberId),
        { memberId, percent, followLocal },
      ],
    });
  }

  tapDesk(): void {
    if (!this.state.deskActive || !this.canShareMotion()) return;
    if (this.supportsPetMotion) {
      this.shareMotion('key');
      return;
    }
    if (!this.supportsDeskTaps) return;
    const now = performance.now();
    if (now - this.lastDeskTapAt >= 900 && this.send({ type: 'desk-tap' })) this.lastDeskTapAt = now;
  }

  shareMotion(action: RoomMotion): void {
    if (!this.supportsPetMotion || !this.canShareMotion()) return;
    if (action.startsWith('move-')) {
      if (this.pendingMove) this.pendingMotion.delete(this.pendingMove);
      this.pendingMove = action;
    }
    this.pendingMotion.add(action);
    if (!this.motionTimer) this.motionTimer = window.setTimeout(() => {
      const actions = [...this.pendingMotion];
      this.clearMotion();
      if (this.canShareMotion()) this.send({ type: 'pet-motion', actions });
    }, 160);
  }

  sharePointer(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const previous = this.pointer;
    if (!previous) {
      this.pointer = { x, y };
      return;
    }
    const dx = x - previous.x;
    const dy = y - previous.y;
    if (Math.hypot(dx, dy) < 8) return;
    this.pointer = { x, y };
    const direction = Math.abs(dx) >= Math.abs(dy)
      ? (dx < 0 ? 'move-left' : 'move-right') : (dy < 0 ? 'move-up' : 'move-down');
    this.shareMotion(direction);
  }

  react(targetId: string, action: RoomAction): void {
    if (this.state.connection !== 'online') return;
    if (this.state.error) this.update({ error: null });
    this.send({ type: 'reaction', targetId, action });
  }

  refreshPresence(): void {
    if (!this.local || this.state.connection !== 'online') return;
    const { privacy, status } = this.local.agent();
    if (privacy) this.clearMotion();
    const now = new Date();
    const date = localUsageDay(now);
    const dayChanged = this.lastUsageDay !== date.day;
    this.lastUsageDay = date.day;
    if (dayChanged) this.clearUsage();
    if (this.state.privacy !== privacy || (dayChanged && this.state.readingUsage)) {
      this.update({ privacy, readingUsage: !dayChanged && this.state.readingUsage });
    }
    const shareUsage = this.state.sharing.usage && !privacy;
    const presence = {
      type: 'presence',
      status: this.state.sharing.status && !privacy ? status : null,
      usage: shareUsage && this.cachedUsage?.day === date.day ? this.cachedUsage : null,
      appearance: this.local.appearance ? readRoomAppearance(this.local.appearance()) : undefined,
    };
    const encoded = JSON.stringify(presence);
    if (this.lastPresence !== encoded && this.link?.send(encoded)) this.lastPresence = encoded;

    if (!shareUsage || this.state.readingUsage || now.getTime() < this.nextUsageRead) return;
    this.nextUsageRead = now.getTime() + 60_000;
    const readId = ++this.usageReadId;
    this.update({ readingUsage: true });
    void this.local.usage(date.start, date.end).catch(() => null).then((tokens) => {
      if (readId !== this.usageReadId) return;
      this.cachedUsage = tokens !== null && Number.isSafeInteger(tokens) && tokens >= 0
        ? { day: date.day, tokens }
        : null;
      this.update({ readingUsage: false });
      this.refreshPresence();
    });
  }

  private clearUsage(): void {
    this.usageReadId++;
    this.cachedUsage = null;
    this.nextUsageRead = 0;
  }

  private canShareMotion(): boolean {
    return this.state.sharing.motion && this.state.connection === 'online' &&
      !this.state.privacy && !this.local?.agent().privacy &&
      Boolean(this.state.room?.members.some((member) => member.online && member.id !== this.state.selfId));
  }

  private clearMotion(): void {
    window.clearTimeout(this.motionTimer);
    this.motionTimer = 0;
    this.pendingMotion.clear();
    this.pendingMove = null;
  }

  private update(patch: Partial<RoomViewState>): void {
    if (patch.room && this.state.petSizes.length) {
      const members = new Set(patch.room.members.map(({ id }) => id));
      patch = { ...patch, petSizes: this.state.petSizes.filter(({ memberId }) => members.has(memberId)) };
    }
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  private reset(error: RoomError | null): void {
    window.clearTimeout(this.handshake);
    window.clearTimeout(this.retryTimer);
    window.clearInterval(this.presenceTimer);
    this.presenceTimer = 0;
    this.dropLink();
    this.target = null;
    this.session = null;
    this.supportsDeskTaps = false;
    this.supportsPetMotion = false;
    this.pointer = null;
    this.clearMotion();
    this.lastDeskTapAt = -Infinity;
    this.retryStartedAt = 0;
    this.retryDelay = 400;
    this.lastPresence = '';
    this.lastUsageDay = '';
    this.clearUsage();
    this.update({
      ...ROOM_LOBBY,
      deskActive: this.state.deskActive,
      localPetPercent: this.state.localPetPercent,
      error,
    });
  }

  private send(message: object): boolean {
    return this.link?.send(JSON.stringify(message)) ?? false;
  }

  private dropLink(): void {
    this.clearMotion();
    this.linkGeneration++;
    const link = this.link;
    this.link = null;
    link?.close();
  }

  private open(op: RoomOperation | ResumeRequest): void {
    const target = this.target;
    if (!target) return;
    const generation = ++this.linkGeneration;
    const current = () => this.linkGeneration === generation;
    const disconnected = (error?: RoomError) => {
      if (!current()) return;
      this.dropLink();
      window.clearTimeout(this.handshake);
      if (this.isTailcatHost || error === 'room_missing' || error === 'tailcat_unavailable') {
        this.reset(error ?? 'tailcat_network');
      } else {
        this.onDisconnected(error);
      }
    };
    const events: RoomLinkEvents = {
      open: (address) => {
        if (!current()) return;
        if (target.kind === 'tailcat' && this.isTailcatHost) {
          if (!isDesktopRoomAddress(address)) return disconnected('tailcat_network');
          this.target = { kind: 'tailcat', address };
        }
        if (target.kind === 'tailcat') {
          window.clearTimeout(this.handshake);
          this.handshake = window.setTimeout(() => disconnected('tailcat_room_timeout'), 8000);
        }
        this.send(op);
      },
      message: (raw) => {
        if (current()) this.receive(raw, op.type);
      },
      close: disconnected,
    };
    try {
      this.link = target.kind === 'tailcat'
        ? this.dialTailcat!(this.isTailcatHost ? undefined : target.address, events)
        : openWebSocket(target.endpoint, events);
    } catch {
      disconnected(target.kind === 'tailcat' ? 'tailcat_network' : 'network');
      return;
    }
    this.handshake = window.setTimeout(
      () => disconnected(target.kind === 'tailcat' ? 'tailcat_network' : 'network'),
      target.kind === 'tailcat' ? (this.isTailcatHost ? 22_000 : 36_000) : 8000,
    );
  }

  private receive(raw: string, op: 'create' | 'join' | 'resume'): void {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'error') {
      const error = roomError(message.code);
      if (this.state.connection === 'online' && error !== 'room_missing') this.update({ error });
      else this.reset(error);
      return;
    }
    if (message.type === 'desk-tap' || message.type === 'pet-motion') {
      const actions: RoomMotion[] | null = message.type === 'desk-tap' ? ['key'] : readRoomMotion(message.actions);
      if (actions?.length && this.state.connection === 'online' && message.memberId !== this.state.selfId &&
        this.state.room?.members.some((member) => member.online && member.id === message.memberId)) {
        for (const listener of this.motionListeners) listener(message.memberId, actions);
      }
      return;
    }
    if (message.type !== 'joined' && message.type !== 'room') return;
    const room = readRoomSnapshot(message.room);
    if (!room) return;
    if (message.type === 'room') {
      if (this.state.connection === 'online' && room.code === this.session?.code) this.update({ room });
      return;
    }
    if (
      this.state.connection === 'online' ||
      typeof message.id !== 'string' ||
      typeof message.secret !== 'string' || !/^[a-f0-9]{48}$/.test(message.secret) ||
      !room.members.some((member) => member.id === message.id) ||
      (op === 'resume' && (message.id !== this.session?.id || room.code !== this.session?.code))
    ) return;
    window.clearTimeout(this.handshake);
    this.retryStartedAt = 0;
    this.retryDelay = 400;
    this.session = { type: 'resume', code: room.code, id: message.id, secret: message.secret };
    this.supportsDeskTaps = message.deskTaps === true;
    this.supportsPetMotion = message.petMotion === true;
    this.lastPresence = '';
    this.update({
      connection: 'online', selfId: message.id, room, error: null,
      invite: this.target ? roomInvite(this.target, room.code) : '',
    });
    if (this.local) {
      this.refreshPresence();
      if (!this.presenceTimer) this.presenceTimer = window.setInterval(() => this.refreshPresence(), 2000);
    }
  }

  private onDisconnected(error: RoomError = 'network'): void {
    if (!this.session) return this.reset(error);
    const now = Date.now();
    if (!this.retryStartedAt) this.retryStartedAt = now;
    if (now - this.retryStartedAt > 60_000) return this.reset(error);
    this.update({ connection: 'reconnecting', error: null });
    this.retryTimer = window.setTimeout(() => {
      if (this.session) this.open(this.session);
    }, this.retryDelay);
    this.retryDelay = Math.min(5000, this.retryDelay * 2);
  }
}
