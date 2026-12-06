import { ROOM_BREEDS, readRoomAppearance, readRoomMotion } from './roomMotion.mjs';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LENGTH = 8;
const MAX_ROOMS = 128;
const MAX_MEMBERS = 12;
const RESUME_WINDOW_MS = 60_000;
const SOCIAL_COOLDOWN_MS = 900;
const DESK_TAP_COOLDOWN_MS = 800;
const MOTION_COOLDOWN_MS = 100;
const STATUSES = new Set(['working', 'thinking', 'waiting', 'done', 'error', 'idle']);
const BREEDS = new Set(ROOM_BREEDS);
const ACTIONS = new Set(['pet', 'high-five']);

function cleanLabel(value, maxLength) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  return Array.from(trimmed).slice(0, maxLength).join('');
}

function usageSummary(value) {
  if (
    !value || typeof value.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) ||
    !Number.isSafeInteger(value.tokens) || value.tokens < 0
  ) return null;
  return { day: value.day, tokens: value.tokens };
}

// The room owns identity, admission and reactions. Network adapters only carry these messages.
export function createRoomHub(randomBytes, maxRooms = MAX_ROOMS) {
  const rooms = new Map();
  const randomHex = (size) => Array.from(randomBytes(size), (byte) => byte.toString(16).padStart(2, '0')).join('');

  function send(connection, message) {
    connection?.send(JSON.stringify(message));
  }

  const fail = (connection, code) => send(connection, { type: 'error', code });

  function snapshot(room) {
    return {
      code: room.code,
      name: room.name,
      members: Array.from(room.members.values(), ({ id, name, breed, connection, status, usage, appearance }) => ({
        id, name, breed, online: connection !== null, status, usage, appearance,
      })),
      activity: room.activity,
    };
  }

  function broadcast(room, message, except) {
    const encoded = JSON.stringify(message);
    for (const member of room.members.values()) {
      if (member !== except) member.connection?.send(encoded);
    }
  }

  const broadcastSnapshot = (room) => broadcast(room, { type: 'room', room: snapshot(room) });

  function makeRoom(name) {
    let code;
    do {
      code = Array.from(randomBytes(CODE_LENGTH), (byte) => CODE_ALPHABET[byte & 31]).join('');
    } while (rooms.has(code));
    const room = { code, name, members: new Map(), activity: [] };
    rooms.set(code, room);
    return room;
  }

  function enter(room, member, connection) {
    const previousSocket = member.connection;
    member.status = null;
    member.usage = null;
    member.connection = connection;
    member.offlineAt = 0;
    const state = snapshot(room);
    send(connection, { type: 'joined', id: member.id, secret: member.secret, deskTaps: true, petMotion: true, room: state });
    broadcast(room, { type: 'room', room: state }, member);
    previousSocket?.close(4001, 'session moved');
  }

  function remove(room, member) {
    room.members.delete(member.id);
    if (room.members.size > 0) broadcastSnapshot(room);
    else rooms.delete(room.code);
  }

  function connect(connection, canCreate = true) {
    let room;
    let member;
    let windowStarts = Date.now();
    let messageCount = 0;
    const handshake = setTimeout(() => connection.close(1008, 'room handshake timed out'), 10_000);

    function disconnect() {
      clearTimeout(handshake);
      if (!member || member.connection !== connection) return;
      member.connection = null;
      member.status = null;
      member.usage = null;
      member.offlineAt = Date.now();
      broadcastSnapshot(room);
    }

    function receive(raw) {
      const now = Date.now();
      if (now - windowStarts >= 1000) {
        windowStarts = now;
        messageCount = 0;
      }
      if (++messageCount > 16) {
        connection.close(1008, 'too many messages');
        return;
      }
      if (typeof raw !== 'string') return fail(connection, 'invalid_request');
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        return fail(connection, 'invalid_request');
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        return fail(connection, 'invalid_request');
      }

      if (!member) {
        if (!['create', 'join', 'resume'].includes(message.type)) return fail(connection, 'invalid_request');
        if (message.type === 'resume') {
          const existingRoom = rooms.get(message.code);
          const existingMember = existingRoom?.members.get(message.id);
          if (
            !existingMember || typeof message.secret !== 'string' || existingMember.secret !== message.secret ||
            (existingMember.offlineAt && now - existingMember.offlineAt >= RESUME_WINDOW_MS)
          ) return fail(connection, 'room_missing');
          room = existingRoom;
          member = existingMember;
        } else {
          const name = cleanLabel(message.name, 24);
          if (!name) return fail(connection, 'invalid_name');
          if (message.type === 'create') {
            if (!canCreate) return fail(connection, 'invalid_request');
            const roomName = cleanLabel(message.roomName, 48);
            if (!roomName) return fail(connection, 'invalid_name');
            if (rooms.size >= maxRooms) return fail(connection, 'server_full');
            room = makeRoom(roomName);
          } else {
            room = rooms.get(message.code);
            if (!room) return fail(connection, 'room_missing');
            if (room.members.size >= MAX_MEMBERS) return fail(connection, 'room_full');
          }
          member = {
            id: randomHex(16),
            secret: randomHex(24),
            name,
            breed: BREEDS.has(message.breed) ? message.breed : 'black',
            connection: null,
            offlineAt: 0,
            lastActionAt: 0,
            lastDeskTapAt: 0,
            lastMotionAt: 0,
            status: null,
            usage: null,
            appearance: null,
            appearanceKey: 'null',
          };
          room.members.set(member.id, member);
        }
        clearTimeout(handshake);
        enter(room, member, connection);
        return;
      }

      if (member.connection !== connection) return;
      switch (message.type) {
        case 'pet-motion': {
          const actions = readRoomMotion(message.actions);
          if (!actions?.length || now - member.lastMotionAt < MOTION_COOLDOWN_MS) return;
          member.lastMotionAt = now;
          broadcast(room, { type: 'pet-motion', memberId: member.id, actions }, member);
          return;
        }
        case 'desk-tap': {
          if (now - member.lastDeskTapAt < DESK_TAP_COOLDOWN_MS) return;
          member.lastDeskTapAt = now;
          broadcast(room, { type: 'desk-tap', memberId: member.id }, member);
          return;
        }
        case 'presence': {
          const status = STATUSES.has(message.status) ? message.status : null;
          const usage = usageSummary(message.usage);
          const appearance = readRoomAppearance(message.appearance);
          const appearanceKey = JSON.stringify(appearance);
          if (member.status === status && member.usage?.day === usage?.day &&
              member.usage?.tokens === usage?.tokens && member.appearanceKey === appearanceKey) return;
          member.status = status;
          member.usage = usage;
          member.appearance = appearance;
          member.appearanceKey = appearanceKey;
          broadcastSnapshot(room);
          return;
        }
        case 'reaction': {
          const target = room.members.get(message.targetId);
          if (!ACTIONS.has(message.action) || !target?.connection || target === member) return fail(connection, 'invalid_target');
          if (now - member.lastActionAt < SOCIAL_COOLDOWN_MS) return fail(connection, 'slow_down');
          member.lastActionAt = now;
          room.activity.push({
            id: randomHex(16),
            action: message.action,
            targetId: target.id,
            targetName: target.name,
            authorId: member.id,
            authorName: member.name,
          });
          if (room.activity.length > 8) room.activity.shift();
          broadcastSnapshot(room);
          return;
        }
        case 'leave':
          member.connection = null;
          remove(room, member);
          connection.close(1000, 'left room');
          return;
        default:
          fail(connection, 'invalid_request');
      }
    }

    return { receive, disconnect };
  }

  function expireDisconnectedMembers() {
    const now = Date.now();
    for (const room of rooms.values()) {
      for (const member of room.members.values()) {
        if (member.offlineAt && now - member.offlineAt >= RESUME_WINDOW_MS) remove(room, member);
      }
    }
  }
  return { connect, expireDisconnectedMembers };
}
