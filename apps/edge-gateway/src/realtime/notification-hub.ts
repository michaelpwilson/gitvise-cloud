/** The part of a WebSocket the hub uses. Kept small so the fan-out can be tested without a Worker runtime. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/**
 * Sends one payload to every open socket and returns how many got it. A socket that throws on send is closed, so a dead
 * session cannot block the others. The API has already written the notification, so a missed socket recovers on next poll.
 */
export function broadcast(sockets: readonly SocketLike[], payload: string): number {
  let delivered = 0;
  for (const socket of sockets) {
    try {
      socket.send(payload);
      delivered += 1;
    } catch {
      closeQuietly(socket, 1011, 'send failed');
    }
  }
  return delivered;
}

export function closeQuietly(socket: SocketLike, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed. Nothing left to do for this socket.
  }
}
