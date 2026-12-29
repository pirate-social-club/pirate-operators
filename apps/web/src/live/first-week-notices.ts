// First-week owner bell notices kept in their own module beside notifications.tsx.
import { formatUnits } from "viem";
import type { CommunityNotification } from "../api-contract.ts";
import type { LocaleCode } from "../live-status-locale.ts";
import type { NotificationResult } from "../shell/notifications-content.tsx";

const copy = {
  en: {
    prize_claimed: (amount: string) =>
      `A ${amount} test USDm prize was claimed and is waiting for payment.`,
    drawing_balance_low:
      "The drawing account has too little ETH for the prize drawing; ask your server operator to add funds.",
    reward_seal_found_on_chain:
      "The chain already has a seal for this prize drawing, so the round is waiting and was not ended. New drawings wait until your server operator resolves it.",
    drawing_fee_ceiling:
      "Network fees are above 0.3 gwei, so the prize drawing is waiting to finish its on-chain step (opening, seal, or missed-round record). If a seal misses its deadline, that round pays nobody and the prize stays with the community.",
    storage_plan_full:
      "Your Filebase storage plan is full, so new posts are waiting. Raise the plan in the same Filebase account.",
    storage_waiting:
      "New posts have waited over 30 minutes for Filebase storage; check your Filebase account or ask your server operator.",
    song_check_waiting:
      "A song has waited over an hour for its check; ask your server operator to look into it.",
    phone_certificate_late:
      "The certificate for your .eth page on phones wasn’t renewed in time. When it runs out, the page stops working on phones; ask your server operator to check port 80.",
  },
  ar: {
    prize_claimed: (amount: string) =>
      `طولب بجائزة بقيمة ${amount} test USDm وهي بانتظار الدفع.`,
    drawing_balance_low:
      "حساب السحب لا يملك ما يكفي من ETH لسحب الجوائز؛ اطلب من مشغّل الخادم إضافة رصيد.",
    reward_seal_found_on_chain:
      "تحمل السلسلة ختماً لهذا السحب بالفعل، لذا تنتظر الجولة ولم تُنهَ. تنتظر السحوبات الجديدة حتى يعالج مشغّل الخادم الأمر.",
    drawing_fee_ceiling:
      "رسوم الشبكة أعلى من 0.3 gwei، لذا ينتظر سحب الجوائز إتمام خطوته على السلسلة (الفتح أو الختم أو تسجيل الجولة الفائتة). إذا فات موعد الختم لا تدفع الجولة لأحد وتبقى الجائزة لدى المجتمع.",
    storage_plan_full:
      "خطة التخزين في Filebase ممتلئة، لذا تنتظر المنشورات الجديدة. ارفع الخطة في نفس حساب Filebase.",
    storage_waiting:
      "تنتظر المنشورات الجديدة تخزين Filebase منذ أكثر من 30 دقيقة؛ راجع حسابك في Filebase أو اطلب من مشغّل الخادم التحقّق من ذلك.",
    song_check_waiting:
      "تنتظر أغنية فحصها منذ أكثر من ساعة؛ اطلب من مشغّل الخادم التحقّق من ذلك.",
    phone_certificate_late:
      "لم تُجدَّد شهادة صفحتك على .eth للهواتف في الوقت المناسب. عند انتهائها ستتوقّف الصفحة عن العمل على الهواتف؛ اطلب من مشغّل الخادم التحقّق من المنفذ 80.",
  },
} as const;

export function firstWeekNoticeRow(
  item: CommunityNotification,
  shared: Pick<NotificationResult, "id" | "age" | "unread">,
  locale: LocaleCode,
): NotificationResult | null {
  const text = copy[locale];
  if (item.kind === "prize_claimed") {
    const amount = formatUnits(BigInt(item.amountAtomic), item.tokenDecimals);
    return { ...shared, tone: "neutral", text: text.prize_claimed(amount), href: "/operator/rewards" };
  }
  if (item.kind === "site_job_failing" && item.job === "drawing" && item.reason === "drawing_balance_low")
    return { ...shared, tone: "problem", text: text.drawing_balance_low };
  if (item.kind === "site_job_failing" && item.job === "drawing" && item.reason === "reward_seal_found_on_chain")
    return { ...shared, tone: "problem", text: text.reward_seal_found_on_chain };
  if (item.kind === "site_job_failing" && item.job === "drawing" && item.reason === "drawing_fee_ceiling")
    return { ...shared, tone: "problem", text: text.drawing_fee_ceiling };
  if (item.kind === "storage_plan_full")
    return { ...shared, tone: "problem", text: text.storage_plan_full };
  if (item.kind === "storage_waiting")
    return { ...shared, tone: "problem", text: text.storage_waiting };
  if (item.kind === "song_check_waiting")
    return { ...shared, tone: "problem", text: text.song_check_waiting };
  if (item.kind === "phone_certificate_late")
    return { ...shared, tone: "problem", text: text.phone_certificate_late };
  return null;
}
