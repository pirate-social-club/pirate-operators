import { liveStatusLocale } from "../../live-status-locale.ts";
import { message, type MessageCatalog } from "../../locale.ts";

const en = {
  forSale: "For sale",
  namesForSale: "Names for sale",
  searchNames: "Search names",
  refundAvailable: "Refund available",
  collect: "Collect",
  payOn: "Pay on {network}",
  payWith: "Pay with",
  insufficientToken: "Not enough {token}",
  yourBalance: "You have {amount}",
  buy: "Buy",
  buying: "Buying…",
  tooLate: "Too late",
  boughtByAnother: "Someone else bought it.",
  buyFailed: "Couldn’t buy",
  renewal: "Renewal",
  annual: "{price} per year",
  auctions: "Auctions",
  newAuction: "New auction",
  cancelAuction: "Cancel auction",
  bid: "Bid",
  bidOn: "Bid on {name}",
  amount: "Amount",
  amountToken: "Amount, {token}",
  available: "{amount} available",
  minimum: "At least {amount}.",
  outbid: "You were outbid",
  bidReturned: "Your bid came back",
  returnedToWallet: "{amount} is back in your wallet",
  getName: "Get name",
  getRefund: "Get refund",
  highestWins: "Highest bid wins",
  drops: "Price drops until sold",
  firstBuyer: "The first to buy gets it",
  username: "Username",
  namePlaceholder: "name",
  type: "Type",
  inToken: "In {token}",
  startsAt: "Starts at",
  startsAtToken: "Starts at, {token}",
  lowestPrice: "Lowest price",
  lowestPriceToken: "Lowest price, {token}",
  days: "Days",
  start: "Start",
  highestBid: "Highest bid",
  lowestBid: "Lowest bid",
  bids: "Bids",
  endsIn: "Ends in",
  outbidCondition: "If you’re outbid",
  priceNow: "Price now",
  inTwoHours: "In 2 hours",
  tooLateCondition: "If you’re too late",
  won: "You won",
  sold: "Sold",
  unsold: "Not sold",
  cancelled: "Cancelled",
  ended: "Ended",
  afterBid: "After a new bid",
  tenMinutesLeft: "10 minutes left",
  getBy: "Get it by",
  afterThat: "After that",
  auctionLeft: "Auction, {remaining}",
  dropsLeft: "Price drops, {remaining}",
  highestLeft: "Highest bid, {remaining}",
  names: "Names",
  community: "Community",
  usernames: "Usernames",
  purchased: "Purchase complete.",
  sealed: "Sealed bids",
  hiddenBids: "Bids stay hidden until the auction ends",
  bidCount: "{count} bids",
  hiddenUntil: "Hidden until {date}",
  refundMayNeedCollection: "You may need to collect your refund",
  ifLost: "If you lose",
  checkRefund: "Check your refund status",
  checkPurchase: "Check your purchase status",
  discount: "{rate} off",
};
type StoreKey = keyof typeof en;

const ar: MessageCatalog<StoreKey> = {
  forSale: "للبيع",
  namesForSale: "أسماء للبيع",
  searchNames: "البحث عن اسم",
  refundAvailable: "مبلغ متاح للاسترداد",
  collect: "استلام",
  payOn: "الدفع على شبكة {network}",
  payWith: "وسيلة الدفع",
  insufficientToken: "رصيد {token} غير كافٍ",
  yourBalance: "رصيدك {amount}",
  buy: "شراء",
  buying: "جارٍ الشراء…",
  tooLate: "فات الأوان",
  boughtByAnother: "اشترى شخص آخر الاسم.",
  buyFailed: "تعذّر الشراء",
  renewal: "التجديد",
  annual: "{price} سنويًا",
  auctions: "المزادات",
  newAuction: "مزاد جديد",
  cancelAuction: "إلغاء المزاد",
  bid: "مزايدة",
  bidOn: "المزايدة على {name}",
  amount: "المبلغ",
  amountToken: "المبلغ بعملة {token}",
  available: "المتاح {amount}",
  minimum: "الحد الأدنى {amount}.",
  outbid: "تجاوز أحدهم عرضك",
  bidReturned: "استُردّ مبلغ عرضك",
  returnedToWallet: "عاد مبلغ {amount} إلى محفظتك",
  getName: "استلام الاسم",
  getRefund: "استرداد المبلغ",
  highestWins: "يفوز أعلى عرض",
  drops: "ينخفض السعر حتى البيع",
  firstBuyer: "يحصل عليه أول من يشتريه",
  username: "اسم المستخدم",
  namePlaceholder: "اسم",
  type: "النوع",
  inToken: "بعملة {token}",
  startsAt: "السعر الابتدائي",
  startsAtToken: "السعر الابتدائي بعملة {token}",
  lowestPrice: "أدنى سعر",
  lowestPriceToken: "أدنى سعر بعملة {token}",
  days: "عدد الأيام",
  start: "بدء المزاد",
  highestBid: "أعلى عرض",
  lowestBid: "أدنى عرض",
  bids: "عدد العروض",
  endsIn: "ينتهي خلال",
  outbidCondition: "إذا تجاوز أحدهم عرضك",
  priceNow: "السعر الحالي",
  inTwoHours: "بعد ساعتين",
  tooLateCondition: "إذا فاتك الشراء",
  won: "فزت بالمزاد",
  sold: "تمّ البيع",
  unsold: "لم يُبَع",
  cancelled: "أُلغي المزاد",
  ended: "انتهى في",
  afterBid: "بعد كل عرض جديد",
  tenMinutesLeft: "تتبقّى 10 دقائق",
  getBy: "آخر موعد للاستلام",
  afterThat: "بعد ذلك",
  auctionLeft: "مزاد، {remaining}",
  dropsLeft: "سعر متناقص، {remaining}",
  highestLeft: "أعلى عرض، {remaining}",
  names: "الأسماء",
  community: "المجتمع",
  usernames: "أسماء المستخدمين",
  purchased: "اكتمل الشراء.",
  sealed: "عروض مختومة",
  hiddenBids: "تبقى العروض مخفية حتى نهاية المزاد",
  bidCount: "{count} عروض",
  hiddenUntil: "مخفيّ حتى {date}",
  refundMayNeedCollection: "قد تحتاج إلى استلام المبلغ المستردّ",
  ifLost: "إذا خسرت المزاد",
  checkRefund: "تحقّق من حالة الاسترداد",
  checkPurchase: "تحقّق من حالة الشراء",
  discount: "خصم {rate}",
};

/** Keep the currency prefix, decimal point and suffix together in Arabic text. */
export function storeValue(value: string): string {
  if (liveStatusLocale() === "en") return value;
  return /[\u0600-\u06ff]/u.test(value) ? `\u2068${value}\u2069` : `\u2066${value}\u2069`;
}

export function storeText(key: StoreKey, values: Record<string, string> = {}): string {
  if (liveStatusLocale() === "en") return message(en, key, values);
  return message(ar, key, Object.fromEntries(Object.entries(values).map(([name, value]) => [name, storeValue(value)])));
}

/** The value after “Ends in” takes a different dual from the standalone countdown. */
export function endsIn(count: number, unit: "day" | "minute"): string {
  if (liveStatusLocale() === "en") return `${count} ${unit}${count === 1 ? "" : "s"}`;
  const days = unit === "day";
  if (count === 1) return days ? "يوم واحد" : "دقيقة واحدة";
  if (count === 2) return days ? "يومين" : "دقيقتين";
  const few = count % 100 >= 3 && count % 100 <= 10;
  return days ? `${count} ${few ? "أيام" : "يومًا"}` : `${count} ${few ? "دقائق" : "دقيقة"}`;
}

export function daysLeft(days: number): string {
  if (liveStatusLocale() === "en") return `${endsIn(days, "day")} left`;
  if (days === 2) return "يتبقّى يومان";
  const few = days % 100 >= 3 && days % 100 <= 10;
  return `${few ? "تتبقّى" : "يتبقّى"} ${endsIn(days, "day")}`;
}
