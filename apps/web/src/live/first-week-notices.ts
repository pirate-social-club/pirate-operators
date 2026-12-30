// First-week owner bell notices kept in their own module beside notifications.tsx.
import type { JSX } from "@solidjs/web";
import { formatUnits } from "viem";
import type { CommunityNotification } from "../api-contract.ts";
import type { LocaleCode } from "../live-status-locale.ts";
import type { NotificationResult } from "../shell/notifications-content.tsx";

const copy = {
  en: {
    prize_claimed: (amount: string, namedPage: boolean) =>
      namedPage
        ? `A ${amount} test USDm prize was claimed and is waiting for payment. Open the site at your computer.`
        : `A ${amount} test USDm prize was claimed and is waiting for payment.`,
    drawing_balance_low: (account?: string) =>
      account
        ? `The drawing account is low on ETH. Add ETH to ${account}. If you add it in time, the drawing goes on by itself; if the deadline passes, that round pays nobody.`
        : "The drawing account is low on ETH. Add ETH to it. If you add it in time, the drawing goes on by itself; if the deadline passes, that round pays nobody.",
    reward_seal_found_on_chain:
      "The chain already has a seal for this prize drawing, so the round is waiting and was not ended. New drawings wait until your server operator resolves it.",
    drawing_fee_ceiling:
      "Network fees are above 0.3 gwei, so the prize drawing is waiting to finish its on-chain step (opening, seal, or missed-round record). If a seal misses its deadline, that round pays nobody and the prize stays with the community.",
    publication_nonce_fee_too_low:
      "A signed post is waiting because network fees rose above its fee, and newer posts and Dance results wait behind it. Nothing is lost, nothing is published twice, and it goes on by itself once fees fall.",
    storage_plan_full:
      "Your Filebase storage plan is full, so new posts are waiting. Raise the plan in the same Filebase account.",
    storage_waiting:
      "New posts have waited over 30 minutes for Filebase storage; check your Filebase account or ask your server operator.",
    song_check_waiting:
      "A song has waited over an hour for its check; ask your server operator to look into it.",
    phone_certificate_late:
      "The certificate for your .eth page on phones wasn’t renewed in time. When it runs out, the page stops working on phones; ask your server operator to check port 80.",
    fee_balance_low: (role: "posting" | "drawing", remaining: number, account?: string) => {
      const label = role === "posting" ? "posting" : "drawing";
      const unit = role === "posting"
        ? (remaining === 1 ? "post" : "posts")
        : (remaining === 1 ? "drawing" : "drawings");
      return account
        ? `The ${label} account has enough ETH for about ${remaining} more ${unit}. Add ETH to ${account} before it runs out.`
        : `The ${label} account has enough ETH for about ${remaining} more ${unit}. Add ETH to it before it runs out.`;
    },
    program_restarting: (program: "site" | "web_server" | "dance_renderer" | "storage_node", reason: "restarting" | "oom") => {
      const name = {
        site: "The site",
        web_server: "The web server",
        dance_renderer: "The dance video maker",
        storage_node: "The storage node",
      }[program];
      return reason === "oom"
        ? `${name} ran out of memory and stopped; ask your server operator to check server memory.`
        : `${name} restarted several times in the last hour; ask your server operator to check its log.`;
    },
  },
  ar: {
    prize_claimed: (amount: string, namedPage: boolean) =>
      namedPage
        ? `طولب بجائزة بقيمة ${amount} test USDm وهي بانتظار الدفع. افتح الموقع على جهاز الكمبيوتر.`
        : `طولب بجائزة بقيمة ${amount} test USDm وهي بانتظار الدفع.`,
    drawing_balance_low: (account?: string) =>
      account
        ? `رصيد ETH في حساب السحب منخفض. أضف ETH إلى ${account}. إذا أضفته في الوقت المناسب، يُستكمل السحب تلقائيًا؛ وإذا فات الموعد، لا تدفع تلك الجولة لأحد.`
        : "رصيد ETH في حساب السحب منخفض. أضف ETH إليه. إذا أضفته في الوقت المناسب، يُستكمل السحب تلقائيًا؛ وإذا فات الموعد، لا تدفع تلك الجولة لأحد.",
    reward_seal_found_on_chain:
      "تحمل السلسلة ختماً لهذا السحب بالفعل، لذا تنتظر الجولة ولم تُنهَ. تنتظر السحوبات الجديدة حتى يعالج مشغّل الخادم الأمر.",
    drawing_fee_ceiling:
      "رسوم الشبكة أعلى من 0.3 gwei، لذا ينتظر سحب الجوائز إتمام خطوته على السلسلة (الفتح أو الختم أو تسجيل الجولة الفائتة). إذا فات موعد الختم لا تدفع الجولة لأحد وتبقى الجائزة لدى المجتمع.",
    publication_nonce_fee_too_low:
      "منشور موقّع ينتظر لأن رسوم الشبكة ارتفعت فوق رسومه، وتنتظر خلفه المنشورات الأحدث ونتائج الرقص. لم يُفقد شيء، ولن يُنشر شيء مرتين، وسيُستكمل تلقائيًا فور انخفاض الرسوم.",
    storage_plan_full:
      "خطة التخزين في Filebase ممتلئة، لذا تنتظر المنشورات الجديدة. ارفع الخطة في نفس حساب Filebase.",
    storage_waiting:
      "تنتظر المنشورات الجديدة تخزين Filebase منذ أكثر من 30 دقيقة؛ راجع حسابك في Filebase أو اطلب من مشغّل الخادم التحقّق من ذلك.",
    song_check_waiting:
      "تنتظر أغنية فحصها منذ أكثر من ساعة؛ اطلب من مشغّل الخادم التحقّق من ذلك.",
    phone_certificate_late:
      "لم تُجدَّد شهادة صفحتك على .eth للهواتف في الوقت المناسب. عند انتهائها ستتوقّف الصفحة عن العمل على الهواتف؛ اطلب من مشغّل الخادم التحقّق من المنفذ 80.",
    fee_balance_low: (role: "posting" | "drawing", remaining: number, account?: string) => {
      const label = role === "posting" ? "النشر" : "السحب";
      const unit = role === "posting" ? "منشورات" : "سحوبات";
      return account
        ? `يكفي رصيد ETH في حساب ${label} لحوالي ${remaining} ${unit} إضافية. أضف ETH إلى ${account} قبل نفاده.`
        : `يكفي رصيد ETH في حساب ${label} لحوالي ${remaining} ${unit} إضافية. أضف ETH إليه قبل نفاده.`;
    },
    program_restarting: (program: "site" | "web_server" | "dance_renderer" | "storage_node", reason: "restarting" | "oom") => {
      const name = {
        site: "الموقع",
        web_server: "خادم الويب",
        dance_renderer: "صانع فيديو الرقص",
        storage_node: "عقدة التخزين",
      }[program];
      return reason === "oom"
        ? `نفدت الذاكرة وتوقّف ${name}؛ اطلب من مشغّل الخادم التحقّق من ذاكرة الخادم.`
        : `أعاد ${name} التشغيل عدة مرات خلال الساعة الماضية؛ اطلب من مشغّل الخادم مراجعة السجل.`;
    },
  },
} as const;

export function firstWeekNoticeRow(
  item: CommunityNotification,
  shared: Pick<NotificationResult, "id" | "age" | "unread">,
  locale: LocaleCode,
  options?: {
    namedPage?: boolean;
    copyAction?: (address: string, describedBy: string) => () => JSX.Element;
  },
): NotificationResult | null {
  const text = copy[locale];
  const namedPage = options?.namedPage === true;
  if (item.kind === "prize_claimed" || item.kind === "prize_claimed_at_site") {
    const atSite = namedPage || item.kind === "prize_claimed_at_site";
    const amount = formatUnits(BigInt(item.amountAtomic), item.tokenDecimals);
    return {
      ...shared,
      tone: "neutral",
      text: text.prize_claimed(amount, atSite),
      ...(atSite ? {} : { href: "/operator/rewards" }),
    };
  }
  if (item.kind === "site_job_failing" && item.job === "drawing" && item.reason === "drawing_balance_low")
    return {
      ...shared,
      tone: "problem",
      text: text.drawing_balance_low(item.account),
      ...(item.account && options?.copyAction ? { action: options.copyAction(item.account, shared.id) } : {}),
    };
  if (item.kind === "site_job_failing" && item.job === "drawing" && item.reason === "reward_seal_found_on_chain")
    return { ...shared, tone: "problem", text: text.reward_seal_found_on_chain };
  if (item.kind === "site_job_failing" && item.job === "drawing" && item.reason === "drawing_fee_ceiling")
    return { ...shared, tone: "problem", text: text.drawing_fee_ceiling };
  if (item.kind === "site_job_failing" && item.job === "lost_posts" && item.reason === "publication_nonce_fee_too_low")
    return { ...shared, tone: "problem", text: text.publication_nonce_fee_too_low };
  if (item.kind === "storage_plan_full")
    return { ...shared, tone: "problem", text: text.storage_plan_full };
  if (item.kind === "storage_waiting")
    return { ...shared, tone: "problem", text: text.storage_waiting };
  if (item.kind === "song_check_waiting")
    return { ...shared, tone: "problem", text: text.song_check_waiting };
  if (item.kind === "phone_certificate_late")
    return { ...shared, tone: "problem", text: text.phone_certificate_late };
  if (item.kind === "fee_balance_low")
    return {
      ...shared,
      tone: "problem",
      text: text.fee_balance_low(item.role, item.remaining, item.account),
      ...(item.account && options?.copyAction ? { action: options.copyAction(item.account, shared.id) } : {}),
    };
  if (item.kind === "program_restarting")
    return {
      ...shared,
      tone: "problem",
      text: text.program_restarting(item.program, item.reason),
    };
  return null;
}
