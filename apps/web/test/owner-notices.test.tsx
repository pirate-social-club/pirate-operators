// Ways owner notice wording can fail:
// 1. Any of the four notices still sends the owner to "setup's Settings" or uses the word "Pirate".
// 2. Any of the four notices fails to say "ask your server operator" (English) or its Arabic equivalent,
//    or breaks into multiple sentences, or drops Arabic RTL rendering.
// 3. The speech notice fails to mention ElevenLabs credits or limit before asking the server operator.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { LiveNotifications } from "../src/live/notifications.tsx";

const communityId = "0x" + "1".repeat(64);
const authorId = "0x" + "2".repeat(64);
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

const noticeItems = () => [
  { kind: "posting_funds_low", id: "1", at: Date.now() - 60_000 },
  { kind: "speech_refused", id: "2", at: Date.now() - 120_000 },
  { kind: "site_job_failing", id: "ens_page:1", at: Date.now() - 180_000, job: "ens_page" },
  { kind: "site_job_failing", id: "backup_copy:1", at: Date.now() - 240_000, job: "backup_copy" },
  { kind: "site_job_failing", id: "backup_copy:2", at: Date.now() - 300_000, job: "backup_copy", reason: "backup_copy_unreadable" },
];

function stubNotifications() {
  vi.stubGlobal("fetch", async () => Response.json({ items: noticeItems() }));
}

function sentenceCount(text: string): number {
  const withoutTld = text.replace(/\.eth\b/g, "eth");
  return withoutTld
    .split(/[.!?؟]+/)
    .map((part) => part.trim())
    .filter(Boolean).length;
}

function noticeText(el: Element): string {
  return Array.from(el.childNodes)
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? "")
    .join("")
    .trim();
}

test("owner notices name the server operator in one English sentence each and put ElevenLabs credits/limit first", async () => {
  stubNotifications();
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(5));

  const labels = Array.from(host.querySelectorAll("li"), (li) => li.querySelector("span.flex-1")!);
  const texts = labels.map(noticeText);
  expect(labels.map((el) => el.querySelector("span")?.textContent?.trim())).toEqual([
    "1m", "2m", "3m", "4m", "5m",
  ]);
  expect(texts).toEqual([
    "New posts are waiting because the posting account has too little ETH; ask your server operator to add funds.",
    "Speech was refused; check your credits or limit at ElevenLabs first, and ask your server operator if the key needs replacing.",
    "Your .eth page wasn’t renewed for two days and will stop opening if this goes on; ask your server operator to fix it.",
    "No backup for two days. Ask your server operator.",
    "Couldn’t check the last backup. Ask your server operator.",
  ]);
  for (const text of texts) {
    expect(text.toLowerCase()).toContain("ask your server operator");
    expect(text).not.toMatch(/setup[’']s Settings|Settings|pirate/i);
  }
  for (const text of texts.slice(0, 3)) {
    expect(sentenceCount(text)).toBe(1);
  }
  for (const text of texts.slice(3)) {
    expect(sentenceCount(text)).toBe(2);
  }
  const speech = texts[1]!;
  expect(speech.indexOf("ElevenLabs")).toBeLessThan(speech.indexOf("ask your server operator"));
  expect(speech.indexOf("credits or limit")).toBeLessThan(speech.indexOf("ask your server operator"));
});

test("owner notices also render in one Arabic RTL sentence each without Settings or Pirate", async () => {
  stubNotifications();
  history.replaceState(null, "", "/?lang=ar");
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(5));

  const labels = Array.from(host.querySelectorAll('li span[lang="ar"][dir="rtl"]'));
  expect(labels.length).toBe(5);
  const texts = labels.map(noticeText);
  expect(labels.map((el) => el.querySelector("span")?.textContent?.trim())).toEqual([
    "1m", "2m", "3m", "4m", "5m",
  ]);
  expect(texts).toEqual([
    "المنشورات الجديدة في الانتظار لأن حساب النشر يحتاج إلى ETH؛ اطلب من مشغّل الخادم إضافة رصيد.",
    "رُفضت خدمة الكلام؛ تحقّق أولًا من رصيدك أو الحد المسموح به في ElevenLabs، واطلب من مشغّل الخادم استبدال المفتاح إذا لزم الأمر.",
    "لم تُجدَّد صفحتك على .eth منذ يومين وستتوقّف عن الفتح إذا استمر ذلك؛ اطلب من مشغّل الخادم إصلاحها.",
    "لا توجد نسخة احتياطية منذ يومين. اسأل مشغّل الخادم.",
    "تعذّر التحقّق من آخر نسخة احتياطية. اسأل مشغّل الخادم.",
  ]);
  for (const text of texts) {
    expect(text).toContain("مشغّل الخادم");
    expect(text).not.toMatch(/Settings|pirate/i);
  }
  for (const text of texts.slice(0, 3)) {
    expect(text).toContain("اطلب من مشغّل الخادم");
    expect(sentenceCount(text)).toBe(1);
  }
  for (const text of texts.slice(3)) {
    expect(sentenceCount(text)).toBe(2);
  }
  const speech = texts[1]!;
  expect(speech.indexOf("ElevenLabs")).toBeLessThan(speech.indexOf("اطلب من مشغّل الخادم"));
});
