import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { createRoomHub } from '../src/rooms/roomHub.mjs';

const ROOM_PATH = '/rooms';
const MAX_CONNECTIONS = 256;
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  png: 'image/png',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  svg: 'image/svg+xml',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  woff2: 'font/woff2',
  glb: 'model/gltf-binary',
};

async function serveRoomPage(req, res, assetRoot) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  const pathname = req.url.split('?')[0];
  if (pathname === '/') {
    res.writeHead(302, { Location: '/room.html' }).end();
    return;
  }
  if (pathname !== '/room.html' && !/^\/assets\/[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+$/.test(pathname)) {
    res.writeHead(404).end();
    return;
  }
  const file = join(assetRoot, pathname.slice(1));
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(pathname === '/room.html' ? 'Run npm run build to enable the browser room.' : '');
    return;
  }
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[pathname.split('.').pop()] || 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': pathname === '/room.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(file);
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

export function createRoomServer({ assetRoot = DIST } = {}) {
  const hub = createRoomHub(randomBytes);
  const server = createServer((req, res) => {
    void serveRoomPage(req, res, assetRoot).catch(() => res.destroy());
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== ROOM_PATH || sockets.clients.size >= MAX_CONNECTIONS) {
      const response = req.url === ROOM_PATH ? '503 Service Unavailable' : '404 Not Found';
      socket.end(`HTTP/1.1 ${response}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws));
  });

  sockets.on('connection', (ws) => {
    const peer = hub.connect({
      send(raw) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 128 * 1024) ws.terminate();
        else ws.send(raw);
      },
      close: (code, reason) => ws.close(code, reason),
    });
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) ws.terminate();
      else {
        alive = false;
        ws.ping();
      }
    }, 15_000);

    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearInterval(heartbeat);
      peer.disconnect();
    });
    ws.on('message', (raw, binary) => peer.receive(binary ? null : raw.toString()));
  });

  const expiry = setInterval(hub.expireDisconnectedMembers, 5000);
  expiry.unref();
  server.on('close', () => clearInterval(expiry));
  return {
    server,
    close() {
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      return new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.KURO_ROOM_HOST || '127.0.0.1';
  const port = Number(process.env.KURO_ROOM_PORT || 4174);
  const { server } = createRoomServer();
  server.listen(port, host, () => {
    console.log(`KuroCat rooms are listening on http://${host}:${server.address().port}/room.html`);
  });
}
