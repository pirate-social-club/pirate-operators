// Ways owner notice wording can fail:
// 1. Any of the four notices still sends the owner to "setup's Settings" or uses the word "Pirate".
// 2. Any of the four notices fails to say "ask your server operator" (English) or its Arabic equivalent,
//    or breaks into multiple sentences, or drops Arabic RTL rendering.
// 3. The speech notice fails to mention ElevenLabs credits or limit before asking the server operator.
import { render } from "@solidjs/web";
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { LiveNotifications } from "../src/live/notifications.tsx";
import {
  createUnreadNotifications,
  rememberNotifications,
  unseenNotifications,
} from "../src/live/notifications-seen.ts";
import type { CommunityNotification, CommunityNotifications } from "../src/api-contract.ts";

const communityId = "0x" + "1".repeat(64);
const authorId = "0x" + "2".repeat(64);
const originalUrl = location.href;
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  delete (document as unknown as { visibilityState?: unknown }).visibilityState;
  localStorage.clear();
  document.body.replaceChildren();
  history.replaceState(null, "", originalUrl);
  vi.useRealTimers();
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
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: noticeItems() }));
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
  expect(labels[0]!.textContent).toContain("by themselves. 1m");
  expect(texts).toEqual([
    "The posting account is low on ETH. Add ETH to it. Waiting posts go on by themselves.",
    "Speech was refused; check your credits or limit at ElevenLabs first, and ask your server operator if the key needs replacing.",
    "Your .eth page wasn’t renewed for two days and will stop opening if this goes on; ask your server operator to fix it.",
    "No backup for two days. Ask your server operator.",
    "Couldn’t check the last backup. Ask your server operator.",
  ]);
  for (const text of texts) {
    expect(text).not.toMatch(/setup[’']s Settings|Settings|pirate/i);
  }
  for (const text of texts.slice(1)) {
    expect(text.toLowerCase()).toContain("ask your server operator");
  }
  for (const text of texts.slice(1, 3)) {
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
  expect(labels[0]!.textContent).toContain("تلقائيًا. 1m");
  expect(texts).toEqual([
    "رصيد ETH في حساب النشر منخفض. أضف ETH إليه. تُستكمل المنشورات المنتظرة تلقائيًا.",
    "رُفضت خدمة الكلام؛ تحقّق أولًا من رصيدك أو الحد المسموح به في ElevenLabs، واطلب من مشغّل الخادم استبدال المفتاح إذا لزم الأمر.",
    "لم تُجدَّد صفحتك على .eth منذ يومين وستتوقّف عن الفتح إذا استمر ذلك؛ اطلب من مشغّل الخادم إصلاحها.",
    "لا توجد نسخة احتياطية منذ يومين. اسأل مشغّل الخادم.",
    "تعذّر التحقّق من آخر نسخة احتياطية. اسأل مشغّل الخادم.",
  ]);
  for (const text of texts) {
    expect(text).not.toMatch(/Settings|pirate/i);
  }
  for (const text of texts.slice(1)) {
    expect(text).toContain("مشغّل الخادم");
  }
  for (const text of texts.slice(1, 3)) {
    expect(text).toContain("اطلب من مشغّل الخادم");
    expect(sentenceCount(text)).toBe(1);
  }
  for (const text of texts.slice(3)) {
    expect(sentenceCount(text)).toBe(2);
  }
  const speech = texts[1]!;
  expect(speech.indexOf("ElevenLabs")).toBeLessThan(speech.indexOf("اطلب من مشغّل الخادم"));
});

test("posting_funds_low shows the posting account address with a Copy button, dances_waiting works in Arabic and drops its dead link on .eth, and invalid video omits WebM", async () => {
  const postingAddress = "0x2222222222222222222222222222222222222222";
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const ethItems: CommunityNotification[] = [
    { kind: "posting_funds_low", id: "1", at: Date.now() - 60_000, account: postingAddress },
    { kind: "dances_waiting_at_site", id: "2", at: Date.now() - 120_000, count: 1, firstEndsAt: Date.now() + 2 * 86_400_000 },
    { kind: "video_failed", id: "v1", at: Date.now() - 180_000, reason: "media_video_invalid" },
  ];
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: ethItems }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} namedPage />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(3));

  const rows = Array.from(host.querySelectorAll("li"));
  expect(noticeText(rows[0]!.querySelector("span.flex-1")!)).toBe(
    `The posting account is low on ETH. Add ETH to ${postingAddress}. Waiting posts go on by themselves.`,
  );
  const copyButton = rows[0]!.querySelector("button")!;
  expect(copyButton.textContent?.trim()).toBe("Copy address");
  copyButton.click();
  await vi.waitFor(() => expect(copyButton.textContent?.trim()).toBe("Copied"));
  expect(writeText).toHaveBeenCalledWith(postingAddress);

  expect(rows[1]!.querySelector("a")?.getAttribute("href")).toBeNull();
  expect(noticeText(rows[1]!.querySelector("span.flex-1")!)).toContain("Open the site at your computer.");

  const videoText = noticeText(rows[2]!.querySelector("span.flex-1")!);
  expect(videoText).toContain("Post an MP4 or MOV video.");
  expect(videoText).not.toMatch(/webm/i);

  // At the own address in Arabic, dances_waiting renders in Arabic RTL and keeps its /dance/.../queue link.
  dispose();
  dispose = undefined;
  host.replaceChildren();
  history.replaceState(null, "", "/?lang=ar");
  const canonicalDance: CommunityNotification[] = [
    { kind: "dances_waiting", id: "3", at: Date.now() - 60_000, count: 2, firstEndsAt: Date.now() + 3.5 * 86_400_000 },
  ];
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: canonicalDance }));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(1));
  const arDance = host.querySelector("li")!;
  expect(arDance.querySelector("a")?.getAttribute("href")).toContain(`/dance/${communityId}/queue`);
  expect(noticeText(arDance.querySelector('span[lang="ar"][dir="rtl"]')!)).toBe(
    "2 رقصات بانتظار المراجعة. تنتهي الأولى خلال 3 أيام.",
  );
});

test("withdrawn song file removal notices render in English and Arabic RTL without dead links or false retry promises", async () => {
  const songRemovalItems: CommunityNotification[] = [
    { kind: "song_removal_unfinished", id: "song-unpin:0x1", at: Date.now() - 60_000 },
    { kind: "song_removal_impossible", id: "song-unpin:0x2", at: Date.now() - 120_000 },
  ];
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: songRemovalItems }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} namedPage />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(2));

  const enRows = Array.from(host.querySelectorAll("li"));
  expect(enRows[0]!.querySelector("a")?.getAttribute("href")).toBeNull();
  expect(enRows[1]!.querySelector("a")?.getAttribute("href")).toBeNull();
  const enTexts = enRows.map((li) => noticeText(li.querySelector("span.flex-1")!));
  expect(enTexts).toEqual([
    "A withdrawn song is gone from this site, but its files are not yet removed from storage. The site is still trying.",
    "A withdrawn song’s files cannot be removed from storage. Ask your server operator.",
  ]);
  for (const text of enTexts) {
    expect(text.toLowerCase()).toContain("song");
    expect(text.toLowerCase()).not.toContain("video");
  }
  expect(enTexts[1]!.toLowerCase()).not.toContain("trying");

  dispose();
  dispose = undefined;
  host.replaceChildren();
  history.replaceState(null, "", "/?lang=ar");
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} namedPage />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(2));

  const arLabels = Array.from(host.querySelectorAll('li span[lang="ar"][dir="rtl"]'));
  expect(arLabels.length).toBe(2);
  const arTexts = arLabels.map(noticeText);
  expect(arTexts).toEqual([
    "أُزيلت أغنية مسحوبة من هذا الموقع، لكن ملفاتها لم تُحذف من التخزين بعد. لا يزال الموقع يحاول.",
    "لا يمكن حذف ملفات أغنية مسحوبة من التخزين. اسأل مشغّل الخادم.",
  ]);
  expect(arTexts[1]).not.toContain("يحاول");
});

test("owner bell shows words for known job failure reasons and keeps raw code for unknown ones in English and Arabic", async () => {
  const reasonItems = () => [
    {
      kind: "site_job_failing",
      id: "practice_cleanup:1",
      at: Date.now() - 60_000,
      job: "practice_cleanup",
      reason: "practice_cleanup_unfinished_take_incomplete",
    },
    {
      kind: "site_job_failing",
      id: "practice_cleanup:2",
      at: Date.now() - 120_000,
      job: "practice_cleanup",
      reason: "practice_cleanup_unfinished_history_retention_unconfigured",
    },
    {
      kind: "site_job_failing",
      id: "practice_cleanup:3",
      at: Date.now() - 180_000,
      job: "practice_cleanup",
      reason: "practice_cleanup_unfinished_unknown",
    },
    {
      kind: "site_job_failing",
      id: "practice_cleanup:4",
      at: Date.now() - 240_000,
      job: "practice_cleanup",
      reason: "future_unmapped_code",
    },
    {
      kind: "site_job_failing",
      id: "authority:1",
      at: Date.now() - 300_000,
      job: "authority",
    },
    {
      kind: "site_job_failing",
      id: "song_manifests:1",
      at: Date.now() - 360_000,
      job: "song_manifests",
    },
  ];
  vi.stubGlobal("fetch", async () => Response.json({ communityId, viewerAuthorId: authorId, items: reasonItems() }));

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(6));
  const enTexts = Array.from(host.querySelectorAll("li"), (li) =>
    noticeText(li.querySelector("span.flex-1")!),
  );
  expect(enTexts).toEqual([
    "Removing old practice history isn’t working. The site keeps trying. An unfinished take is missing its ticket or song.",
    "Removing old practice history isn’t working. The site keeps trying. The history retention setting is missing.",
    "Removing old practice history isn’t working. The site keeps trying. An unfinished take couldn’t be finished.",
    "Removing old practice history isn’t working. The site keeps trying. Reason: future_unmapped_code.",
    "Reading the community from the chain isn’t working. The site keeps trying.",
    "Recovering songs isn’t working. The site keeps trying.",
  ]);
  for (const text of enTexts.slice(0, 3)) {
    expect(text).not.toContain("practice_cleanup_");
    expect(text).not.toContain("Reason:");
  }

  dispose();
  dispose = undefined;
  host.replaceChildren();
  history.replaceState(null, "", "/?lang=ar");
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelectorAll("li").length).toBe(6));
  const arLabels = Array.from(host.querySelectorAll('li span[lang="ar"][dir="rtl"]'));
  expect(arLabels.length).toBe(6);
  const arTexts = arLabels.map(noticeText);
  expect(arTexts).toEqual([
    "مسح سجل التمرين القديم لا يعمل. يواصل الموقع المحاولة. محاولة غير مكتملة تفتقد تذكرتها أو أغنيتها.",
    "مسح سجل التمرين القديم لا يعمل. يواصل الموقع المحاولة. مدة الاحتفاظ بالسجل غير مضبوطة.",
    "مسح سجل التمرين القديم لا يعمل. يواصل الموقع المحاولة. تعذّر إنهاء محاولة غير مكتملة.",
    "مسح سجل التمرين القديم لا يعمل. يواصل الموقع المحاولة. السبب: future_unmapped_code.",
    "قراءة المجتمع من السلسلة لا تعمل. يواصل الموقع المحاولة.",
    "استعادة الأغاني لا تعمل. يواصل الموقع المحاولة.",
  ]);
  for (const text of arTexts.slice(0, 3)) {
    expect(text).not.toContain("practice_cleanup_");
    expect(text).not.toContain("السبب:");
  }
});

test("Notifications refreshes when seen again and every five minutes while open, without marking quiet refreshes seen or redrawing unchanged rows", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });

  let serverItems: CommunityNotification[] = [];
  let reads = 0;
  vi.stubGlobal("fetch", async () => {
    reads++;
    return Response.json({ communityId, viewerAuthorId: authorId, items: serverItems });
  });

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(reads).toBe(1);
  expect(host.textContent).toContain("Nothing yet");

  // No second reading within 60 s on rapid tab switches.
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(30_000);
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(reads).toBe(1);

  // Hiding the tab suppresses interval polling; returning after >= 60 s reads again and marks seen.
  const firstPrize: CommunityNotification = {
    kind: "claim_ready",
    id: "credit_1",
    at: Date.now() + 60_000,
    amountAtomic: "5000000",
    tokenDecimals: 6,
  };
  serverItems = [firstPrize];
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  flush();
  expect(reads).toBe(1);

  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(reads).toBe(2);
  expect(host.textContent).toContain("You won 5 test USDm");
  expect(unseenNotifications(communityId, authorId, serverItems).size).toBe(0);

  // Unchanged quiet refresh skips redraw and keeps the same DOM node and keyboard focus.
  const firstLink = host.querySelector<HTMLAnchorElement>('ul[aria-label="Activity"] li a')!;
  firstLink.focus();
  expect(document.activeElement).toBe(firstLink);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  flush();
  expect(reads).toBe(3);
  expect(host.querySelector('ul[aria-label="Activity"] li a')).toBe(firstLink);
  expect(document.activeElement).toBe(firstLink);

  // A quiet 5-minute refresh shows a new prize with New, preserves existing row DOM nodes,
  // and does NOT mark the new prize as seen in localStorage.
  const secondPrize: CommunityNotification = {
    kind: "claim_ready",
    id: "credit_2",
    at: Date.now() + 1_000,
    amountAtomic: "7500000",
    tokenDecimals: 6,
  };
  serverItems = [secondPrize, firstPrize];
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  flush();
  expect(reads).toBe(4);
  expect(host.textContent).toContain("You won 7.5 test USDm");
  expect(unseenNotifications(communityId, authorId, serverItems).has("claim_ready:credit_2")).toBe(true);
  const rowsAfterQuiet1 = [...host.querySelectorAll('ul[aria-label="Activity"] > li')];
  expect(rowsAfterQuiet1[0]!.textContent).toContain("New");
  expect(rowsAfterQuiet1[1]!.querySelector("a")).toBe(firstLink);
  expect(document.activeElement).toBe(firstLink);

  // A subsequent quiet refresh while still unattended keeps credit_2 unseen and keeps its New dot.
  const thirdPrize: CommunityNotification = {
    kind: "claim_ready",
    id: "credit_3",
    at: Date.now() + 2_000,
    amountAtomic: "2000000",
    tokenDecimals: 6,
  };
  serverItems = [thirdPrize, secondPrize, firstPrize];
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  flush();
  expect(reads).toBe(5);
  expect(unseenNotifications(communityId, authorId, serverItems).has("claim_ready:credit_2")).toBe(true);
  expect(unseenNotifications(communityId, authorId, serverItems).has("claim_ready:credit_3")).toBe(true);
  const rowsAfterQuiet2 = [...host.querySelectorAll('ul[aria-label="Activity"] > li')];
  expect(rowsAfterQuiet2[0]!.textContent).toContain("New");
  expect(rowsAfterQuiet2[1]!.textContent).toContain("New");
  expect(rowsAfterQuiet2[1]).toBe(rowsAfterQuiet1[0]);
  expect(rowsAfterQuiet2[2]!.querySelector("a")).toBe(firstLink);

  // Touch, scroll, key or returning to view acknowledges the quietly-arrived entries as seen.
  for (const [label, interact] of [
    ["pointerdown", () => window.dispatchEvent(new Event("pointerdown"))],
    ["touchstart", () => window.dispatchEvent(new Event("touchstart"))],
    ["scroll", () => window.dispatchEvent(new Event("scroll"))],
    ["keydown", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }))],
    [
      "visibilitychange",
      () => {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        visibility = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      },
    ],
  ] as const) {
    // Queue another quiet entry for each interaction path.
    const nextPrize: CommunityNotification = {
      kind: "claim_ready",
      id: `credit_ack_${label}`,
      at: Date.now() + reads * 1_000,
      amountAtomic: "1000000",
      tokenDecimals: 6,
    };
    serverItems = [nextPrize, ...serverItems];
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    flush();
    const readsBeforeInteract = reads;
    expect(unseenNotifications(communityId, authorId, serverItems).has(`claim_ready:${nextPrize.id}`)).toBe(true);
    interact();
    expect(unseenNotifications(communityId, authorId, serverItems).size).toBe(0);
    expect(reads).toBe(readsBeforeInteract);
  }

  // Leaving the page stops polling, visibility refreshes and interaction listeners.
  const readsBeforeDispose = reads;
  dispose();
  dispose = undefined;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(reads).toBe(readsBeforeDispose);
});

test("notices count as seen only when the page is visible at the moment they are shown, not when asked", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });

  const prize1: CommunityNotification = {
    kind: "claim_ready",
    id: "credit_hidden_mid_load",
    at: Date.now() - 60_000,
    amountAtomic: "5000000",
    tokenDecimals: 6,
  };
  let releaseFirst!: () => void;
  let serverItems: CommunityNotification[] = [prize1];
  vi.stubGlobal("fetch", async () => {
    await new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    return Response.json({ communityId, viewerAuthorId: authorId, items: serverItems });
  });

  // 1. Page is visible when it asks, then hidden before the reply arrives: must NOT count as seen.
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.advanceTimersByTimeAsync(0);
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  releaseFirst();
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(host.textContent).toContain("You won 5 test USDm");
  expect(unseenNotifications(communityId, authorId, serverItems).has("claim_ready:credit_hidden_mid_load")).toBe(true);

  // Closing while still hidden leaves the notice unseen.
  dispose();
  dispose = undefined;
  host.replaceChildren();
  expect(unseenNotifications(communityId, authorId, serverItems).has("claim_ready:credit_hidden_mid_load")).toBe(true);

  // 2. Page is hidden when it asks, then becomes visible before the reply arrives: DOES count as seen.
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.advanceTimersByTimeAsync(0);
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  releaseFirst();
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(unseenNotifications(communityId, authorId, serverItems).size).toBe(0);

  // 3. Returning to visible after >= 60 s starts a refresh, then hiding again mid-load keeps new items unseen.
  const prize2: CommunityNotification = {
    kind: "claim_ready",
    id: "credit_return_hidden",
    at: Date.now(),
    amountAtomic: "2000000",
    tokenDecimals: 6,
  };
  serverItems = [prize2, prize1];
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(70_000);
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  releaseFirst();
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(unseenNotifications(communityId, authorId, serverItems).has("claim_ready:credit_return_hidden")).toBe(true);
});

test("leaving Notifications without having seen new notices puts the bell dot back at once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const prize: CommunityNotification = {
    kind: "claim_ready",
    id: "credit_unseen_exit",
    at: Date.now() - 60_000,
    amountAtomic: "4000000",
    tokenDecimals: 6,
  };
  let reads = 0;
  vi.stubGlobal("fetch", async () => {
    reads++;
    return Response.json({ communityId, viewerAuthorId: authorId, items: [prize] });
  });

  const [open, setOpen] = createSignal(false);
  const [covered, setCovered] = createSignal(false);
  let unread!: () => boolean;
  createRoot((stop) => {
    dispose = stop;
    unread = createUnreadNotifications({
      communityId: () => communityId,
      authorId: () => authorId,
      open,
      covered,
    });
  });

  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toBe(1);
  expect(unread()).toBe(true);

  // Opening Notifications clears the dot while the page owns the list.
  setOpen(true);
  flush();
  expect(unread()).toBe(false);

  // Leaving Notifications without rememberNotifications re-reads immediately (no 5 min wait) and restores the dot.
  setOpen(false);
  flush();
  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toBe(2);
  expect(unread()).toBe(true);

  // Leaving Notifications straight into a covered practice overlay defers the read until the overlay closes.
  setOpen(true);
  flush();
  expect(unread()).toBe(false);
  setCovered(true);
  setOpen(false);
  flush();
  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toBe(2);
  expect(unread()).toBe(false);

  setCovered(false);
  flush();
  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toBe(3);
  expect(unread()).toBe(true);

  // Once notices have actually been seen and remembered, leaving Notifications keeps the dot off.
  setOpen(true);
  flush();
  rememberNotifications(communityId, authorId, [prize]);
  setOpen(false);
  flush();
  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toBe(4);
  expect(unread()).toBe(false);
});

const otherAuthor = "0x" + "3".repeat(64);
const otherCommunity = "0x" + "4".repeat(64);
const notice = { kind: "video_failed", id: "clip", at: 1 } as const;
const reply: CommunityNotifications = {
  schema: "pirate.community-notifications/1",
  communityId,
  viewerAuthorId: authorId,
  items: [notice],
};

test.each([
  { ...reply, viewerAuthorId: undefined },
  { ...reply, viewerAuthorId: otherAuthor },
  { ...reply, communityId: otherCommunity },
])("mismatched list %# cannot supply rows or seen marks, and retry can recover", async (wrong) => {
  let matching = false;
  vi.stubGlobal("fetch", async () => Response.json(matching ? reply : wrong));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
  expect(host.querySelector("li")).toBeNull();
  window.dispatchEvent(new Event("pointerdown"));
  expect(unseenNotifications(communityId, authorId, [notice]).size).toBe(1);
  expect(unseenNotifications(communityId, otherAuthor, [notice]).size).toBe(1);
  expect(unseenNotifications(otherCommunity, authorId, [notice]).size).toBe(1);

  matching = true;
  host.querySelector("button")!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("Your video couldn’t be posted"));
  expect(unseenNotifications(communityId, authorId, [notice]).size).toBe(0);
});

test("changing viewer drops pending marks and ignores a late reply even when the community changes back", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const [author, setAuthor] = createSignal(authorId);
  const [community, setCommunity] = createSignal(communityId);
  let respond!: (response: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { respond = resolve; }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={community()} authorId={author()} />, host);
  const answer = async (body: CommunityNotifications, send = respond) => {
    send(Response.json(body));
    await vi.advanceTimersByTimeAsync(0);
    flush();
  };
  await answer({ ...reply, items: [] });
  await vi.advanceTimersByTimeAsync(300_000);
  await answer(reply);
  expect(host.textContent).toContain("Your video couldn’t be posted");

  setAuthor(otherAuthor);
  flush();
  expect(host.querySelector("li")).toBeNull();
  window.dispatchEvent(new Event("keydown"));
  expect(unseenNotifications(communityId, authorId, [notice]).size).toBe(1);
  expect(unseenNotifications(communityId, otherAuthor, [notice]).size).toBe(1);

  const late = respond;
  setCommunity(otherCommunity);
  flush();
  setCommunity(communityId);
  flush();
  const current = { ...reply, viewerAuthorId: otherAuthor };
  await answer({ ...current, items: [] });
  await answer(current, late);
  expect(host.textContent).toContain("Nothing yet");
  expect(unseenNotifications(communityId, otherAuthor, [notice]).size).toBe(1);
});

test("a quiet refresh for a different viewer clears identical rows before they can be acknowledged", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  let response: CommunityNotifications = { ...reply, items: [] };
  vi.stubGlobal("fetch", async () => Response.json(response));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId} />, host);
  await vi.advanceTimersByTimeAsync(0);
  response = reply;
  await vi.advanceTimersByTimeAsync(300_000);
  flush();
  expect(host.querySelector("li")).not.toBeNull();
  response = { ...reply, viewerAuthorId: otherAuthor };
  await vi.advanceTimersByTimeAsync(300_000);
  flush();
  expect(host.querySelector("li")).toBeNull();
  window.dispatchEvent(new Event("pointerdown"));
  expect(unseenNotifications(communityId, authorId, [notice]).size).toBe(1);
});

test("the bell counts only replies for the displayed author and community", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const [author, setAuthor] = createSignal(authorId);
  let response = reply;
  vi.stubGlobal("fetch", async () => Response.json(response));
  let unread!: () => boolean;
  createRoot((stop) => {
    dispose = stop;
    unread = createUnreadNotifications({
      communityId: () => communityId, authorId: author, open: () => false, covered: () => false,
    });
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(unread()).toBe(true);
  setAuthor(otherAuthor);
  flush();
  await vi.advanceTimersByTimeAsync(0);
  expect(unread()).toBe(false);
  response = { ...reply, viewerAuthorId: otherAuthor, communityId: otherCommunity };
  await vi.advanceTimersByTimeAsync(300_000);
  expect(unread()).toBe(false);
  response = { ...reply, viewerAuthorId: otherAuthor };
  await vi.advanceTimersByTimeAsync(300_000);
  expect(unread()).toBe(true);
});
