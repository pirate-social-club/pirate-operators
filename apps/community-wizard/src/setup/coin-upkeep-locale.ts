// Community coin upkeep strings (English and Arabic), following #705.
export type CoinUpkeepLocale = "en" | "ar";

const coinUpkeepEn = {
  rewardsGroup: "Rewards",
  coinRow: "Coin",
  rowNotSetUp: "Not set up",
  rowNotFinished: "Not finished",
  rowLive: "Live",
  rowPaused: "Paused",
  rowOnHold: "On hold",
  rowCopyNeeded: "Copy needed",
  rowKeyMissing: "Key missing",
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
  keyMissingTitle: "Coin found, its key is missing",
  keyMissingLine: "This returned backup was made before {symbol} went live. No new key or second coin was created. Restore a newer copy made after launch to resume payments.",
  returnUnreachableLine: "Couldn’t check the chain for an existing coin after return. Nothing was created. Check the chain before setting up a coin.",
  unavailableLine: "The coin service isn’t available right now. Setup, the site and activities keep working without it.",
  copyNeededAlert: "Pull a backup copy now. No complete backup copy has been made since {symbol} went live, so losing this server would lose its key.",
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
  statusKeyMissing: "Key missing",
  statusUnavailable: "Unavailable",
  lastRunNone: "None yet",
  lastRunDetail: "{time} ({waiting} waiting, {failed} failed)",
  chainMatched: "Signer matches ({open} open, {settled} settled)",
  chainMismatch: "Signer does not match on-chain rewards contract",
  chainUnchecked: "Signer checked ({open} open, {settled} settled)",

  pauseButton: "Pause payments",
  resumeButton: "Resume payments",
  checkChainButton: "Check chain",
  oneMoment: "One moment",
  actionFailed: "That didn’t work. Try again.",
  reconcileFailed: "Couldn’t reach the chain right now. Try again.",
  returnAbsentNotice: "No earlier coin was found on the chain for this community.",
} as const;

export type CoinUpkeepKey = keyof typeof coinUpkeepEn;

const coinUpkeepAr: Record<CoinUpkeepKey, string> = {
  rewardsGroup: "المكافآت",
  coinRow: "العملة",
  rowNotSetUp: "غير مُعدّة",
  rowNotFinished: "غير مكتملة",
  rowLive: "نشطة",
  rowPaused: "متوقّفة مؤقتاً",
  rowOnHold: "معلّقة",
  rowCopyNeeded: "يلزم نسخ احتياطي",
  rowKeyMissing: "المفتاح مفقود",
  rowCheckChain: "تحقّق من السلسلة",
  rowUnavailable: "تعذّر التحقّق",

  pageTitle: "العملة",
  liveLine: "يكسب الأعضاء \u2068{symbol}\u2069 مقابل الدراسة أو الكاريوكي أو الرقص يومياً.",
  pausedLine: "مدفوعات المكافآت الصادرة متوقّفة مؤقتاً. لا يزال بإمكان الأعضاء إرسال أو مبادلة العملات الموجودة في محافظهم، وإرسال \u2068USDm\u2069 أو \u2068ETH\u2069.",
  heldUpgradeLine: "مدفوعات المكافآت معلّقة أثناء التحديث، وتُستأنف تلقائياً عند انتهائه.",
  heldRestoreLine: "مدفوعات المكافآت معلّقة أثناء الاستعادة.",
  heldReturnLine: "مدفوعات المكافآت معلّقة حتى تكتمل الاستعادة.",
  notSetUpLine: "لم تُعدّ عملة على هذا الخادم بعد. لا توجد ملفات أو مفاتيح للعملة على القرص.",
  notFinishedLine: "لم يكتمل إعداد العملة بعد.",
  keyMissingTitle: "تم العثور على العملة، لكن مفتاحها مفقود",
  keyMissingLine: "أُخذت هذه النسخة الاحتياطية قبل إطلاق \u2068{symbol}\u2069. لم يُنشأ مفتاح جديد ولا عملة ثانية. استعد نسخة أحدث أُخذت بعد الإطلاق لاستئناف المدفوعات.",
  returnUnreachableLine: "تعذّر التحقّق من السلسلة بحثاً عن عملة قائمة بعد الاستعادة. لم يُنشأ شيء. تحقّق من السلسلة قبل إعداد عملة.",
  unavailableLine: "خدمة العملة غير متاحة الآن. يواصل الإعداد والموقع والأنشطة العمل من دونها.",
  copyNeededAlert: "اسحب نسخة احتياطية الآن. لم تُؤخذ نسخة احتياطية كاملة منذ إطلاق \u2068{symbol}\u2069، لذا سيفقد تعطل هذا الخادم مفتاحها.",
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
  statusKeyMissing: "المفتاح مفقود",
  statusUnavailable: "غير متاحة",
  lastRunNone: "لا توجد بعد",
  lastRunDetail: "\u2068{time}\u2069 (\u2068{waiting}\u2069 بالانتظار، \u2068{failed}\u2069 فشلت)",
  chainMatched: "الموقّع مطابق (\u2068{open}\u2069 مفتوحة، \u2068{settled}\u2069 مسوّاة)",
  chainMismatch: "الموقّع لا يطابق عقد المكافآت على السلسلة",
  chainUnchecked: "تم فحص السلسلة (\u2068{open}\u2069 مفتوحة، \u2068{settled}\u2069 مسوّاة)",

  pauseButton: "إيقاف المدفوعات مؤقتاً",
  resumeButton: "استئناف المدفوعات",
  checkChainButton: "التحقّق من السلسلة",
  oneMoment: "لحظة واحدة",
  actionFailed: "لم ينجح ذلك. حاول مرة أخرى.",
  reconcileFailed: "تعذّر الوصول إلى السلسلة الآن. حاول مرة أخرى.",
  returnAbsentNotice: "لم يُعثر على عملة سابقة على السلسلة لهذا المجتمع.",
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
