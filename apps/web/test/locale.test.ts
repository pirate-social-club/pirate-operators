import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { catalogFor, directionOf, localeBootScript, message } from "../src/locale.ts";
import {
  liveStatusLocale,
  liveStatusLocaleAttrs,
} from "../src/live-status-locale.ts";
import {
  playbackStatusCatalog,
  playbackStatusMessage,
} from "../src/shell/player/playback-locale.ts";
import {
  liveWatchStatusCatalog,
  liveWatchStatusMessage,
} from "../src/media/live-watch-locale.ts";
import { liveRoomCatalog } from "../src/media/live-room-locale.ts";
import { karaokeResultsCatalog } from "../src/karaoke/results-locale.ts";
import { songPageCatalog } from "../src/shell/song-page-locale.ts";
import { expiresInText, nameDay, nameText, namesCatalog, yearsText } from "../src/shell/names/names-locale.ts";
import {
  walletStatusCatalog,
  walletStatusMessage,
} from "../src/wallet/wallet-status-locale.ts";
import {
  accountRestrictedSentence,
  blockedAccountsFailedText,
  blockedAccountsHeading,
  restrictedVideoFailedText,
} from "../src/live/account-restricted.ts";
import { mediaErrorsAr } from "../src/media/media-error-locale.ts";

function boot(search: string, languages: string[], saved: string | null, storageThrows = false) {
  const stored = new Map<string, string>(saved === null ? [] : [["pirate.ui-language", saved]]);
  const root = { lang: "en", dir: "ltr" };
  const storage = {
    getItem: (key: string) => { if (storageThrows) throw new Error("denied"); return stored.get(key) ?? null; },
    setItem: (key: string, value: string) => { if (storageThrows) throw new Error("denied"); stored.set(key, value); },
  };
  runInNewContext(localeBootScript("en", ["en", "ar"]), {
    URLSearchParams, location: { search }, navigator: { languages }, localStorage: storage, document: { documentElement: root },
  });
  return { root, stored };
}

test("explicit ?lang= wins and is saved", () => {
  const { root, stored } = boot("?lang=ar", ["en-US"], null);
  assert.deepEqual(root, { lang: "ar", dir: "rtl" });
  assert.equal(stored.get("pirate.ui-language"), "ar");
});

test("saved preference, then navigator.languages, then the community default", () => {
  assert.equal(boot("", ["en-US"], "ar").root.lang, "ar");
  assert.equal(boot("", ["ar-EG", "en"], null).root.dir, "rtl");
  assert.equal(boot("", ["fr-FR"], null).root.lang, "en");
  assert.equal(boot("?lang=xx", ["fr"], "zz").root.lang, "en");
});

test("unavailable storage still resolves a language", () => {
  assert.deepEqual(boot("?lang=ar", [], null, true).root, { lang: "ar", dir: "rtl" });
});

test("catalogs and direction", () => {
  assert.equal(directionOf("ar"), "rtl");
  assert.equal(directionOf("en"), "ltr");
  assert.equal(message(catalogFor("en"), "signInOn", { host: "a.example" }), "Sign in on a.example");
  assert.equal(catalogFor("xx").home, "Home");
});

test("live status locale switches to Arabic only for explicit ?lang=ar", () => {
  assert.equal(liveStatusLocale("?lang=ar"), "ar");
  assert.equal(liveStatusLocale("?foo=1&lang=AR"), "ar");
  assert.equal(liveStatusLocale(""), "en");
  assert.equal(liveStatusLocale("?lang=en"), "en");
  assert.equal(liveStatusLocale("?lang=ar-EG"), "en");
  assert.equal(liveStatusLocale("?lang=fr"), "en");
  assert.deepEqual(liveStatusLocaleAttrs("ar"), { lang: "ar", dir: "rtl" });
  assert.deepEqual(liveStatusLocaleAttrs("en"), { lang: "en", dir: "ltr" });
  for (const [en, ar] of [
    [playbackStatusCatalog("en"), playbackStatusCatalog("ar")],
    [liveWatchStatusCatalog("en"), liveWatchStatusCatalog("ar")],
    [walletStatusCatalog("en"), walletStatusCatalog("ar")],
    [liveRoomCatalog("en"), liveRoomCatalog("ar")],
    [karaokeResultsCatalog("en"), karaokeResultsCatalog("ar")],
    [songPageCatalog("en"), songPageCatalog("ar")],
    [namesCatalog("en"), namesCatalog("ar")],
  ] as const) {
    for (const key of Object.keys(en)) {
      const value = (ar as Record<string, string>)[key];
      assert.ok(value && value.trim().length > 0, `Missing Arabic entry for ${key}`);
    }
  }
  assert.equal(playbackStatusMessage("ar", "accessShort"), "تعذّر التشغيل");
  assert.equal(liveWatchStatusMessage("en", "tryAgain"), "Try again");
  assert.equal(walletStatusMessage("ar", "tryAgain"), "حاول مرة أخرى");
  assert.ok(accountRestrictedSentence("ar").trim().length > 0);
  assert.ok(restrictedVideoFailedText("ar").trim().length > 0);
  assert.ok(blockedAccountsHeading("ar").trim().length > 0);
  assert.ok(blockedAccountsFailedText("ar").trim().length > 0);
  assert.ok(mediaErrorsAr.media_capacity_full_dances_today[1].trim().length > 0);
  assert.notEqual(
    mediaErrorsAr.media_capacity_full_dances_today[1],
    mediaErrorsAr.media_capacity_full_today[1],
  );
});

test("names count years and days as each language does", () => {
  assert.deepEqual([1, 2, 5, 11].map((years) => yearsText(years, "en")), ["1 year", "2 years", "5 years", "11 years"]);
  assert.deepEqual([1, 2, 5, 11].map((years) => yearsText(years, "ar")), ["سنة واحدة", "سنتان", "5 سنوات", "11 سنة"]);
  assert.deepEqual([2, 7, 30].map((days) => expiresInText(days, "en")), ["Expires in 2 days", "Expires in 7 days", "Expires in 30 days"]);
  assert.deepEqual([2, 7, 30].map((days) => expiresInText(days, "ar")), ["ينتهي خلال يومين", "ينتهي خلال 7 أيام", "ينتهي خلال 30 يومًا"]);
  assert.equal(nameDay(Date.UTC(2027, 11, 28), true, "en"), "28 Dec 2027");
  assert.equal(nameText("thenPerYear", { first: "Free", after: "$1" }, "en"), "Free, then $1 per year.");
  assert.match(nameText("used", { tld: ".harbor" }, "ar"), /\u2068\.harbor\u2069/u);
});
