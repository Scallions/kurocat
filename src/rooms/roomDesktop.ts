import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { RoomClient } from './roomClient';
import type { RoomBounds, RoomDesk } from './roomDesk';
import {
  ROOM_LOBBY, type RoomAction, type RoomAppearance, type RoomPetSize, type RoomPresence, type RoomRequest, type RoomSession,
  type RoomSharing, type RoomViewState,
} from './roomProtocol';
import { ROOM_PET_REACTION, RoomPetWindows } from './roomPetWindows';
import { openTailcatRoomLink } from './roomTailcat';

const COMMAND_EVENT = 'kuro-room-command';
const STATE_EVENT = 'kuro-room-state';
const MODE_KEY = 'kuro-room-desktop-mode';

type RoomCommand =
  | { type: 'snapshot' }
  | { type: 'start'; request: RoomRequest }
  | { type: 'leave' }
  | { type: 'desk'; active: boolean }
  | { type: 'pet-size'; memberId: string; change: Partial<RoomPetSize> }
  | { type: 'sharing'; sharing: RoomSharing }
  | { type: 'reaction'; targetId: string; action: RoomAction };

export function createDesktopRoomClient(
  agent: () => Pick<RoomPresence, 'status'> & { privacy: boolean },
  appearance: () => RoomAppearance,
): RoomClient {
  const client = new RoomClient({
    agent,
    appearance,
    usage: (start, end) => invoke<number | null>('get_room_codex_usage', { start, end }),
  }, openTailcatRoomLink);
  try {
    client.setDeskActive(localStorage.getItem(MODE_KEY) === 'desk');
  } catch {
    // The main WebView can run with storage disabled.
  }

  let current: RoomViewState = { ...ROOM_LOBBY };
  let menuListening = false;
  const publish = () => { void emitTo('menu', STATE_EVENT, current).catch(() => {}); };
  client.subscribe((state) => {
    current = state;
    if (menuListening) publish();
  });
  void listen<RoomCommand>(COMMAND_EVENT, ({ payload }) => {
    switch (payload?.type) {
      case 'snapshot':
        menuListening = true;
        publish();
        break;
      case 'start':
        client.start({ ...payload.request, breed: appearance().breed ?? payload.request.breed });
        break;
      case 'leave':
        client.leave();
        break;
      case 'desk': {
        const active = payload.active === true;
        client.setDeskActive(active);
        try {
          localStorage.setItem(MODE_KEY, active ? 'desk' : 'normal');
        } catch {
          // Keep the selected layout for the current session.
        }
        break;
      }
      case 'sharing':
        client.setSharing(payload.sharing);
        break;
      case 'pet-size':
        client.setPetSize(payload.memberId, payload.change);
        break;
      case 'reaction':
        client.react(payload.targetId, payload.action);
        break;
    }
  }, { target: 'main' }).catch((error) => console.warn('Could not start KuroCat room events', error));
  void listen<{ targetId: string; action: RoomAction }>(ROOM_PET_REACTION, ({ payload }) => {
    if (payload.action === 'pet' || payload.action === 'high-five') client.react(payload.targetId, payload.action);
  }, { target: 'main' }).catch((error) => console.warn('Could not listen for room pet reactions', error));
  return client;
}

export async function connectDesktopRoomPanel(): Promise<RoomSession> {
  let state: RoomViewState = { ...ROOM_LOBBY };
  const listeners = new Set<(state: RoomViewState) => void>();
  const unlisten = await listen<RoomViewState>(STATE_EVENT, ({ payload }) => {
    state = payload;
    for (const listener of listeners) listener(state);
  }, { target: 'menu' });
  const send = (command: RoomCommand) => emitTo('main', COMMAND_EVENT, command).catch(() => {
      state = { ...state, error: 'network' };
      for (const listener of listeners) listener(state);
  });
  let sizeCommands = Promise.resolve();
  send({ type: 'snapshot' });
  // Kylin attaches its event stream asynchronously when opening a new settings window.
  const retry = window.setTimeout(() => send({ type: 'snapshot' }), 500);
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) {
      window.clearTimeout(retry);
      void Promise.resolve(unlisten()).catch(() => {});
    }
  });
  return {
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    start: (request) => send({ type: 'start', request }),
    leave: () => send({ type: 'leave' }),
    setDeskActive: (active) => send({ type: 'desk', active }),
    setPetSize: (memberId, change) => {
      sizeCommands = sizeCommands.then(() => send({ type: 'pet-size', memberId, change }));
    },
    setSharing: (sharing) => send({ type: 'sharing', sharing }),
    react: (targetId, action) => send({ type: 'reaction', targetId, action }),
  };
}

interface DesktopRoomOptions {
  suspended: () => boolean;
  updateBounds: (bounds: RoomBounds[] | null) => void;
  windowOptions: () => { locked: boolean; locale: string };
  reactSelf: (action: RoomAction) => void;
}

export class DesktopRoom {
  private readonly unsubscribe: () => void;
  private readonly unsubscribeMotion: () => void;
  private readonly petWindows = new RoomPetWindows();
  private state: RoomViewState = { ...ROOM_LOBBY };
  private desktopVisible = true;
  private desk: RoomDesk | null = null;
  private loading = false;
  private disposed = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly client: RoomClient,
    private readonly options: DesktopRoomOptions,
  ) {
    this.unsubscribe = client.subscribe((state) => {
      const previous = this.state;
      this.state = state;
      if (state.room && state.deskActive && !this.desk && !this.loading) void this.loadDesk();
      this.refreshWindows();
      if (!state.deskActive) this.reactions(previous, state);
    });
    this.unsubscribeMotion = client.subscribeMotion((id, actions) => this.petWindows.effect(id, { actions }));
    document.addEventListener('visibilitychange', this.refresh);
  }

  setDesktopVisible(visible: boolean): void {
    this.desktopVisible = visible;
    this.refresh();
  }

  private reactions(previous: RoomViewState, state: RoomViewState): void {
    if (!state.room || state.room.code !== previous.room?.code || !this.canShow()) return;
    const old = previous.room.activity[previous.room.activity.length - 1];
    const last = state.room.activity.findIndex(({ id }) => id === old?.id);
    for (const reaction of state.room.activity.slice(last + 1)) {
      this.react(reaction.targetId, reaction.action);
      if (reaction.action === 'high-five') this.react(reaction.authorId, reaction.action);
    }
  }

  private react(id: string, action: RoomAction): void {
    if (id === this.state.selfId) this.options.reactSelf(action);
    else this.petWindows.effect(id, { reaction: action });
  }

  private canShow(): boolean {
    return this.desktopVisible && !document.hidden && !this.options.suspended();
  }

  private refreshWindows(): void {
    const { locked, locale } = this.options.windowOptions();
    this.petWindows.update(this.state, this.canShow(), locked, locale);
  }

  get visible(): boolean {
    return this.desk?.visible === true;
  }

  tapLocal(): void {
    this.desk?.tapLocal();
  }

  tapAtPoint(x: number, y: number): void {
    this.desk?.tapAtPoint(x, y);
  }

  readonly refresh = (): void => {
    this.desk?.refresh();
    this.refreshWindows();
  };

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.unsubscribeMotion();
    document.removeEventListener('visibilitychange', this.refresh);
    this.desk?.dispose();
    this.petWindows.dispose();
  }

  private async loadDesk(): Promise<void> {
    this.loading = true;
    try {
      const { RoomDesk } = await import('./roomDesk');
      if (!this.disposed) this.desk = new RoomDesk(this.root, this.client, () => !this.canShow(), this.options.updateBounds);
    } catch (error) {
      console.warn('Could not render the KuroCat room on the desktop', error);
    } finally {
      this.loading = false;
    }
  }
}
