// Shared live-app locale resolution for status and error copy.
//
// Feature catalogs live beside their own features (playback-locale.ts,
// live-watch-locale.ts, wallet-status-locale.ts) so lazy routes do not pull
// their copy into the live startup chunk or the static client.
import { directionOf, type LocaleCode } from "./locale.ts";

export type { LocaleCode } from "./locale.ts";

/**
 * In the live app, switch to Arabic only for an explicit `?lang=ar`. Do not
 * read navigator.languages or localStorage and do not persist the choice while
 * most of the live app remains English.
 */
export function liveStatusLocale(search?: string): LocaleCode {
  const query =
    search ?? (typeof location === "undefined" ? "" : location.search);
  const explicit = new URLSearchParams(query).get("lang")?.trim().toLowerCase();
  return explicit === "ar" ? "ar" : "en";
}

export function liveStatusLocaleAttrs(locale: LocaleCode): {
  readonly lang: LocaleCode;
  readonly dir: "ltr" | "rtl";
} {
  return { lang: locale, dir: directionOf(locale) };
}
