import { setActiveLocaleAsync } from '../i18n';
import { RoomClient } from './roomClient';
import { RoomPanel } from './roomPanel';
import { normalizeRoomCode } from './roomProtocol';

async function startRoomPage(): Promise<void> {
  const lang = new URLSearchParams(location.search).get('lang');
  document.documentElement.lang = await setActiveLocaleAsync(lang ?? 'auto');
  const client = new RoomClient();
  window.addEventListener('pagehide', () => client.leave());
  new RoomPanel(document.getElementById('room-panel')!, {
    session: client,
    code: normalizeRoomCode(location.hash.slice(1)),
  });
}

void startRoomPage();
