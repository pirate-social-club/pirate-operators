// What the host reads when the server has no room for a paid live (English and
// Arabic). Kept beside live-broadcast.tsx so it stays in the lazy Live chunk.
import { message, type LocaleCode, type MessageCatalog } from "../locale.ts";

const en = {
  title: "No room for a live",
  kept: "Your payment is kept.",
  keptUntil: "Your payment is kept until about {time}.",
  free: "Make room on the server, then try again.",
  freeSize: "Free at least {size} on the server, then try again.",
  tryAgain: "Try again",
} as const;
type Key = keyof typeof en;

const ar: MessageCatalog<Key> = {
  title: "لا توجد مساحة للبث المباشر",
  kept: "دفعتك محفوظة.",
  keptUntil: "دفعتك محفوظة حتى {time} تقريبًا.",
  free: "وفّر مساحة على الخادم، ثم حاول مرة أخرى.",
  freeSize: "وفّر {size} على الأقل على الخادم، ثم حاول مرة أخرى.",
  tryAgain: "حاول مرة أخرى",
};

export const liveRoomCatalog = (locale: LocaleCode): MessageCatalog<Key> => locale === "ar" ? ar : en;

/** Rounded up, so that freeing this much is enough. */
function sizeText(locale: LocaleCode, bytes: number) {
  const tens = Math.ceil(bytes / 10e6) * 10;
  const [value, unit] = tens < 1000 ? [tens, "megabyte"] : [Math.ceil(tens / 100) / 10, "gigabyte"];
  // The short Arabic units are abbreviations that few people know.
  return new Intl.NumberFormat(locale, {
    style: "unit", unit, unitDisplay: locale === "ar" ? "long" : "short", maximumFractionDigits: 1,
  }).format(value);
}

/** `startByMs`: when the paid storage gets too short for a start. A higher
 * storage price brings it forward, so the time is never given as exact. */
export function noRoomToStart(
  locale: LocaleCode,
  full: { startByMs?: number; missingBytes?: number },
  nowMs = Date.now(),
) {
  const catalog = liveRoomCatalog(locale), { startByMs, missingBytes } = full;
  const kept = startByMs === undefined || startByMs <= nowMs ? catalog.kept : message(catalog, "keptUntil", {
    time: new Date(startByMs).toLocaleString(locale === "ar" ? "ar" : [], {
      day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
    }),
  });
  const free = missingBytes === undefined || missingBytes <= 0 ? catalog.free
    : message(catalog, "freeSize", { size: sizeText(locale, missingBytes) });
  return { title: catalog.title, line: `${kept} ${free}`, action: catalog.tryAgain, locale };
}
