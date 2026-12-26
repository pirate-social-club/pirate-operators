// English and Arabic copy and amount formatters for community coin setup and
// Settings. Zero SolidJS or DOM imports so Node unit tests exercise it directly.
// English wording matches PR #705 (coin-pages.tsx, settings.stories.tsx) and
// build-request-coin.md; Arabic follows coin-wallet-locale.ts conventions.

export type CoinLocale = "en" | "ar";

const coinEn = {
  railCoin: "Coin",
  settingsGroupRewards: "Rewards",
  settingsRowCoin: "Coin",
  statusNotSetUp: "Not set up",
  statusNotFinished: "Not finished",
  statusChecking: "Checking",
  statusLive: "Live",
  statusNeedsAttention: "Needs attention",
  yourCoinTitle: "Your coin",
  yourCoinLine: "Name, symbol and picture can’t be changed later.",
  choosePicture: "Choose a picture",
  uploadPicture: "Upload coin picture",
  removePicture: "Remove picture",
  nameLabel: "Name",
  symbolLabel: "Symbol",
  nameEmpty: "Enter a name.",
  nameLong: "Use up to 40 characters.",
  symbolInvalid: "2 to 10 letters or numbers.",
  imageType: "Choose a JPEG, PNG or WebP image.",
  imageSize: "Choose an image up to 10 MB.",
  imagePrepare: "This browser couldn’t prepare that image. Try another image or browser.",
  imageUnreadable: "That image couldn’t be read. Choose another.",
  skip: "Skip",
  continue: "Continue",
  dailyRewardsTitle: "Daily rewards",
  dailyRewardsLine: "Earned with Study, Karaoke or Dance.",
  youPutIn: "You put in",
  coinsADay: "Coins a day",
  forEachMember: "For each member",
  streakBonus: "Streak bonus",
  upToDouble: "Up to double, plus bonuses",
  amountError: "Check the amount.",
  perDayError: "Check the coins a day.",
  estimating: "Estimating rewards…",
  estimateUnavailable: "Couldn’t check the estimate right now.",
  estimateCoins: "{coins} ${symbol}",
  million: "{count} million",
  lastsDayOne: "Lasts 100 daily members 1 day",
  lastsDays: "Lasts 100 daily members {days} days",
  lastsMonths: "Lasts 100 daily members about {months} months",
  addTitle: "Add ${dollars}",
  addLine: "USDm or ETH on {network}, fees included.",
  qrAlt: "Your address as a QR code",
  yourAddress: "Your address",
  inYourWallet: "In your wallet",
  addMoney: "Add money",
  copyAddress: "Copy address",
  copied: "Copied",
  countOf: "{n} of {total}",
  createCoinTitle: "Create your coin",
  createCoinLine: "Name, symbol, picture, first purchase and owner can’t be changed later.",
  rowCoin: "Coin",
  rowRewards: "Rewards",
  rowYouPutIn: "You put in",
  rowFee: "Fee",
  rowWallet: "Wallet",
  rowNetwork: "Network",
  termsUnavailable: "Couldn’t check",
  termsFailed: "Couldn’t check the latest amount or fee. Try again.",
  feeUnderCent: "Less than $0.01",
  feeAbout: "About {amount}",
  approve: "Approve",
  oneMoment: "One moment",
  errorNotApproved: "Not approved.",
  errorPriceChanged: "The price changed.",
  errorNotReady: "This step isn’t ready yet. Nothing can be paid.",
  errorFailed: "That didn’t work. Try again.",
  errorUnavailable: "Couldn’t reach the coin service. Try again.",
  browserLockRequired: "Use another browser to create your coin.",
  earlierApprovalNotice: "An earlier approval may still go through. Only one coin can launch; an extra transaction costs only its fee.",
  unconfirmedTitle: "Checking your coin",
  unconfirmedLine: "We couldn’t confirm whether your coin launched yet. Check again before doing anything else.",
  unconfirmedNotYet: "Not confirmed on the network yet. Check again in a moment.",
  checkAgain: "Check again",
  backLabel: "Back",
  addressLabel: "Address",
  copyAddressAria: "Copy address",
  copiedAddressAria: "Address copied",
  copyAddressFailed: "Couldn’t copy. Copy the address manually.",
  errorCodeLabel: "Error code:",
  coinLiveTitle: "{symbol} is live",
  coinLiveLine: "{coins} coins for your members",
  done: "Done",
  checkingCoin: "Checking your coin…",
  confirmingCoin: "Confirming your coin on the network…",
  tryAgain: "Try again",
  networkTest: "MegaETH testnet",
  networkMain: "MegaETH",
  settingsLiveTitle: "Coin",
  settingsNetwork: "Network",
  settingsStock: "Rewards left",
  settingsStockValue: "{coins} ${symbol}",
  settingsStockUnavailable: "Couldn’t check",
  settingsOwnerWallet: "Owner wallet",
  settingsDelivery: "Deliveries",
  settingsDeliveryActive: "Active",
  settingsDeliveryPaused: "Paused",
  settingsFeeAccountEmpty: "Fee account is empty",
  settingsFeeAccountNote: "Add test ETH to this server address so member deliveries can go out.",
  settingsFeeAccountAddress: "Delivery fee address",
  settingsSignerMismatch: "This server’s key doesn’t match the coin. Restore a newer backup copy or ask your server operator.",
  settingsRulesTitle: "Daily rewards",
  settingsRulesSave: "Save",
  settingsRulesSaved: "Changes apply from tomorrow.",
  settingsUnavailableTitle: "Coin",
  settingsUnavailableLine: "The coin service isn’t available on this server right now.",
} as const;

export type CoinMessageKey = keyof typeof coinEn;

const coinAr: Record<CoinMessageKey, string> = {
  railCoin: "العملة",
  settingsGroupRewards: "المكافآت",
  settingsRowCoin: "العملة",
  statusNotSetUp: "غير مُعدّة",
  statusNotFinished: "غير مكتملة",
  statusChecking: "جارٍ التحقّق",
  statusLive: "نشطة",
  statusNeedsAttention: "تحتاج انتباهاً",
  yourCoinTitle: "عملتك",
  yourCoinLine: "لا يمكن تغيير الاسم أو الرمز أو الصورة لاحقاً.",
  choosePicture: "اختر صورة",
  uploadPicture: "رفع صورة العملة",
  removePicture: "إزالة الصورة",
  nameLabel: "الاسم",
  symbolLabel: "الرمز",
  nameEmpty: "أدخل اسماً.",
  nameLong: "استخدم حتى 40 حرفاً.",
  symbolInvalid: "من 2 إلى 10 أحرف أو أرقام.",
  imageType: "اختر صورة بصيغة JPEG أو PNG أو WebP.",
  imageSize: "اختر صورة بحجم لا يتجاوز 10 ميغابايت.",
  imagePrepare: "تعذّر على هذا المتصفّح تجهيز الصورة. جرّب صورة أو متصفّحاً آخر.",
  imageUnreadable: "تعذّرت قراءة هذه الصورة. اختر أخرى.",
  skip: "تخطّي",
  continue: "متابعة",
  dailyRewardsTitle: "المكافآت اليومية",
  dailyRewardsLine: "تُكتسب عبر الدراسة أو الكاريوكي أو الرقص.",
  youPutIn: "المبلغ الذي تضعه",
  coinsADay: "العملات يومياً",
  forEachMember: "لكل عضو",
  streakBonus: "مكافأة السلسلة",
  upToDouble: "حتى الضعف، مع مكافآت إضافية",
  amountError: "تحقّق من المبلغ.",
  perDayError: "تحقّق من عدد العملات يومياً.",
  estimating: "جارٍ تقدير المكافآت…",
  estimateUnavailable: "تعذّر حساب التقدير الآن.",
  estimateCoins: "\u2068{coins}\u2069 \u2066${symbol}\u2069",
  million: "\u2068{count}\u2069 مليون",
  lastsDayOne: "تكفي 100 عضو يومياً لمدة يوم واحد",
  lastsDays: "تكفي 100 عضو يومياً لمدة \u2068{days}\u2069 يوماً",
  lastsMonths: "تكفي 100 عضو يومياً لنحو \u2068{months}\u2069 شهراً",
  addTitle: "أضف \u2066${dollars}\u2069",
  addLine: "\u2068USDm\u2069 أو \u2068ETH\u2069 على \u2068{network}\u2069، شاملة الرسوم.",
  qrAlt: "عنوانك كرمز QR",
  yourAddress: "عنوانك",
  inYourWallet: "في محفظتك",
  addMoney: "إضافة رصيد",
  copyAddress: "نسخ العنوان",
  copied: "تم النسخ",
  countOf: "\u2068{n}\u2069 من \u2068{total}\u2069",
  createCoinTitle: "أنشئ عملتك",
  createCoinLine: "لا يمكن تغيير الاسم أو الرمز أو الصورة أو الشراء الأول أو المالك لاحقاً.",
  rowCoin: "العملة",
  rowRewards: "المكافآت",
  rowYouPutIn: "المبلغ الذي تضعه",
  rowFee: "الرسوم",
  rowWallet: "المحفظة",
  rowNetwork: "الشبكة",
  termsUnavailable: "تعذّر التحقّق",
  termsFailed: "تعذّر التحقّق من أحدث مبلغ أو رسوم. حاول مرة أخرى.",
  feeUnderCent: "أقل من \u2066$0.01\u2069",
  feeAbout: "نحو \u2066{amount}\u2069",
  approve: "موافقة",
  oneMoment: "لحظة واحدة",
  errorNotApproved: "لم تتم الموافقة.",
  errorPriceChanged: "تغيّر السعر.",
  errorNotReady: "هذه الخطوة غير جاهزة بعد. لم يُدفع شيء.",
  errorFailed: "لم ينجح ذلك. حاول مرة أخرى.",
  errorUnavailable: "تعذّر الوصول إلى خدمة العملة. حاول مرة أخرى.",
  browserLockRequired: "استخدم متصفّحاً آخر لإنشاء عملتك.",
  earlierApprovalNotice: "قد لا تزال موافقة سابقة قيد التنفيذ. يمكن إطلاق عملة واحدة فقط، وأي معاملة إضافية تكلّف رسوم الشبكة فقط.",
  unconfirmedTitle: "جارٍ التحقّق من عملتك",
  unconfirmedLine: "لم نتمكّن من تأكيد إطلاق عملتك بعد. تحقّق مرة أخرى قبل القيام بأي شيء آخر.",
  unconfirmedNotYet: "لم يُؤكَّد على الشبكة بعد. تحقّق مرة أخرى بعد قليل.",
  checkAgain: "تحقّق مرة أخرى",
  backLabel: "رجوع",
  addressLabel: "العنوان",
  copyAddressAria: "نسخ العنوان",
  copiedAddressAria: "تم نسخ العنوان",
  copyAddressFailed: "تعذّر النسخ. انسخ العنوان يدوياً.",
  errorCodeLabel: "رمز الخطأ:",
  coinLiveTitle: "\u2068{symbol}\u2069 نشطة الآن",
  coinLiveLine: "\u2068{coins}\u2069 عملة لأعضائك",
  done: "تم",
  checkingCoin: "جارٍ التحقّق من عملتك…",
  confirmingCoin: "جارٍ تأكيد عملتك على الشبكة…",
  tryAgain: "حاول مرة أخرى",
  networkTest: "شبكة MegaETH التجريبية",
  networkMain: "MegaETH",
  settingsLiveTitle: "العملة",
  settingsNetwork: "الشبكة",
  settingsStock: "المكافآت المتبقّية",
  settingsStockValue: "\u2068{coins}\u2069 \u2066${symbol}\u2069",
  settingsStockUnavailable: "تعذّر التحقّق",
  settingsOwnerWallet: "محفظة المالك",
  settingsDelivery: "التسليم",
  settingsDeliveryActive: "نشط",
  settingsDeliveryPaused: "متوقّف مؤقتاً",
  settingsFeeAccountEmpty: "حساب الرسوم فارغ",
  settingsFeeAccountNote: "أضف ETH تجريبي إلى عنوان الخادم هذا حتى تصل مكافآت الأعضاء.",
  settingsFeeAccountAddress: "عنوان رسوم التسليم",
  settingsSignerMismatch: "مفتاح هذا الخادم لا يطابق العملة. استعد نسخة احتياطية أحدث أو اسأل مشغّل الخادم.",
  settingsRulesTitle: "المكافآت اليومية",
  settingsRulesSave: "حفظ",
  settingsRulesSaved: "تُطبّق التغييرات بدءاً من الغد.",
  settingsUnavailableTitle: "العملة",
  settingsUnavailableLine: "خدمة العملة غير متاحة على هذا الخادم الآن.",
};

export function coinMessage(
  locale: CoinLocale,
  key: CoinMessageKey,
  values?: Record<string, string | number>,
): string {
  const template = (locale === "ar" ? coinAr : coinEn)[key];
  if (!values) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k: string) =>
    Object.hasOwn(values, k) ? String(values[k]) : `{${k}}`,
  );
}

/** Formats whole USD amounts with two decimal places, e.g. "$50.00". */
export function formatCoinUsd(dollars: number): string {
  const safe = Number.isFinite(dollars) && dollars >= 0 ? dollars : 0;
  return `$${safe.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Formats a known positive fee ("Less than $0.01" or "About $0.60");
 * an unknown, null, or non-positive fee is never rendered as zero. */
export function formatCoinFee(
  fee: number | null | undefined,
  locale: CoinLocale = "en",
): string {
  if (typeof fee !== "number" || !Number.isFinite(fee) || fee <= 0) {
    return coinMessage(locale, "termsUnavailable");
  }
  if (fee < 0.01) {
    return coinMessage(locale, "feeUnderCent");
  }
  return coinMessage(locale, "feeAbout", { amount: formatCoinUsd(fee) });
}

/** Formats large coin quantities as "50 million" / "49.8 million" or exact commas below 1M. */
export function formatCoinMillions(
  coins: number,
  locale: CoinLocale = "en",
): string {
  const safe = Number.isFinite(coins) && coins > 0 ? Math.floor(coins) : 0;
  if (safe >= 1_000_000) {
    const decimals = safe % 1_000_000 === 0 ? 0 : 1;
    const raw = (safe / 1_000_000).toFixed(decimals);
    const count = raw.endsWith(".0") ? raw.slice(0, -2) : raw;
    return coinMessage(locale, "million", { count });
  }
  return safe.toLocaleString("en-US");
}

/** Formats the Rewards headline: e.g. "50 million $HARBOR". */
export function formatCoinEstimateHeadline(
  coins: number,
  symbol: string,
  locale: CoinLocale = "en",
): string {
  return coinMessage(locale, "estimateCoins", {
    coins: formatCoinMillions(coins, locale),
    symbol: symbol.trim().toUpperCase(),
  });
}

/** Formats duration matching site/page.ts (`d < 60 ? days : round(d / 30.4) months`). */
export function formatCoinDuration(
  days: number,
  locale: CoinLocale = "en",
): string {
  const safe = Number.isFinite(days) && days > 0 ? Math.floor(days) : 0;
  if (safe <= 1) return coinMessage(locale, "lastsDayOne");
  if (safe < 60) {
    return coinMessage(locale, "lastsDays", {
      days: safe.toLocaleString("en-US"),
    });
  }
  const months = Math.max(2, Math.round(safe / 30.4));
  return coinMessage(locale, "lastsMonths", {
    months: months.toLocaleString("en-US"),
  });
}

/** Formats a coin's name and `$SYMBOL` label, isolating LTR direction on
 * `$SYMBOL` in Arabic so the dollar sign always stays in front. */
export function formatCoinLabel(
  name: string,
  symbol: string,
  locale: CoinLocale = "en",
): string {
  const cleanName = name.trim();
  const cleanSymbol = symbol.trim().toUpperCase();
  if (locale === "ar") {
    return `\u2068${cleanName}\u2069 · \u2066$${cleanSymbol}\u2069`;
  }
  return `${cleanName} · $${cleanSymbol}`;
}

export function coinNetworkLabel(
  network: "test" | "main",
  locale: CoinLocale = "en",
): string {
  return coinMessage(
    locale,
    network === "main" ? "networkMain" : "networkTest",
  );
}
