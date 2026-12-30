// Ways first-week owner bell notices can fail:
// 1. A claimed prize does not link to /operator/rewards on the canonical site,
//    leaves a dead link on the .eth page, or drops its amount.
// 2. Low drawing ETH falls back to generic "isn't working" or raw error codes,
//    omits the account address or Copy button, or omits that waiting drawings go on by themselves.
// 3. Full Filebase storage plan omits "Raise the plan in the same Filebase account."
// 4. A song waiting over an hour for its check or any other notice lacks short
//    English and Arabic RTL wording, or mentions "Settings" or "Pirate".
// 5. A late phone certificate shows no row, or does not say what stops and what to do.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { LiveNotifications } from "../src/live/notifications.tsx";

const communityId = "0x" + "1".repeat(64);
const authorId = "0x" + "2".repeat(64);
const drawingAddress = "0x1111111111111111111111111111111111111111";
const originalUrl = location.href;
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  localStorage.clear();
  document.body.replaceChildren();
  history.replaceState(null, "", originalUrl);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const items = (withAddress = true) => [
  { kind: "prize_claimed", id: "credit-1", at: Date.now() - 60_000, amountAtomic: "5000000", tokenDecimals: 6 },
  {
    kind: "site_job_failing",
    id: "drawing:1:drawing_balance_low",
    at: Date.now() - 120_000,
    job: "drawing",
    reason: "drawing_balance_low",
    ...(withAddress ? { account: drawingAddress } : {}),
  },
  {
    kind: "site_job_failing",
    id: "drawing:2:reward_seal_found_on_chain",
    at: Date.now() - 150_000,
    job: "drawing",
    reason: "reward_seal_found_on_chain",
  },
  {
    kind: "site_job_failing",
    id: "drawing:3:drawing_fee_ceiling",
    at: Date.now() - 165_000,
    job: "drawing",
    reason: "drawing_fee_ceiling",
  },
  {
    kind: "site_job_failing",
    id: "lost_posts:4:publication_nonce_fee_too_low",
    at: Date.now() - 170_000,
    job: "lost_posts",
    reason: "publication_nonce_fee_too_low",
  },
  { kind: "storage_plan_full", id: "3", at: Date.now() - 180_000 },
  { kind: "storage_waiting", id: "5", at: Date.now() - 210_000 },
  { kind: "song_check_waiting", id: "4", at: Date.now() - 240_000 },
  { kind: "phone_certificate_late", id: "6", at: Date.now() - 300_000 },
];

test("early fee balance warnings render in English and Arabic with Copy address", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const earlyItems = [
    { kind: "fee_balance_low", id: "posting:1", at: Date.now() - 60_000, role: "posting", remaining: 4, account: drawingAddress },
    { kind: "fee_balance_low", id: "drawing:1", at: Date.now() - 120_000, role: "drawing", remaining: 1 },
  ];
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: earlyItems }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(2));

  const rows = Array.from(host.querySelectorAll("li"));
  const texts = rows.map((li) => li.querySelector("span.flex-1")!.textContent!.trim());
  expect(texts).toEqual([
    `The posting account has enough ETH for about 4 more posts. Add ETH to ${drawingAddress} before it runs out. 1m`,
    "The drawing account has enough ETH for about 1 more drawing. Add ETH to it before it runs out. 2m",
  ]);
  const copyButton = rows[0]!.querySelector("button")!;
  expect(copyButton.textContent?.trim()).toBe("Copy address");
  copyButton.click();
  await vi.waitFor(() => expect(copyButton.textContent?.trim()).toBe("Copied"));
  expect(writeText).toHaveBeenCalledWith(drawingAddress);
  for (const text of texts) {
    expect(text).not.toMatch(/pirate|fee_balance_low/i);
  }

  dispose();
  document.body.replaceChildren();
  history.replaceState(null, "", "/?lang=ar");
  const arHost = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, arHost);
  await vi.waitFor(() => expect(arHost.querySelectorAll('li span[lang="ar"][dir="rtl"]').length).toBe(2));
  const arTexts = Array.from(arHost.querySelectorAll('li span[lang="ar"][dir="rtl"]')).map((el) => el.textContent!.trim());
  expect(arTexts).toEqual([
    `يكفي رصيد ETH في حساب النشر لحوالي 4 منشورات إضافية. أضف ETH إلى ${drawingAddress} قبل نفاده. 1m`,
    "يكفي رصيد ETH في حساب السحب لحوالي 1 سحوبات إضافية. أضف ETH إليه قبل نفاده. 2m",
  ]);
  for (const text of arTexts) {
    expect(text).not.toMatch(/pirate|fee_balance_low/i);
  }
});

test("program restart warnings render in English and Arabic with plain words and no unit names", async () => {
  const earlyItems = [
    { kind: "program_restarting", id: "site:2026-12-30", at: Date.now() - 60_000, program: "site" },
    { kind: "program_restarting", id: "storage_node:2026-12-30", at: Date.now() - 120_000, program: "storage_node" },
  ];
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: earlyItems }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(2));

  const texts = Array.from(host.querySelectorAll("li")).map((li) => li.querySelector("span.flex-1")!.textContent!.trim());
  expect(texts).toEqual([
    "The site restarted several times in the last hour; ask your server operator to check its log. 1m",
    "The storage node restarted several times in the last hour; ask your server operator to check its log. 2m",
  ]);
  for (const text of texts) {
    expect(text).not.toMatch(/\.service|pirate|program_restarting|memory/i);
  }

  dispose();
  document.body.replaceChildren();
  history.replaceState(null, "", "/?lang=ar");
  const arHost = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, arHost);
  await vi.waitFor(() => expect(arHost.querySelectorAll('li span[lang="ar"][dir="rtl"]').length).toBe(2));
  const arTexts = Array.from(arHost.querySelectorAll('li span[lang="ar"][dir="rtl"]')).map((el) => el.textContent!.trim());
  expect(arTexts).toEqual([
    "أعاد الموقع التشغيل عدة مرات خلال الساعة الماضية؛ اطلب من مشغّل الخادم مراجعة السجل. 1m",
    "أعاد عقدة التخزين التشغيل عدة مرات خلال الساعة الماضية؛ اطلب من مشغّل الخادم مراجعة السجل. 2m",
  ]);
  for (const text of arTexts) {
    expect(text).not.toMatch(/\.service|pirate|program_restarting/i);
  }
});

test("first-week owner bell notices render clearly in English with rewards link, copyable drawing address, and no raw codes", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: items() }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(9));

  const rows = Array.from(host.querySelectorAll("li"));
  const texts = rows.map((li) => li.querySelector("span.flex-1")!.textContent!.trim());
  expect(texts).toEqual([
    "A 5 test USDm prize was claimed and is waiting for payment. 1m",
    `The drawing account is low on ETH. Add ETH to ${drawingAddress}. If you add it in time, the drawing goes on by itself; if the deadline passes, that round pays nobody. 2m`,
    "The chain already has a seal for this prize drawing, so the round is waiting and was not ended. New drawings wait until your server operator resolves it. 2m",
    "Network fees are above 0.3 gwei, so the prize drawing is waiting to finish its on-chain step (opening, seal, or missed-round record). If a seal misses its deadline, that round pays nobody and the prize stays with the community. 2m",
    "A signed post is waiting because network fees rose above its fee, and newer posts and Dance results wait behind it. Nothing is lost, nothing is published twice, and it goes on by itself once fees fall. 2m",
    "Your Filebase storage plan is full, so new posts are waiting. Raise the plan in the same Filebase account. 3m",
    "New posts have waited over 30 minutes for Filebase storage; check your Filebase account or ask your server operator. 3m",
    "A song has waited over an hour for its check; ask your server operator to look into it. 4m",
    "The certificate for your .eth page on phones wasn’t renewed in time. When it runs out, the page stops working on phones; ask your server operator to check port 80. 5m",
  ]);
  expect(rows[0]!.querySelector("a")?.getAttribute("href")).toBe("/operator/rewards");
  const copyButton = rows[1]!.querySelector("button")!;
  expect(copyButton.textContent?.trim()).toBe("Copy address");
  copyButton.click();
  await vi.waitFor(() => expect(copyButton.textContent?.trim()).toBe("Copied"));
  expect(writeText).toHaveBeenCalledWith(drawingAddress);
  for (const text of texts) {
    expect(text).not.toMatch(/drawing_balance_low|drawing_fee_ceiling|reward_seal_found_on_chain|publication_nonce_fee_too_low|Reason:|Settings|pirate/i);
  }
});

test("first-week owner bell notices render cleanly in Arabic RTL", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: items(false) }));
  history.replaceState(null, "", "/?lang=ar");
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(9));

  const labels = Array.from(host.querySelectorAll('li span[lang="ar"][dir="rtl"]'));
  expect(labels.length).toBe(9);
  const texts = labels.map((el) => el.textContent!.trim());
  expect(texts).toEqual([
    "طولب بجائزة بقيمة 5 test USDm وهي بانتظار الدفع. 1m",
    "رصيد ETH في حساب السحب منخفض. أضف ETH إليه. إذا أضفته في الوقت المناسب، يُستكمل السحب تلقائيًا؛ وإذا فات الموعد، لا تدفع تلك الجولة لأحد. 2m",
    "تحمل السلسلة ختماً لهذا السحب بالفعل، لذا تنتظر الجولة ولم تُنهَ. تنتظر السحوبات الجديدة حتى يعالج مشغّل الخادم الأمر. 2m",
    "رسوم الشبكة أعلى من 0.3 gwei، لذا ينتظر سحب الجوائز إتمام خطوته على السلسلة (الفتح أو الختم أو تسجيل الجولة الفائتة). إذا فات موعد الختم لا تدفع الجولة لأحد وتبقى الجائزة لدى المجتمع. 2m",
    "منشور موقّع ينتظر لأن رسوم الشبكة ارتفعت فوق رسومه، وتنتظر خلفه المنشورات الأحدث ونتائج الرقص. لم يُفقد شيء، ولن يُنشر شيء مرتين، وسيُستكمل تلقائيًا فور انخفاض الرسوم. 2m",
    "خطة التخزين في Filebase ممتلئة، لذا تنتظر المنشورات الجديدة. ارفع الخطة في نفس حساب Filebase. 3m",
    "تنتظر المنشورات الجديدة تخزين Filebase منذ أكثر من 30 دقيقة؛ راجع حسابك في Filebase أو اطلب من مشغّل الخادم التحقّق من ذلك. 3m",
    "تنتظر أغنية فحصها منذ أكثر من ساعة؛ اطلب من مشغّل الخادم التحقّق من ذلك. 4m",
    "لم تُجدَّد شهادة صفحتك على .eth للهواتف في الوقت المناسب. عند انتهائها ستتوقّف الصفحة عن العمل على الهواتف؛ اطلب من مشغّل الخادم التحقّق من المنفذ 80. 5m",
  ]);
  expect(host.querySelector("li a")?.getAttribute("href")).toBe("/operator/rewards");
  for (const text of texts) {
    expect(text).not.toMatch(/drawing_balance_low|drawing_fee_ceiling|reward_seal_found_on_chain|publication_nonce_fee_too_low|Reason:|Settings|pirate/i);
  }
});

test("at the .eth page, prize_claimed_at_site has no dead link and tells the owner to open the site at their computer", async () => {
  const ethPrize = {
    kind: "prize_claimed_at_site",
    id: "credit-1",
    at: Date.now() - 60_000,
    amountAtomic: "5000000",
    tokenDecimals: 6,
  };
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: [ethPrize] }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} namedPage />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(1));

  const row = host.querySelector("li")!;
  expect(row.querySelector("a")?.getAttribute("href")).toBeNull();
  expect(row.querySelector("span.flex-1")!.textContent!.trim()).toBe(
    "A 5 test USDm prize was claimed and is waiting for payment. Open the site at your computer. 1m",
  );

  dispose();
  dispose = undefined;
  host.replaceChildren();
  history.replaceState(null, "", "/?lang=ar");
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} namedPage />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(1));

  const arRow = host.querySelector("li")!;
  expect(arRow.querySelector("a")?.getAttribute("href")).toBeNull();
  expect(arRow.querySelector('span[lang="ar"][dir="rtl"]')!.textContent!.trim()).toBe(
    "طولب بجائزة بقيمة 5 test USDm وهي بانتظار الدفع. افتح الموقع على جهاز الكمبيوتر. 1m",
  );
});
