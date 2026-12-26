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
import {
  walletStatusCatalog,
  walletStatusMessage,
} from "../src/wallet/wallet-status-locale.ts";
import {
  coinWalletCatalog,
  coinWalletMessage,
  coinWeekDays,
} from "../src/wallet/established/coin-wallet-locale.ts";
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
    [coinWalletCatalog("en"), coinWalletCatalog("ar")],
    [liveRoomCatalog("en"), liveRoomCatalog("ar")],
    [karaokeResultsCatalog("en"), karaokeResultsCatalog("ar")],
    [songPageCatalog("en"), songPageCatalog("ar")],
  ] as const) {
    for (const key of Object.keys(en)) {
      const value = (ar as Record<string, string>)[key];
      assert.ok(value && value.trim().length > 0, `Missing Arabic entry for ${key}`);
    }
  }
  assert.equal(playbackStatusMessage("ar", "accessShort"), "تعذّر التشغيل");
  assert.equal(liveWatchStatusMessage("en", "tryAgain"), "Try again");
  assert.equal(walletStatusMessage("ar", "tryAgain"), "حاول مرة أخرى");
  assert.equal(
    coinWalletMessage("en", "alreadyEarnedToday", { symbol: "WAVE" }),
    "You already earned today’s $WAVE.",
  );
  assert.ok(
    coinWalletMessage("ar", "alreadyEarnedToday", { symbol: "WAVE" }).includes(
      "\u2068$WAVE\u2069",
    ),
  );
  assert.equal(coinWalletMessage("en", "sentEarlier"), "Sent earlier");
  assert.equal(coinWalletMessage("ar", "sentEarlier"), "تم الإرسال سابقاً");
  assert.equal(coinWalletMessage("en", "checkingSend"), "Checking this send");
  assert.equal(
    coinWalletMessage("ar", "checkingSend"),
    "جارٍ التحقّق من هذا الإرسال",
  );
  assert.equal(
    coinWalletMessage("en", "checkingSendLine"),
    "Takes up to 2 minutes. You can close this.",
  );
  assert.equal(
    coinWalletMessage("ar", "checkingSendLine"),
    "يستغرق حتى دقيقتين. يمكنك إغلاق هذه النافذة.",
  );
  assert.equal(coinWalletMessage("en", "notSent"), "Not sent");
  assert.equal(coinWalletMessage("ar", "notSent"), "لم يتم الإرسال");
  assert.equal(
    coinWalletMessage("en", "notSentLine", { amount: "5,000", symbol: "HARBOR" }),
    "Your 5,000 $HARBOR didn’t move.",
  );
  assert.equal(
    coinWalletMessage("ar", "notSentLine", { amount: "5,000", symbol: "HARBOR" }),
    "لم يتحرّك رصيدك من \u20685,000 $HARBOR\u2069.",
  );
  assert.equal(
    coinWalletMessage("en", "unclearSend"),
    "Check your wallet’s history",
  );
  assert.equal(coinWalletMessage("ar", "unclearSend"), "تحقّق من سجل محفظتك");
  assert.equal(
    coinWalletMessage("en", "unclearSendLine", { tx: "0x1234…abcd" }),
    "Transaction 0x1234…abcd",
  );
  assert.equal(
    coinWalletMessage("ar", "unclearSendLine", { tx: "0x1234…abcd" }),
    "المعاملة \u20680x1234…abcd\u2069",
  );
  assert.equal(
    coinWalletMessage("en", "checkingSendStill"),
    "Still checking. You can close this.",
  );
  assert.equal(
    coinWalletMessage("ar", "checkingSendStill"),
    "لا يزال التحقّق جارياً. يمكنك إغلاق هذه النافذة.",
  );
  assert.equal(
    coinWalletMessage("en", "unclearBlockLine", { block: "155" }),
    "Block 155",
  );
  assert.equal(
    coinWalletMessage("ar", "unclearBlockLine", { block: "155" }),
    "الكتلة \u2068155\u2069",
  );
  assert.equal(
    coinWalletMessage("en", "notSentHeadGone"),
    "Your earlier send didn’t go through.",
  );
  assert.equal(
    coinWalletMessage("ar", "notSentHeadGone"),
    "لم يكتمل إرسالك السابق.",
  );
  assert.equal(
    coinWalletMessage("en", "checkAddress"),
    "Check this address.",
  );
  assert.equal(
    coinWalletMessage("ar", "checkAddress"),
    "تحقّق من هذا العنوان.",
  );
  assert.equal(
    coinWalletMessage("en", "recipientNotAllowed"),
    "Can’t send to this address.",
  );
  assert.equal(
    coinWalletMessage("ar", "recipientNotAllowed"),
    "لا يمكن الإرسال إلى هذا العنوان.",
  );
  assert.equal(
    coinWalletMessage("en", "readyPaused", { amount: "2,000" }),
    "2,000 ready now. Coin delivery is paused.",
  );
  assert.equal(
    coinWalletMessage("ar", "readyPaused", { amount: "2,000" }),
    "\u20682,000\u2069 جاهزة الآن. تسليم العملات متوقّف مؤقّتاً.",
  );
  assert.equal(
    coinWalletMessage("en", "readyEmpty", { amount: "2,000" }),
    "2,000 ready now. The community’s coin supply is empty.",
  );
  assert.equal(
    coinWalletMessage("ar", "readyEmpty", { amount: "2,000" }),
    "\u20682,000\u2069 جاهزة الآن. رصيد العملات لدى المجتمع فارغ.",
  );
  assert.equal(
    coinWalletMessage("en", "sendDeliverySlowWithCoins", {
      amount: "2,000",
      symbol: "HARBOR",
    }),
    "Delivery is taking longer. 2,000 $HARBOR in your wallet now.",
  );
  assert.ok(
    coinWalletMessage("ar", "sendDeliverySlowWithCoins", {
      amount: "2,000",
      symbol: "HARBOR",
    }).includes("\u20682,000 $HARBOR\u2069"),
  );
  assert.ok(coinWalletMessage("en", "sendDeliverySlow").length > 0);
  assert.ok(coinWalletMessage("ar", "sendDeliverySlow").length > 0);
  assert.equal(
    coinWalletMessage("en", "sendWaitPriorFinal"),
    "Wait for earlier checks to finish.",
  );
  assert.ok(coinWalletMessage("ar", "sendWaitPriorFinal").length > 0);
  assert.equal(coinWeekDays("en").length, 7);
  assert.equal(coinWeekDays("ar").length, 7);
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
