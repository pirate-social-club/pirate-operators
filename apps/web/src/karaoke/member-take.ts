import type { KaraokeOperatorSocket } from "../../../../packages/karaoke/operator-audio-client.ts";
import { publicService } from "../live/member-service.ts";

// The capture controller needs a socket immediately. Defer the actual
// connection until this tab has read a fresh opening for the same take.
export function memberTake(ticketId: string, opening: () => Promise<string>): KaraokeOperatorSocket {
  const events = new EventTarget(), owner = new AbortController();
  let socket: WebSocket | undefined, closed = false;
  const close = (code?: number, reason?: string) => {
    closed = true;
    owner.abort();
    socket?.close(code, reason);
  };
  window.addEventListener("pirate-address-lost", () => close(), { once: true, signal: owner.signal });
  events.addEventListener("close", () => owner.abort(), { once: true });
  void opening().then(proof => {
    if (closed) return;
    if (!/^0x[a-f0-9]{64}$/.test(ticketId) || !/^[a-f0-9]{64}$/.test(proof)) throw Error();
    socket = new WebSocket(publicService.replace("https:", "wss:") + "/attempt?ticketId=" + ticketId + "&proof=" + proof);
    socket.binaryType = "arraybuffer";
    socket.onmessage = event => events.dispatchEvent(new MessageEvent("message", { data: event.data }));
    socket.onerror = () => events.dispatchEvent(new Event("error"));
    socket.onclose = event => events.dispatchEvent(new CloseEvent("close", { code: event.code }));
  }).catch(() => events.dispatchEvent(new CloseEvent("close", { code: 1006 })));
  return {
    send(data) {
      if (!socket) throw Error("Karaoke is still connecting.");
      socket.send(data);
    },
    close,
    addEventListener(type, listener) {
      events.addEventListener(type, listener as EventListener);
    },
  };
}
