// What the host reads when the server has no room for a paid live (English and
// Arabic). Kept beside live-broadcast.tsx so it stays in the lazy Live chunk.
import { message, type LocaleCode, type MessageCatalog } from "../locale.ts";

const en = {
  title: "No room for a live",
  kept: "Your payment is kept. Make room on the server, then try again.",
  keptUntil: "Your payment is kept until about {time}. Make room on the server, then try again.",
  tryAgain: "Try again",
} as const;
type Key = keyof typeof en;

const ar: MessageCatalog<Key> = {
  title: "لا توجد مساحة للبث المباشر",
  kept: "دفعتك محفوظة. وفّر مساحة على الخادم، ثم حاول مرة أخرى.",
  keptUntil: "دفعتك محفوظة حتى {time} تقريبًا. وفّر مساحة على الخادم، ثم حاول مرة أخرى.",
  tryAgain: "حاول مرة أخرى",
};

export const liveRoomCatalog = (locale: LocaleCode): MessageCatalog<Key> => locale === "ar" ? ar : en;

/** `startByMs`: when the paid storage gets too short for a start. A higher
 * storage price brings it forward, so the time is never given as exact. */
export function noRoomToStart(locale: LocaleCode, startByMs?: number) {
  const catalog = liveRoomCatalog(locale);
  return {
    title: catalog.title,
    line: startByMs === undefined || startByMs <= Date.now() ? catalog.kept : message(catalog, "keptUntil", {
      time: new Date(startByMs).toLocaleString(locale === "ar" ? "ar" : [], {
        day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
      }),
    }),
    action: catalog.tryAgain,
    locale,
  };
}
