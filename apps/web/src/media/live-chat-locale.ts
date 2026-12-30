// The words of live chat, for the viewer and the host (English and Arabic).
// Kept beside live-chat.tsx so they stay in the lazy Live chunks.
import type { LocaleCode, MessageCatalog } from "../locale.ts";

const en = {
  chat: "Chat",
  host: "Host",
  show: "Show chat",
  hide: "Hide chat",
  write: "Say something",
  send: "Send",
  signIn: "Sign in to chat",
  failed: "Couldn’t send. Try again.",
  tooFast: "Wait a few seconds.",
  paused: "Chat paused",
} as const;

const ar: MessageCatalog<keyof typeof en> = {
  chat: "الدردشة",
  host: "المضيف",
  show: "إظهار الدردشة",
  hide: "إخفاء الدردشة",
  write: "اكتب شيئًا",
  send: "إرسال",
  signIn: "سجّل الدخول للدردشة",
  failed: "تعذّر الإرسال. حاول مرة أخرى.",
  tooFast: "انتظر بضع ثوانٍ.",
  paused: "الدردشة متوقفة مؤقتاً",
};

export type LiveChatWords = MessageCatalog<keyof typeof en>;

export function liveChatWords(locale: LocaleCode): LiveChatWords {
  return locale === "ar" ? ar : en;
}
