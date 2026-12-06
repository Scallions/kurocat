import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createRoomHub } from './roomHub.mjs';
import { isDesktopRoomAddress, type RoomError, type RoomLink, type RoomLinkEvents } from './roomProtocol';

type TunnelEvent =
  | { type: 'ready'; address?: string }
  | { type: 'open'; peer: string }
  | { type: 'frame'; peer?: string; data: string }
  | { type: 'close'; peer: string }
  | { type: 'failed'; code?: 'tailcat_relay_timeout' | 'room_lan_unreachable' | 'invalid_invite' }
  | { type: 'closed' };

const TUNNEL_EVENT = 'kuro-room-tunnel';
let runSequence = 0;
let control = Promise.resolve();

// Serialize writes and stop/start calls through both native IPC implementations.
function ordered<T>(call: () => Promise<T>): Promise<T> {
  const result = control.then(call);
  control = result.then(() => {}, () => {});
  return result;
}

export function openTailcatRoomLink(address: string | undefined, events: RoomLinkEvents): RoomLink {
  const run = ++runSequence;
  const hub = address ? null : createRoomHub((size) => crypto.getRandomValues(new Uint8Array(size)), 1);
  type Peer = ReturnType<NonNullable<typeof hub>['connect']>;
  let self: Peer | null = null;
  const peers = new Map<string, Peer>();
  let sweep = 0;
  let alive = true;
  let ready = false;
  let leaving = false;

  const cleanup = () => {
    if (!alive) return;
    if (leaving && hub) {
      const message = JSON.stringify({ type: 'error', code: 'room_missing' });
      for (const peer of peers.keys()) write('frame', peer, message);
    }
    alive = false;
    window.clearInterval(sweep);
    self?.disconnect();
    for (const peer of peers.values()) peer.disconnect();
    peers.clear();
    void listening.then((unlisten) => unlisten()).catch(() => {});
    void ordered(async () => {
      // Let the final room message reach its peers before closing the pipe.
      if (leaving) await new Promise((resolve) => window.setTimeout(resolve, 350));
      await invoke('stop_room_tunnel', { run });
    }).catch(() => {});
  };
  const fail = (error: RoomError) => {
    if (!alive) return;
    cleanup();
    events.close(error);
  };
  const write = (type: 'frame' | 'close', peer?: string, data?: string) => {
    if (!alive) return;
    void ordered(() => invoke('write_room_tunnel', { input: { run, type, peer, data } }))
      .catch(() => fail('tailcat_network'));
  };

  const listening = listen<{ run: number; event: TunnelEvent }>(TUNNEL_EVENT, ({ payload }) => {
    if (!alive || payload.run !== run) return;
    const event = payload.event;
    switch (event.type) {
      case 'ready':
        if (ready) return;
        if (hub) {
          if (!isDesktopRoomAddress(event.address)) return fail('tailcat_network');
          self = hub.connect({
            send: (raw) => {
              void Promise.resolve().then(() => { if (alive) events.message(raw); });
            },
            close: () => { void Promise.resolve().then(() => fail('tailcat_network')); },
          });
          sweep = window.setInterval(hub.expireDisconnectedMembers, 5000);
        }
        ready = true;
        events.open(event.address);
        break;
      case 'open':
        if (ready && hub && !peers.has(event.peer)) {
          const peer = event.peer;
          peers.set(peer, hub.connect({
            send: (raw) => write('frame', peer, raw),
            close: () => write('close', peer),
          }, false));
        }
        break;
      case 'frame':
        if (!ready) return;
        if (hub) {
          if (event.peer) peers.get(event.peer)?.receive(event.data);
        } else {
          events.message(event.data);
        }
        break;
      case 'close':
        peers.get(event.peer)?.disconnect();
        peers.delete(event.peer);
        break;
      case 'failed':
        fail(event.code ?? 'tailcat_network');
        break;
      case 'closed':
        fail(ready ? 'tailcat_network' : 'tailcat_unavailable');
        break;
    }
  }, { target: 'main' });

  void listening.then(() => ordered(async () => {
    if (alive) await invoke('start_room_tunnel', {
      input: { run, mode: address ? 'join' : 'host', address },
    });
  })).catch((error: unknown) => fail(
    error === 'tailcat_unavailable' || (error instanceof Error && error.message === 'tailcat_unavailable')
      ? 'tailcat_unavailable'
      : 'tailcat_network',
  ));

  return {
    send(raw) {
      if (!ready || !alive) return false;
      if (raw === '{"type":"leave"}') leaving = true;
      if (hub) self?.receive(raw);
      else write('frame', undefined, raw);
      return true;
    },
    close: cleanup,
  };
}
