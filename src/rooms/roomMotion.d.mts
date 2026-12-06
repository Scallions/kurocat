import type { RoomAppearance, RoomMotion } from './roomProtocol';

export const ROOM_BREEDS: readonly ['black', 'ragdoll', 'orange-tabby', 'calico', 'tuxedo', 'siamese', 'dafeiyu'];
export function readRoomAppearance(value: unknown): RoomAppearance | null;
export function readRoomMotion(value: unknown): RoomMotion[] | null;
