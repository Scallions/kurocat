// Build with npm run room:build, then run this file to verify room traffic over Tailcat and LAN.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRoomHub } from '../src/rooms/roomHub.mjs';

const executable = fileURLToPath(new URL('../.cache/kurocat-room/kurocat-room', import.meta.url))
  + (process.platform === 'win32' ? '.exe' : '');
const children = [];
const hub = createRoomHub(randomBytes, 1);

function tunnel(initial, onEvent) {
  const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  const input = (message) => {
    if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + '\n');
  };
  const inbox = [];
  const finished = new Promise((resolve) => {
    child.once('close', resolve);
    child.once('error', resolve);
  });
  child.stdin.on('error', () => {});
  async function stop() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
    await finished;
    clearTimeout(timer);
  }
  children.push(stop);
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (!onEvent?.(message)) inbox.push(message);
  });
  input(initial);
  return {
    input,
    async take(predicate) {
      const end = Date.now() + 24_000;
      while (Date.now() < end) {
        const index = inbox.findIndex(predicate);
        if (index >= 0) return inbox.splice(index, 1)[0];
        if (inbox.some((message) => message.type === 'failed') || child.exitCode !== null) break;
        await delay(10);
      }
      assert.fail('Expected Tailcat event did not arrive');
    },
    send(raw) {
      input({ type: 'frame', data: JSON.stringify(raw) });
    },
    stop,
  };
}

try {
  const ownerInbox = [];
  const owner = hub.connect({
    send: (raw) => ownerInbox.push(JSON.parse(raw)),
    close: () => owner.disconnect(),
  });
  owner.receive(JSON.stringify({ type: 'create', roomName: 'Private test room', name: 'Host', breed: 'black' }));
  const created = ownerInbox.shift();
  assert.equal(created.type, 'joined');

  const peers = new Map();
  const host = tunnel({ type: 'host' }, (event) => {
    const { peer } = event;
    if (event.type === 'open') {
      peers.set(peer, hub.connect({
        send: (data) => host.input({ type: 'frame', peer, data }),
        close: () => host.input({ type: 'close', peer }),
      }, false));
    } else if (event.type === 'frame') {
      peers.get(peer)?.receive(event.data);
    } else if (event.type === 'close') {
      peers.get(peer)?.disconnect();
      peers.delete(peer);
    } else {
      return false;
    }
    return true;
  });
  const { address } = await host.take((message) => message.type === 'ready');
  const direct = address.startsWith('kl1')
    ? JSON.parse(Buffer.from(address.slice(3), 'base64url').toString())
    : null;
  const relayAddress = direct?.tailcat ?? address;
  assert(relayAddress.startsWith('tc'));
  // Remove the relay address to ensure this guest really uses the local path.
  const localAddress = direct
    ? 'kl1' + Buffer.from(JSON.stringify({ lan: direct.lan })).toString('base64url')
    : relayAddress;

  async function guest(name, address) {
    const client = tunnel({ type: 'join', address });
    await client.take((message) => message.type === 'ready');
    const read = async (predicate) => JSON.parse((await client.take((message) => (
      message.type === 'frame' && predicate(JSON.parse(message.data))
    ))).data);
    client.send({ type: 'create', roomName: 'Remote attempt', name });
    assert.equal((await read((message) => message.type === 'error')).code, 'invalid_request');
    client.send({ type: 'join', code: created.room.code, name, breed: 'ragdoll' });
    return { client, read, identity: await read((message) => message.type === 'joined') };
  }

  const [first, second] = await Promise.all([guest('First', localAddress), guest('Second', relayAddress)]);
  if (first.identity.room.members.length < 3) await first.read((m) => m.room?.members.length === 3);
  first.client.send({ type: 'desk-tap' });
  assert.deepEqual(await second.read((message) => message.type === 'desk-tap'), {
    type: 'desk-tap', memberId: first.identity.id,
  });
  second.client.send({ type: 'presence', status: 'working', usage: { day: '2026-12-05', tokens: 7432 } });
  const status = await first.read((m) => m.room?.members.some((member) => member.status === 'working'));
  assert.deepEqual(status.room.members.find((member) => member.id === second.identity.id).usage, {
    day: '2026-12-05', tokens: 7432,
  });
  first.client.send({ type: 'reaction', targetId: second.identity.id, action: 'high-five' });
  const reaction = await second.read((m) => m.room?.activity.some((entry) => entry.action === 'high-five'));
  assert.equal(reaction.room.activity[0].authorId, first.identity.id);

  first.client.send({ type: 'leave' });
  await second.read((m) => m.room?.members.length === 2);
  await host.stop();
  await second.client.take((message) => message.type === 'failed');
  owner.disconnect();
  console.log(`Room admission, presence, and social events verified over Tailcat${direct ? ' and LAN' : ''}.`);
} finally {
  await Promise.all(children.map((stop) => stop()));
}
