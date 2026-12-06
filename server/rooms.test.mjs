import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createRoomServer } from './rooms.mjs';

test('rooms scope presence and reactions, support resume, and close when everyone leaves', async (t) => {
  const { server, close } = createRoomServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/rooms`;
  t.after(close);

  async function connection() {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    await once(ws, 'open');
    return {
      ws,
      messages,
      send: (message) => ws.send(JSON.stringify(message)),
      async next(predicate) {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const index = messages.findIndex(predicate);
          if (index >= 0) return messages.splice(index, 1)[0];
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.fail(`Timed out. Received ${JSON.stringify(messages)}`);
      },
    };
  }

  const host = await connection();
  const guest = await connection();
  const other = await connection();
  host.send({ type: 'create', roomName: 'Morning desk', name: '<Host>', breed: 'black' });
  const created = await host.next((response) => response.type === 'joined');
  const { code } = created.room;
  assert.match(code, /^[2-9A-HJ-NP-Z]{8}$/);
  assert.equal(created.room.members[0].name, '<Host>');
  assert.equal(created.room.members[0].status, null);

  other.send({ type: 'create', roomName: 'Another desk', name: 'Other', breed: 'black' });
  const unrelated = await other.next((response) => response.type === 'joined');
  guest.send({ type: 'join', code, name: 'Guest', breed: 'ragdoll' });
  const joined = await guest.next((response) => response.type === 'joined');
  assert.equal(joined.room.members.length, 2);
  assert.equal(joined.room.members[1].breed, 'ragdoll');
  assert.equal(joined.deskTaps, true);
  assert.equal(joined.petMotion, true);
  const peers = await host.next((response) => response.room?.members.length === 2);
  assert.equal(JSON.stringify(peers).includes(joined.secret), false);

  guest.send({ type: 'desk-tap', key: 'private keystroke', memberId: created.id });
  guest.send({ type: 'desk-tap' });
  guest.send({ type: 'reaction', targetId: unrelated.id, action: 'pet' });
  assert.equal((await guest.next((response) => response.type === 'error')).code, 'invalid_target');
  assert.deepEqual(await host.next((response) => response.type === 'desk-tap'), {
    type: 'desk-tap', memberId: joined.id,
  });
  assert.equal(host.messages.some((message) => message.type === 'desk-tap'), false);
  assert.equal(guest.messages.some((message) => message.type === 'desk-tap'), false);

  guest.send({ type: 'pet-motion', actions: ['private key'] });
  guest.send({
    type: 'pet-motion',
    memberId: created.id,
    actions: ['key', 'move-right', 'left', 'wheel-down', 'key'],
    vk: 65,
    x: 100,
    y: 200,
  });
  assert.deepEqual(await host.next((response) => response.type === 'pet-motion'), {
    type: 'pet-motion', memberId: joined.id, actions: ['key', 'move-right', 'left', 'wheel-down'],
  });
  assert.equal(guest.messages.some((message) => message.type === 'pet-motion'), false);

  host.send({
    type: 'presence',
    status: 'working',
    usage: { day: '2026-12-03', tokens: 7800, log: 'private transcript' },
    text: 'private prompt',
    authorId: joined.id,
    appearance: {
      breed: null, layout: '98', orientation: 'viewer', whiteKeyboard: true, trackpad: true, collar: 'red',
      skin: { id: 'private-id', name: 'private name', furColor: '#828', eyeColorTop: '#afa', earShape: 'folded',
        tailTipColor: 'url(file://private-path)', localPath: 'private-file' },
    },
  });
  const shared = await guest.next((response) => response.room?.members[0].status === 'working');
  assert.deepEqual(shared.room.members[0].usage, { day: '2026-12-03', tokens: 7800 });
  assert.equal(shared.room.members[1].status, null);
  assert.equal(shared.room.members[0].appearance.layout, '98');
  assert.equal(shared.room.members[0].appearance.skin.furColor, '#828');
  assert.equal(shared.room.members[0].appearance.skin.earShape, 'folded');
  assert.doesNotMatch(JSON.stringify(shared), /private transcript|private prompt|private-id|private name|private-path|private-file/);

  guest.send({ type: 'reaction', targetId: created.id, action: 'high-five' });
  const reaction = await host.next((response) => response.room?.activity.length === 1);
  assert.equal(reaction.room.activity[0].action, 'high-five');
  assert.equal(reaction.room.activity[0].authorName, 'Guest');
  assert.equal(other.messages.length, 0);

  host.send({ type: 'presence', status: null, usage: null });
  const privateAgain = await guest.next((response) => response.room?.members[0].status === null);
  assert.equal(privateAgain.room.members[0].usage, null);

  guest.ws.terminate();
  const disconnected = await host.next((response) => response.room?.members[1]?.online === false);
  assert.equal(disconnected.room.members[1].usage, null);
  const resumed = await connection();
  resumed.send({ type: 'resume', code, id: joined.id, secret: 'invalid' });
  assert.equal((await resumed.next((response) => response.type === 'error')).code, 'room_missing');
  resumed.send({ type: 'resume', code, id: joined.id, secret: joined.secret });
  const resumedRoom = await resumed.next((response) => response.type === 'joined');
  assert.equal(resumedRoom.id, joined.id);
  assert.equal(resumedRoom.room.members.length, 2);

  resumed.send({ type: 'leave' });
  await host.next((response) => response.room?.members.length === 1);
  host.send({ type: 'leave' });
  await once(host.ws, 'close');
  const lateJoin = await connection();
  lateJoin.send({ type: 'join', code, name: 'Late', breed: 'black' });
  assert.equal((await lateJoin.next((response) => response.type === 'error')).code, 'room_missing');
});
