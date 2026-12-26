// Community coin upkeep strings (English and Arabic), following #705.
export type CoinUpkeepLocale = "en" | "ar";

const coinUpkeepEn = {
  rewardsGroup: "Rewards",
  coinRow: "Coin",
  rowChecking: "Checking…",
  rowNotSetUp: "Not set up",
  rowNotFinished: "Not finished",
  rowLive: "Live",
  rowPaused: "Paused",
  rowOnHold: "On hold",
  rowCopyNeeded: "Copy needed",
  rowKeyMissing: "Key missing",
  rowFoundOnChain: "Found on chain",
  rowCheckChain: "Check chain",
  rowUnavailable: "Couldn’t check",

  pageTitle: "Coin",
  liveLine: "Members earn {symbol} for daily Study, Karaoke or Dance.",
  pausedLine: "Outgoing reward payments are paused. Members can still send or swap coins already in their wallet, and send USDm or ETH.",
  heldUpgradeLine: "Reward payments are on hold while an update runs. They resume automatically when the update finishes.",
  heldRestoreLine: "Reward payments are on hold while a restore runs.",
  heldReturnLine: "Reward payments are on hold until the return finishes.",
  notSetUpLine: "No coin is set up on this server yet. No coin files or keys exist on disk.",
  notFinishedLine: "Coin setup is not finished yet.",
  unknownCheckingLine: "Checking the coin service. Setup, the site and activities keep working while this loads.",
  keyMissingTitle: "Coin found, its key is missing",
  keyMissingLine: "This returned backup was made before {symbol} went live. No new key or second coin was created. Restore a newer copy made after launch to resume payments.",
  keyMatchesOnReturnLine: "{symbol} is already live on the chain, and this server holds its matching key. No second coin was created.",
  returnUnreachableLine: "Couldn’t check the chain for an existing coin after return. Nothing was created. Try again before setting up a coin.",
  returnQuietUnreachableNote: "Couldn’t check the chain after return yet. Try again before setting up a coin.",
  unavailableLine: "The coin service isn’t available right now. Setup, the site and activities keep working without it.",
  copyNeededAlert: "The latest backup doesn’t include {symbol} yet. Pull a backup copy now so losing this server cannot lose its key.",
  pauseScopeNote: "Pausing stops outgoing reward deliveries only. Members can still send or swap coins already in their wallet, or send USDm or ETH.",

  factsLabel: "Coin details",
  factCoin: "Coin",
  factStatus: "Status",
  factLastRun: "Last run",
  factChain: "Chain",
  statusActive: "Active",
  statusPaused: "Paused",
  statusHeldUpgrade: "On hold (update)",
  statusHeldRestore: "On hold (restore)",
  statusHeldReturn: "On hold (return)",
  statusNotSetUp: "Not set up",
  statusNotFinished: "Not finished",
  statusFoundOnChain: "Live on chain (key matches)",
  statusKeyMissing: "Key missing",
  statusUnknown: "Checking…",
  statusUnavailable: "Unavailable",
  lastRunNone: "None yet",
  lastRunDetail: "{time} ({waiting} waiting, {failed} failed)",
  chainMatched: "Everything matches",
  chainMatchedOpenOne: "Everything matches. 1 payment is still confirming.",
  chainMatchedOpenMany: "Everything matches. {open} payments are still confirming.",
  chainMismatch: "This server’s key doesn’t match the coin. Restore a newer backup copy or ask your server operator.",
  chainUnchecked: "Couldn’t confirm this server’s key on the chain. Try again.",

  pauseButton: "Pause payments",
  resumeButton: "Resume payments",
  checkChainButton: "Check chain",
  tryAgainButton: "Try again",
  oneMoment: "One moment",
  actionFailed: "That didn’t work. Try again.",
  reconcileFailed: "Couldn’t reach the chain right now. Try again.",
  returnAbsentNotice: "No earlier coin was found on the chain for this community.",
} as const;

export type CoinUpkeepKey = keyof typeof coinUpkeepEn;

const coinUpkeepAr: Record<CoinUpkeepKey, string> = {
  rewardsGroup: "المكافآت",
  coinRow: "العملة",
  rowChecking: "جارٍ التحقّق…",
  rowNotSetUp: "غير مُعدّة",
  rowNotFinished: "غير مكتملة",
  rowLive: "نشطة",
  rowPaused: "متوقّفة مؤقتاً",
  rowOnHold: "معلّقة",
  rowCopyNeeded: "يلزم نسخ احتياطي",
  rowKeyMissing: "المفتاح مفقود",
  rowFoundOnChain: "موجودة على السلسلة",
  rowCheckChain: "تحقّق من السلسلة",
  rowUnavailable: "تعذّر التحقّق",

  pageTitle: "العملة",
  liveLine: "يكسب الأعضاء \u2066{symbol}\u2069 مقابل الدراسة أو الكاريوكي أو الرقص يومياً.",
  pausedLine: "مدفوعات المكافآت الصادرة متوقّفة مؤقتاً. لا يزال بإمكان الأعضاء إرسال أو مبادلة العملات الموجودة في محافظهم، وإرسال \u2068USDm\u2069 أو \u2068ETH\u2069.",
  heldUpgradeLine: "مدفوعات المكافآت معلّقة أثناء التحديث، وتُستأنف تلقائياً عند انتهائه.",
  heldRestoreLine: "مدفوعات المكافآت معلّقة أثناء الاستعادة.",
  heldReturnLine: "مدفوعات المكافآت معلّقة حتى تكتمل الاستعادة.",
  notSetUpLine: "لم تُعدّ عملة على هذا الخادم بعد. لا توجد ملفات أو مفاتيح للعملة على القرص.",
  notFinishedLine: "لم يكتمل إعداد العملة بعد.",
  unknownCheckingLine: "جارٍ التحقّق من خدمة العملة. يواصل الإعداد والموقع والأنشطة العمل أثناء ذلك.",
  keyMissingTitle: "تم العثور على العملة، لكن مفتاحها مفقود",
  keyMissingLine: "أُخذت هذه النسخة الاحتياطية قبل إطلاق \u2066{symbol}\u2069. لم يُنشأ مفتاح جديد ولا عملة ثانية. استعد نسخة أحدث أُخذت بعد الإطلاق لاستئناف المدفوعات.",
  keyMatchesOnReturnLine: "العملة \u2066{symbol}\u2069 نشطة بالفعل على السلسلة، وهذا الخادم يحتفظ بمفتاحها المطابق. لم تُنشأ عملة ثانية.",
  returnUnreachableLine: "تعذّر التحقّق من السلسلة بحثاً عن عملة قائمة بعد الاستعادة. لم يُنشأ شيء. حاول مرة أخرى قبل إعداد عملة.",
  returnQuietUnreachableNote: "تعذّر التحقّق من السلسلة بعد الاستعادة بعد. حاول مرة أخرى قبل إعداد عملة.",
  unavailableLine: "خدمة العملة غير متاحة الآن. يواصل الإعداد والموقع والأنشطة العمل من دونها.",
  copyNeededAlert: "لا تتضمن أحدث نسخة احتياطية \u2066{symbol}\u2069 بعد. اسحب نسخة احتياطية الآن حتى لا يضيع مفتاحها إذا تعطل هذا الخادم.",
  pauseScopeNote: "الإيقاف المؤقت يوقف تسليم المكافآت الصادرة فقط. لا يزال بإمكان الأعضاء إرسال أو مبادلة العملات الموجودة في محافظهم، أو إرسال \u2068USDm\u2069 أو \u2068ETH\u2069.",

  factsLabel: "تفاصيل العملة",
  factCoin: "العملة",
  factStatus: "الحالة",
  factLastRun: "آخر دفعة",
  factChain: "السلسلة",
  statusActive: "نشطة",
  statusPaused: "متوقّفة مؤقتاً",
  statusHeldUpgrade: "معلّقة (تحديث)",
  statusHeldRestore: "معلّقة (استعادة)",
  statusHeldReturn: "معلّقة (استعادة)",
  statusNotSetUp: "غير مُعدّة",
  statusNotFinished: "غير مكتملة",
  statusFoundOnChain: "نشطة على السلسلة (المفتاح مطابق)",
  statusKeyMissing: "المفتاح مفقود",
  statusUnknown: "جارٍ التحقّق…",
  statusUnavailable: "غير متاحة",
  lastRunNone: "لا توجد بعد",
  lastRunDetail: "\u2068{time}\u2069 (\u2068{waiting}\u2069 بالانتظار، \u2068{failed}\u2069 فشلت)",
  chainMatched: "كل شيء متطابق",
  chainMatchedOpenOne: "كل شيء متطابق. هناك دفعة واحدة قيد التأكيد.",
  chainMatchedOpenMany: "كل شيء متطابق. هناك \u2068{open}\u2069 دفعات قيد التأكيد.",
  chainMismatch: "مفتاح هذا الخادم لا يطابق العملة. استعد نسخة احتياطية أحدث أو اسأل مشغّل الخادم.",
  chainUnchecked: "تعذّر تأكيد مفتاح هذا الخادم على السلسلة. حاول مرة أخرى.",

  pauseButton: "إيقاف المدفوعات مؤقتاً",
  resumeButton: "استئناف المدفوعات",
  checkChainButton: "التحقّق من السلسلة",
  tryAgainButton: "حاول مرة أخرى",
  oneMoment: "لحظة واحدة",
  actionFailed: "لم ينجح ذلك. حاول مرة أخرى.",
  reconcileFailed: "تعذّر الوصول إلى السلسلة الآن. حاول مرة أخرى.",
  returnAbsentNotice: "لم يُعثر على عملة سابقة على السلسلة لهذا المجتمع.",
};

const coinErrorAr: Record<string, string> = {
  coin_not_live: "لا توجد عملة نشطة مُعدّة على هذا الخادم.",
  coin_already_live: "توجد عملة نشطة بالفعل لهذا المجتمع.",
  coin_unavailable: "خدمة العملة غير متاحة الآن. حاول مرة أخرى.",
  coin_delivery_paused: "مدفوعات مكافآت العملة متوقّفة مؤقتاً.",
  coin_delivery_held: "مدفوعات مكافآت العملة معلّقة ريثما ينتهي التحديث أو الاستعادة.",
  coin_key_missing: "مفتاح توقيع العملة مفقود على هذا الخادم. اسأل مشغّل الخادم.",
  coin_key_invalid: "مفتاح توقيع العملة تالف على هذا الخادم. اسأل مشغّل الخادم.",
  coin_key_mismatch: "مفتاح توقيع العملة لا يطابق قاعدة بياناتها. اسأل مشغّل الخادم.",
  coin_key_missing_on_return: "تم العثور على عملة على السلسلة لهذا المجتمع، لكن مفتاحها مفقود من هذه النسخة. استعد نسخة أحدث.",
  coin_db_missing: "قاعدة بيانات العملة مفقودة على هذا الخادم. اسأل مشغّل الخادم.",
  coin_db_corrupt: "قاعدة بيانات العملة تالفة على هذا الخادم. اسأل مشغّل الخادم.",
  coin_mainnet_refused: "تقبل خدمة العملة شبكة \u2068MegaETH\u2069 التجريبية فقط في هذا الإصدار.",
  fee_account_empty: "لا يوجد \u2068ETH\u2069 تجريبي متبقٍ في حساب رسوم العملة على الخادم.",
  no_connection: "تعذّر الوصول إلى السلسلة الآن. حاول مرة أخرى.",
};

export function coinUpkeepMessage(
  locale: CoinUpkeepLocale,
  key: CoinUpkeepKey,
  values?: Record<string, string>,
): string {
  const table = locale === "ar" ? coinUpkeepAr : coinUpkeepEn;
  let text: string = table[key];
  if (values) {
    for (const [name, replacement] of Object.entries(values)) {
      text = text.replaceAll(`{${name}}`, replacement);
    }
  }
  return text;
}

/** Formats a chain reconciliation result in plain owner-facing words. */
export function formatCoinChainSummary(
  result: { signerMatchesOnChain: boolean | null; openSends: number },
  locale: CoinUpkeepLocale,
): string {
  if (result.signerMatchesOnChain === false) {
    return coinUpkeepMessage(locale, "chainMismatch");
  }
  if (result.signerMatchesOnChain === true) {
    if (result.openSends <= 0) {
      return coinUpkeepMessage(locale, "chainMatched");
    }
    if (result.openSends === 1) {
      return coinUpkeepMessage(locale, "chainMatchedOpenOne");
    }
    return coinUpkeepMessage(locale, "chainMatchedOpenMany", {
      open: String(result.openSends),
    });
  }
  return coinUpkeepMessage(locale, "chainUnchecked");
}

/** Resolves an error message for CoinUpkeepPage without letting English server
 * correction strings override Arabic text. */
export function coinUpkeepErrorMessage(
  locale: CoinUpkeepLocale,
  code: string | undefined,
  fallback: "actionFailed" | "reconcileFailed",
  englishDetail?: string,
): string {
  if (locale === "ar") {
    return (code && coinErrorAr[code]) ?? coinUpkeepAr[fallback];
  }
  return englishDetail ?? coinUpkeepEn[fallback];
}
