import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { roomPetSizeFor, type RoomAction, type RoomMember, type RoomMotion, type RoomViewState } from './roomProtocol';

export const ROOM_PET_STATE = 'kuro-room-pet-state';
export const ROOM_PET_EFFECT = 'kuro-room-pet-effect';
export const ROOM_PET_POINTER = 'kuro-room-pet-pointer';
export const ROOM_PET_REACTION = 'kuro-room-pet-reaction';

export interface RoomPetView {
  member: Pick<RoomMember, 'id' | 'name' | 'breed' | 'online' | 'status' | 'appearance'>;
  visible: boolean;
  locale: string;
}

export type RoomPetEffect = { actions: readonly RoomMotion[] } | { reaction: RoomAction };
export interface RoomPetPointer {
  x: number;
  y: number;
  held: boolean | null;
  interactive: boolean;
  vx: number;
  vy: number;
}
interface RoomPetPlan {
  pets: { slot: number; percent: number; view: RoomPetView }[];
  visible: boolean;
  locked: boolean;
}

export class RoomPetWindows {
  private readonly slots = new Map<string, number>();
  private nextSlot = 1;
  private pending: RoomPetPlan | null = null;
  private syncing = false;
  private signature = '';
  private visible = false;

  update(state: RoomViewState, visible: boolean, locked: boolean, locale: string): void {
    this.visible = visible && !state.deskActive;
    const guests = state.room?.members.filter(({ id }) => id !== state.selfId) ?? [];
    for (const id of this.slots.keys()) {
      if (!guests.some((guest) => guest.id === id)) this.slots.delete(id);
    }
    const pets = guests.map(({ id, name, breed, online, status, appearance }) => {
      let slot = this.slots.get(id);
      if (slot === undefined) {
        slot = this.nextSlot++;
        this.slots.set(id, slot);
      }
      const size = roomPetSizeFor(state, id);
      return {
        slot,
        percent: size.followLocal ? state.localPetPercent : size.percent,
        view: {
          member: { id, name, breed, online: online && state.connection === 'online', status, appearance },
          visible: this.visible,
          locale,
        },
      };
    });
    this.queue({ pets, visible: this.visible && pets.length > 0, locked });
  }

  effect(id: string, effect: RoomPetEffect): void {
    const slot = this.slots.get(id);
    if (this.visible && slot !== undefined) {
      void emitTo(`room-cat-${slot}`, ROOM_PET_EFFECT, effect).catch(() => {});
    }
  }

  dispose(): void {
    this.visible = false;
    this.slots.clear();
    this.queue({ pets: [], visible: false, locked: false });
  }

  private queue(plan: RoomPetPlan): void {
    const signature = JSON.stringify(plan);
    if (signature === this.signature) return;
    this.signature = signature;
    this.pending = plan;
    if (!this.syncing) void this.flush();
  }

  private async flush(): Promise<void> {
    this.syncing = true;
    while (this.pending) {
      const plan = this.pending;
      this.pending = null;
      try {
        await invoke('sync_room_pet_windows', { plan });
      } catch (error) {
        console.warn('Could not update room pet windows', error);
        if (!this.pending) this.signature = '';
      }
    }
    this.syncing = false;
  }
}
