import { onCleanup } from "solid-js";
import { watchLiveChat } from "../media/live-client.ts";
import { LiveWatchPage } from "../media/live-watch.tsx";
import { createLiveChat, type ChatAuth } from "./live-chat-client.ts";
import { publicService } from "./member-service.ts";

export function LiveChatWatchPage(props: Parameters<typeof LiveWatchPage>[0] & { chatAuth: ChatAuth }) {
  // Anonymous named playback has no chat cursor or named Send route yet.
  if (publicService) return <LiveWatchPage {...props} />;
  const chat = createLiveChat(props.chatAuth, () => props.postId);
  const leave = watchLiveChat(props, chat);
  onCleanup(() => { leave(); chat.clear(); });
  const optional = { chat };
  return <LiveWatchPage {...props} {...optional} />;
}
