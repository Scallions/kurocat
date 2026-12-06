import type { AgentStatusKind } from '../agentCompanion';
import type { CollarColorId } from '../catEngine3d';
import type { CatSkinConfig } from '../catSkins';
import type { KeyboardLayoutId } from '../keyboardLayout';
import type { KeyboardOrientation } from '../tailKeyTypes';
import { ROOM_BREEDS, readRoomAppearance } from './roomMotion.mjs';

export { ROOM_BREEDS };
export const ROOM_STATUSES = ['working', 'thinking', 'waiting', 'done', 'error', 'idle'] as const;

export type RoomBreed = typeof ROOM_BREEDS[number];
export type RoomAction = 'pet' | 'high-five';
export type RoomMotion = 'key' | 'left' | 'right' | 'middle' | 'wheel-up' | 'wheel-down' |
  'move-left' | 'move-right' | 'move-up' | 'move-down';
export interface RoomAppearance {
  breed: RoomBreed | null;
  layout: KeyboardLayoutId;
  orientation: KeyboardOrientation;
  whiteKeyboard: boolean;
  trackpad: boolean;
  collar: CollarColorId;
  skin?: CatSkinConfig | null;
}
export interface RoomUsage { day: string; tokens: number }
export interface RoomPresence { status: AgentStatusKind | null; usage: RoomUsage | null }

export interface RoomMember extends RoomPresence {
  id: string;
  name: string;
  breed: RoomBreed;
  online: boolean;
  appearance?: RoomAppearance | null;
}

export interface RoomReaction {
  id: string;
  action: RoomAction;
  authorId: string;
  authorName: string;
  targetId: string;
  targetName: string;
}

export interface RoomSnapshot {
  code: string;
  name: string;
  members: RoomMember[];
  activity: RoomReaction[];
}

export interface RoomProfile { name: string; breed: RoomBreed }
export type RoomTarget = { kind: 'relay'; endpoint: string } | { kind: 'tailcat'; address?: string };
export type RoomOperation = RoomProfile & (
  { type: 'create'; roomName: string } |
  { type: 'join'; code: string }
);
export type RoomRequest = RoomOperation & { target: RoomTarget; shareMotion?: boolean };

export interface RoomLink {
  send(raw: string): boolean;
  close(): void;
}

export interface RoomLinkEvents {
  open(address?: string): void;
  message(raw: string): void;
  close(error?: RoomError): void;
}

export interface RoomSharing { status: boolean; usage: boolean; motion: boolean }
export const PRIVATE_ROOM_SHARING: Readonly<RoomSharing> = { status: false, usage: false, motion: false };
export const MIN_ROOM_PET_PERCENT = 20;
export const MAX_ROOM_PET_PERCENT = 150;

export interface RoomPetSize {
  percent: number;
  followLocal: boolean;
}
const DEFAULT_ROOM_PET_SIZE: Readonly<RoomPetSize> = { percent: 50, followLocal: false };

const ERRORS = [
  'invalid_endpoint', 'invalid_name', 'invalid_code', 'room_missing', 'room_full',
  'server_full', 'invalid_target', 'slow_down', 'invalid_request', 'network',
  'invalid_invite', 'tailcat_unavailable', 'tailcat_network', 'tailcat_relay_timeout', 'tailcat_room_timeout',
  'room_lan_unreachable',
] as const;
export type RoomError = typeof ERRORS[number];

export interface RoomViewState {
  connection: 'lobby' | 'connecting' | 'online' | 'reconnecting';
  invite: string;
  transport: RoomTarget['kind'] | null;
  selfId: string | null;
  room: RoomSnapshot | null;
  sharing: RoomSharing;
  deskActive: boolean;
  localPetPercent: number;
  petSizes: readonly (RoomPetSize & { memberId: string })[];
  privacy: boolean;
  readingUsage: boolean;
  error: RoomError | null;
}

export const ROOM_LOBBY: Readonly<RoomViewState> = {
  connection: 'lobby',
  invite: '',
  transport: null,
  selfId: null,
  room: null,
  sharing: PRIVATE_ROOM_SHARING,
  deskActive: false,
  localPetPercent: 100,
  petSizes: [],
  privacy: false,
  readingUsage: false,
  error: null,
};

export interface RoomSession {
  subscribe(listener: (state: RoomViewState) => void): () => void;
  start(request: RoomRequest): void;
  leave(): void;
  setSharing(sharing: RoomSharing): void;
  setDeskActive(active: boolean): void;
  setPetSize(memberId: string, change: Partial<RoomPetSize>): void;
  react(targetId: string, action: RoomAction): void;
}

export function roomPetSizeFor(state: RoomViewState, memberId: string): Readonly<RoomPetSize> {
  return state.petSizes.find((size) => size.memberId === memberId) ?? DEFAULT_ROOM_PET_SIZE;
}

export function normalizeRoomPetPercent(percent: number): number {
  return Math.min(MAX_ROOM_PET_PERCENT, Math.max(MIN_ROOM_PET_PERCENT, Math.round(percent)));
}

export function normalizeRoomCode(value: string): string {
  return value.toUpperCase().replace(/[\s-]/g, '');
}

export function isRoomCode(value: string): boolean {
  return /^[2-9A-HJ-NP-Z]{8}$/.test(value);
}

export function isRoomBreed(value: unknown): value is RoomBreed {
  return ROOM_BREEDS.some((breed) => breed === value);
}

export function isRoomStatus(value: unknown): value is AgentStatusKind {
  return ROOM_STATUSES.some((status) => status === value);
}

export function roomEndpoint(input: string): URL | null {
  try {
    const url = new URL(input.trim());
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash
    ) return null;
    return url;
  } catch {
    return null;
  }
}

export function isDesktopRoomAddress(address: unknown): address is string {
  return typeof address === 'string' && address.length >= 20 && address.length <= 3072 &&
    /^(?:tc|kl1)[A-Za-z0-9_-]+$/.test(address);
}

export function roomInvite(target: RoomTarget, code: string): string {
  if (target.kind === 'tailcat') return `kurocat://room/${target.address}/${code}`;
  const url = new URL('/room.html', target.endpoint);
  url.hash = code;
  return url.href;
}

export function parseRoomInvite(input: string): { code: string; target?: RoomTarget } {
  const value = input.trim();
  const tailcat = /^kurocat:\/\/room\/([^/]+)\/([^/]+)$/i.exec(value);
  if (tailcat && isDesktopRoomAddress(tailcat[1])) {
    return { code: normalizeRoomCode(tailcat[2]), target: { kind: 'tailcat', address: tailcat[1] } };
  }
  try {
    const url = new URL(value);
    const endpoint = roomEndpoint(url.origin);
    if (endpoint && url.pathname === '/room.html' && !url.username && !url.password) {
      return { code: normalizeRoomCode(url.hash.slice(1)), target: { kind: 'relay', endpoint: endpoint.origin } };
    }
  } catch {
    // A browser room can also be joined with only its code.
  }
  return { code: normalizeRoomCode(value) };
}

export function roomError(value: unknown): RoomError {
  return ERRORS.find((error) => error === value) ?? 'invalid_request';
}

export function readRoomSnapshot(value: unknown): RoomSnapshot | null {
  if (value === null || typeof value !== 'object') return null;
  const room = value as RoomSnapshot;
  if (
    typeof room.code !== 'string' || !isRoomCode(room.code) ||
    typeof room.name !== 'string' || room.name.length > 96 ||
    !Array.isArray(room.members) || room.members.length < 1 || room.members.length > 12 ||
    !Array.isArray(room.activity) || room.activity.length > 8
  ) return null;
  const membersValid = room.members.every((member) => (
    member && typeof member.id === 'string' && typeof member.name === 'string' && member.name.length <= 48 &&
    isRoomBreed(member.breed) && typeof member.online === 'boolean' &&
    (member.status === null || isRoomStatus(member.status)) &&
    (member.usage === null || (member.usage && /^\d{4}-\d{2}-\d{2}$/.test(member.usage.day) &&
      Number.isSafeInteger(member.usage.tokens) && member.usage.tokens >= 0))
  ));
  const activityValid = room.activity.every((event) => (
    event && typeof event.id === 'string' && (event.action === 'pet' || event.action === 'high-five') &&
    typeof event.authorId === 'string' && typeof event.authorName === 'string' && event.authorName.length <= 48 &&
    typeof event.targetId === 'string' && typeof event.targetName === 'string' && event.targetName.length <= 48
  ));
  if (!membersValid || !activityValid) return null;
  return {
    ...room,
    members: room.members.map((member) => ({
      ...member,
      appearance: readRoomAppearance(member.appearance),
    })),
  };
}
