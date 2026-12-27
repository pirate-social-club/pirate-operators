import { onCleanup } from "solid-js";
import { watchLiveChat } from "../media/live-client.ts";
import { LiveWatchPage } from "../media/live-watch.tsx";
import { createLiveChat, type ChatAuth } from "./live-chat-client.ts";
import { publicService } from "./member-service.ts";
import { namedChat } from "./member-live.ts";

export function LiveChatWatchPage(props: Parameters<typeof LiveWatchPage>[0] & { chatAuth: ChatAuth }) {
  if (publicService && !namedChat) return <LiveWatchPage {...props} />;
  const chat = createLiveChat(props.chatAuth, () => props.postId, namedChat);
  const leave = watchLiveChat(props, chat);
  onCleanup(() => { leave(); chat.clear(); });
  const optional = { get chat() { return !namedChat || chat.available() ? chat : undefined; } };
  return <LiveWatchPage {...props} {...optional} />;
}
