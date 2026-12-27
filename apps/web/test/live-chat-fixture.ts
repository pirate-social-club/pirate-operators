import { createSignal } from "solid-js";
import type { LiveChat, LiveChatMessage } from "../src/media/live-chat.tsx";

const HOST = "harbor.pirate";
const said: readonly (readonly [name: string, text: string])[] = [
  ["wavemaker.pirate", "Sound is great tonight"],
  ["saltair.pirate", "That second verse gives me chills every single time"],
  ["kite.pirate", "Is this the new one?"],
  [HOST, "Yes, it comes out on Friday"],
  ["tide.pirate", "Play Harbor Lights next, please"],
];

/** A chat that never leaves the page: no server, no account. */
export function localChat(options: {
  /** Who writes here. */
  readonly as?: string;
  /** Names the host by account only, as before the server marks them. */
  readonly hostId?: string;
  readonly empty?: boolean;
  /** The most that is ever shown: 50. */
  readonly full?: boolean;
  readonly signedOut?: boolean;
  readonly answer?: "too-fast" | "failed";
} = {}) {
  let count = 0;
  const message = (name: string, text: string): LiveChatMessage => ({
    id: `message-${count += 1}`,
    authorId: name === HOST && options.hostId ? options.hostId : `account-${name}`,
    ...(name === HOST && !options.hostId ? { isHost: true } : {}),
    name,
    text,
  });
  const [messages, setMessages] = createSignal<readonly LiveChatMessage[]>(
    options.empty ? [] : Array.from({ length: options.full ? 10 : 1 }, () => said).flat().map(([name, text]) => message(name, text)));
  const [access, setAccess] = createSignal<ReturnType<LiveChat["access"]>>(options.signedOut ? "signed-out" : "ready");
  const sent: string[] = [];
  const say = (name: string, text: string) => setMessages((before) => [...before, message(name, text)].slice(-50));
  const chat: LiveChat = {
    messages,
    access,
    send: async (text) => {
      sent.push(text);
      if (options.answer) return options.answer;
      say(options.as ?? "tide.pirate", text);
      return "sent";
    },
    signIn: () => setAccess("signing-in"),
  };
  return { chat, sent, say, setAccess };
}
