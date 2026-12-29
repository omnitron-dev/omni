import { uuid } from '@omnitron-dev/netron-protocol';

/** WebSocket upgrades precede Netron's JSON identity exchange. The transport
 * adapter can send the greeting as a binary frame containing UTF-8 JSON. */
export function answerGreeting(socket: WebSocket, data: string | ArrayBuffer): string | null {
  if ((typeof data === 'string' ? data.length : data.byteLength) > 4096) return null;
  let message: unknown;
  try {
    message = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
  } catch {
    return null;
  }
  if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'id' ||
      !('id' in message) || typeof message.id !== 'string' || !message.id) return null;

  // A previous socket may still own its routing identity during reconnect.
  socket.send(JSON.stringify({ type: 'client-id', id: uuid() }));
  return message.id;
}
