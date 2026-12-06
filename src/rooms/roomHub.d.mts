interface RoomPeer {
  receive(raw: string | null): void;
  disconnect(): void;
}

export function createRoomHub(randomBytes: (length: number) => Uint8Array, maxRooms?: number): {
  connect(peer: {
    send(raw: string): void;
    close(code: number, reason: string): void;
  }, canCreate?: boolean): RoomPeer;
  expireDisconnectedMembers(): void;
};
