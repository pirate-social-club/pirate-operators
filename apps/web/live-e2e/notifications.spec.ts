// The Notifications page in the actual built App, with GET /api/notifications
// answered in the server's shape. Ways this can fail:
//  1. A row is missing, out of order or says the wrong thing.
//  2. The prize opens somewhere other than the wallet, or claims by itself.
//  3. The dance opens another page, or Back does not return to the list.
//  4. A new row is not marked, or stays marked once it has been seen.
//  5. A video that failed does not say what to do, or its row leads nowhere.
//  6. A failed read says there is nothing, or cannot be tried again.
//  7. The bell has no dot while something is new, keeps it once the page was
//     opened, or shows one to a visitor or when nothing is new.
//  8. A page that stays open never hears of anything new.
//  9. Dances already shown count as new because a newer one was judged, or
//     replies because the newest was deleted.
// 10. A reply opens another page than its song, or is not told in Arabic.
import { expect, test } from "@playwright/test";
import { origin as accountOrigin, serveAccounts } from "./account-fixture.ts";
import { catalogAuthorId, communityId, origin, ownerAuthorId, serveCommunity as serve } from "./community-fixture.ts";

const passed = "0x" + "a".repeat(64);
const hour = 3_600_000;
const failedId = "11111111-1111-4111-8111-111111111111";
const retryUntil = Date.now() + 70 * hour;
const day = new Date(retryUntil).toLocaleDateString("en", { month: "short", day: "numeric" });
const items = () => [
  { kind: "claim_ready", id: "credit_fixture_01", at: Date.now() - hour, amountAtomic: "12500000", tokenDecimals: 6 },
  { kind: "dance_reviewed", id: passed, at: Date.now() - 2 * hour, verdict: "pass" },
  { kind: "dance_reviewed", id: "0x" + "b".repeat(64), at: Date.now() - 26 * hour, verdict: "not_passed" },
  { kind: "site_job_failing", id: "drawing:1", at: Date.now() - 50 * hour, job: "drawing" },
  { kind: "site_job_failing", id: "practice_cleanup:1", at: Date.now() - 52 * hour, job: "practice_cleanup", reason: "practice_cleanup_unfinished_take_incomplete" },
  { kind: "dances_waiting", id: "2", at: Date.now() - 53 * hour, count: 2, firstEndsAt: Date.now() + 118 * hour },
  { kind: "site_job_failing", id: "ens_page:1", at: Date.now() - 54 * hour, job: "ens_page" },
  { kind: "site_job_failing", id: "backup_copy:1", at: Date.now() - 54.5 * hour, job: "backup_copy" },
  { kind: "site_job_failing", id: "backup_copy:2", at: Date.now() - 54.75 * hour, job: "backup_copy", reason: "backup_copy_unreadable" },
  { kind: "site_job_failing", id: "live_storage:1", at: Date.now() - 55 * hour, job: "live_storage" },
  { kind: "posting_funds_low", id: "1", at: Date.now() - 56 * hour },
  { kind: "speech_refused", id: "3", at: Date.now() - 58 * hour },
  { kind: "site_job_failing", id: "live_storage:2", at: Date.now() - 59 * hour, job: "live_storage", reason: "live_disk_full" },
  { kind: "removal_unfinished", id: "video-0", at: Date.now() - 60 * hour },
  { kind: "video_failed", id: "video-1", at: Date.now() - 74 * hour, reason: "media_video_too_short" },
  { kind: "video_failed", id: failedId, at: Date.now() - 98 * hour, reason: "media_processing_failed", retryUntil },
] as const;
const danceCapability = {
  version: "pirate.dance-capability/2",
  communityId,
  captureProfile: "private-v2",
  media: {
    version: "pirate.community-media/1",
    purpose: "private-review",
    policyVersion: "pirate.dance-private/1",
    maximumBytes: 50_000_000,
  },
};
const options = () => ({
  songs: true,
  joined: true,
  rewards: true,
  notifications: items(),
  getDanceCapability: () => danceCapability,
});

for (const [name, width, height] of [["phone", 390, 844], ["computer", 1440, 900]] as const)
  test(`${name}: new rows are marked until seen, and each opens its own page`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const state = await serve(page, true, false, true, "strict-origin", options());
    // Only where a row leads is under test here, not what those pages read.
    for (const pages of ["dance", "rewards"])
      await page.route(`${origin}/api/${pages}/**`, (route) =>
        route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"fixture_outage"}' }));
    await page.goto(origin + "/#/notifications");
    const rows = page.getByRole("list", { name: "Activity" }).getByRole("listitem");
    await expect(rows).toHaveText([
      "You won 12.5 test USDm 1hNew",
      "Your dance passed 2hNew",
      "Your dance didn't pass 1dNew",
      "The prize drawing isn’t working. The site keeps trying. 2dNew",
      "Removing old practice history isn’t working. The site keeps trying. An unfinished take is missing its ticket or song. 2dNew",
      "2 dances to review. The first expires in 4 days. 2dNew",
      "Your .eth page wasn’t renewed for two days and will stop opening if this goes on; ask your server operator to fix it. 2dNew",
      "No backup for two days. Ask your server operator. 2dNew",
      "Couldn’t check the last backup. Ask your server operator. 2dNew",
      "Storage for a live isn’t ready, so nobody can pay for one. Check the storage writer on the server. 2dNew",
      "New posts are waiting because the posting account has too little ETH; ask your server operator to add funds. 2dNew",
      "Speech was refused; check your credits or limit at ElevenLabs first, and ask your server operator if the key needs replacing. 2dNew",
      "Nobody can pay for a live because the live storage writer’s disk is full; free disk space on its server. 2dNew",
      "A removed video is gone from this site, but not yet from storage or the public record. The site keeps trying. 2dNew",
      "Your video couldn’t be posted. It was shorter than your part of the song. Post a longer one. This recording is unavailable. 3dNew",
      `Your video couldn’t be posted. Try again until ${day}. 4dNewCheck recording`,
    ]);
    await page.screenshot({ path: test.info().outputPath(`notifications-${name}.png`) });

    await rows.nth(1).click();
    await expect(page).toHaveURL(`${origin}/dance/${communityId}/reviews/${passed}#/notifications`);
    await expect
      .poll(() => state.events.some((event) => event.path === `/api/dance/reviews/${passed}`))
      .toBe(true);
    await page.goBack();
    await expect(page).toHaveURL(`${origin}/#/notifications`);

    await page.reload();
    await expect(rows).toHaveText([
      "You won 12.5 test USDm 1h",
      "Your dance passed 2h",
      "Your dance didn't pass 1d",
      "The prize drawing isn’t working. The site keeps trying. 2d",
      "Removing old practice history isn’t working. The site keeps trying. An unfinished take is missing its ticket or song. 2d",
      "2 dances to review. The first expires in 4 days. 2d",
      "Your .eth page wasn’t renewed for two days and will stop opening if this goes on; ask your server operator to fix it. 2d",
      "No backup for two days. Ask your server operator. 2d",
      "Couldn’t check the last backup. Ask your server operator. 2d",
      "Storage for a live isn’t ready, so nobody can pay for one. Check the storage writer on the server. 2d",
      "New posts are waiting because the posting account has too little ETH; ask your server operator to add funds. 2d",
      "Speech was refused; check your credits or limit at ElevenLabs first, and ask your server operator if the key needs replacing. 2d",
      "Nobody can pay for a live because the live storage writer’s disk is full; free disk space on its server. 2d",
      "A removed video is gone from this site, but not yet from storage or the public record. The site keeps trying. 2d",
      "Your video couldn’t be posted. It was shorter than your part of the song. Post a longer one. This recording is unavailable. 3d",
      `Your video couldn’t be posted. Try again until ${day}. 4dCheck recording`,
    ]);
    const checks: string[] = [];
    await page.route(`${origin}/api/media/${failedId}**`, (route) => {
      checks.push(route.request().method() + " " + new URL(route.request().url()).pathname);
      return route.fulfill({ json: { id: failedId, purpose: "public-feed", state: "expired", canRetry: false } });
    });
    await rows.last().getByRole("button", { name: "Check recording" }).click();
    await expect(rows.last()).toContainText("This recording is unavailable.");
    await expect(page).toHaveURL(`${origin}/#/notifications`);
    expect(checks).toEqual([`GET /api/media/${failedId}`]);
    await rows.first().click();
    await expect(page).toHaveURL(`${origin}/wallet`);
    await expect(page.getByRole("heading", { name: "Wallet", exact: true })).toBeVisible();
    expect(state.events.filter((event) => event.path.endsWith("/claim"))).toEqual([]);
  });

// A blocked member can still read the same notice, but not their owner profile
// or the recording. Only the mounted session read learns when access returns.
for (const when of ["opening", "checking", "retrying", "changing accounts",
  "checking inactive media", "retrying inactive media", "checking another notice", "posting denied"] as const)
  test(`failed recording needs a fresh check and a press after a block while ${when}`, async ({ page }) => {
    const upload = { kind: "video_failed" as const, id: failedId, at: Date.now() - hour,
      reason: "media_account_inactive" as const, retryUntil };
    const delayed = when === "checking another notice", retrying = when.startsWith("retrying");
    const other = { ...upload, id: "22222222-2222-4222-8222-222222222222", at: upload.at + 1 };
    const { accountId } = await serve(page, true, false, true, "strict-origin", {
      ...options(), notifications: delayed ? [other, upload] : [upload],
    });
    let blocked = when === "opening", switched = false, reads = 0;
    const refusal = { status: 403, json: { error: "account_blocked" } };
    await page.route(`${origin}/api/session`, route => {
      reads++;
      return route.fulfill({ json: {
        authenticated: true, blocked, authorId: switched ? catalogAuthorId : ownerAuthorId,
        mossAddress: "0x" + (switched ? "3" : "2").repeat(40),
        csrf: switched ? "other-csrf" : "fixture-csrf", creator: null, pendingConnection: null,
        publisher: true, liveHost: true, danceBootstrap: false, publicResults: "unavailable",
      } });
    });
    await page.route(`${origin}/api/profile/owner`, route =>
      blocked ? route.fulfill(refusal) : route.fallback());
    await page.route(`${origin}/api/notifications`, route => switched
      ? route.fulfill({ json: { schema: "pirate.community-notifications/1", communityId, viewerAuthorId: catalogAuthorId, items: [] } })
      : route.fallback());
    const calls: string[] = [];
    let restrictDuringRequest = when.endsWith("inactive media");
    const otherCalls: string[] = [];
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    if (delayed) await page.route(`${origin}/api/media/${other.id}**`, async route => {
      const request = route.request(), method = request.method();
      otherCalls.push(method + " " + request.headers()["x-media-account"]);
      if (otherCalls.length === 1) await held;
      await route.fulfill({ json: {
        id: other.id, purpose: "public-feed", state: method === "GET" ? "failed" : "queued",
        canRetry: method === "GET", expiresAt: retryUntil,
      } });
    });
    await page.route(`${origin}/api/media/${failedId}**`, route => {
      const request = route.request(), method = request.method();
      calls.push(method + " " + request.headers()["x-media-account"]);
      if (when === "posting denied")
        return route.fulfill({ status: 403, json: { error: "media_public_posting_not_permitted" } });
      if (restrictDuringRequest && (!retrying || method === "POST")) {
        restrictDuringRequest = false;
        blocked = true;
        return route.fulfill({ status: 403, json: { error: "media_account_inactive" } });
      }
      return route.fulfill(blocked ? refusal : { json: {
        id: failedId, purpose: "public-feed", state: method === "GET" ? "failed" : "queued",
        canRetry: method === "GET", expiresAt: retryUntil,
      } });
    });
    await page.goto(origin + "/#/notifications");
    const rows = page.getByRole("list", { name: "Activity" }).getByRole("listitem");
    const row = delayed ? rows.last() : rows;
    const button = (name: string) => row.getByRole("button", { name, exact: true });
    await expect(row).toContainText("Your video couldn’t be posted.");
    const get = "GET " + accountId, post = "POST " + accountId;
    if (!blocked) {
      await expect(row).not.toContainText("Waiting for your profile");
      if (delayed) {
        await expect(rows).toHaveCount(2);
        await rows.first().getByRole("button", { name: "Check recording" }).click();
        await expect.poll(() => otherCalls).toEqual([get]);
      }
      if (retrying) await button("Check recording").click();
      if (!restrictDuringRequest && when !== "posting denied") blocked = true;
      await button(retrying ? "Try again" : "Check recording").click();
      if (when === "posting denied") {
        await expect(row).toContainText("This recording is unavailable.");
        await expect(row.getByRole("button")).toHaveCount(0);
        expect(calls).toEqual([get]);
        return;
      }
    }
    await expect(button("Check access")).toBeVisible();
    await expect(button("Try again")).toHaveCount(0);
    const before = when === "opening" ? [] : retrying ? [get, post] : [get];
    expect(calls).toEqual(before);
    const previous = reads;
    blocked = false;
    switched = when === "changing accounts";
    if (when === "opening" || when === "checking")
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    else await button("Check access").click();
    await expect.poll(() => reads).toBeGreaterThan(previous);
    if (switched) {
      await expect(page.getByText("Nothing yet", { exact: true })).toBeVisible();
      expect(calls).toEqual(before);
      return;
    }
    await expect(button("Check recording")).toBeVisible();
    await expect(row).not.toContainText("Waiting for your profile");
    expect(calls).toEqual(before);
    if (delayed) {
      release();
      const first = rows.first();
      await expect(first.getByRole("button", { name: "Check recording" })).toBeVisible();
      expect(otherCalls).toEqual([get]);
      await first.getByRole("button", { name: "Check recording" }).click();
      await expect(first.getByRole("button", { name: "Try again" })).toBeVisible();
      expect(otherCalls).toEqual([get, get]);
      await first.getByRole("button", { name: "Try again" }).click();
      await expect(first).toContainText("Trying again.");
      expect(otherCalls).toEqual([get, get, post]);
    }
    await button("Check recording").click();
    await expect(button("Try again")).toBeVisible();
    expect(calls).toEqual([...before, get]);
    await button("Try again").click();
    await expect(row).toContainText("Trying again.");
    expect(calls).toEqual([...before, get, post]);
  });

// The rows' links name the community. Way this can fail: the member is known
// first, and the page says for good that it could not load.
test("the list waits for a community that is known after the member", async ({ page }) => {
  const state = await serve(page, true, false, true, "strict-origin", options());
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`${origin}/api/public/community`, async (route) => {
    await held;
    await route.fallback();
  });
  const member = page.waitForResponse(`${origin}/api/session`);
  await page.goto(origin + "/#/notifications");
  await (await member).finished();
  // Time enough for a page that does not wait to ask, and to fail.
  await page.waitForTimeout(500);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(state.events.filter((event) => event.path === "/api/notifications")).toEqual([]);
  release();
  await expect(page.getByRole("list", { name: "Activity" }).getByRole("listitem")).toHaveCount(items().length);
});

test("a failed read says so and can be tried again", async ({ page }) => {
  await serve(page, true, false, true, "strict-origin", { ...options(), notifications: [] });
  let down = true;
  await page.route(`${origin}/api/notifications`, (route) =>
    down ? route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"fixture_outage"}' }) : route.fallback());
  await page.goto(origin + "/#/notifications");
  await expect(page.getByRole("alert")).toHaveText("Couldn’t load notifications");
  await expect(page.getByText("Nothing yet", { exact: true })).toHaveCount(0);
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Nothing yet", { exact: true })).toBeVisible();
});

for (const [name, width, height] of [["phone", 390, 844], ["computer", 1440, 900]] as const)
  test(`${name}: the bell has a dot until the page has been opened`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await serve(page, true, false, true, "strict-origin", options());
    await page.goto(origin + "/#/songs");
    const bell = page.getByRole(name === "phone" ? "button" : "link", { name: "Notifications" }),
      dot = bell.locator(".bg-primary");
    await expect(dot).toBeVisible();
    await bell.click();
    await expect(page.getByRole("list", { name: "Activity" })).toBeVisible();
    await expect(dot).toHaveCount(0);
    const onLeave = page.waitForResponse(`${origin}/api/notifications`);
    await page.goto(origin + "/#/songs");
    await (await onLeave).finished();
    const read = page.waitForResponse(`${origin}/api/notifications`);
    await page.reload();
    await read;
    await expect(bell).toBeVisible();
    await expect(dot).toHaveCount(0);
  });

test("the bell of a page that stays open gets its dot by itself", async ({ page }) => {
  await page.clock.install();
  await serve(page, true, false, true, "strict-origin", { ...options(), notifications: [] });
  const read = page.waitForResponse(`${origin}/api/notifications`);
  await page.goto(origin + "/#/songs");
  await read;
  const dot = page.getByRole("link", { name: "Notifications" }).locator(".bg-primary");
  await expect(dot).toHaveCount(0);
  await page.route(`${origin}/api/notifications`, (route) => route.fulfill({
    json: { schema: "pirate.community-notifications/1", communityId, viewerAuthorId: ownerAuthorId, items: items() },
  }));
  await page.clock.fastForward(5 * 60_000);
  await expect(dot).toBeVisible();
});

test("an open Notifications page reads again after five minutes and shows a new prize", async ({ page }) => {
  await page.clock.install();
  await serve(page, true, false, true, "strict-origin", { ...options(), notifications: [] });
  const firstRead = page.waitForResponse(`${origin}/api/notifications`);
  await page.goto(origin + "/#/notifications");
  await (await firstRead).finished();
  await expect(page.getByText("Nothing yet", { exact: true })).toBeVisible();
  await page.route(`${origin}/api/notifications`, (route) => route.fulfill({
    json: { schema: "pirate.community-notifications/1", communityId, viewerAuthorId: ownerAuthorId, items: [items()[0]!] },
  }));
  const secondRead = page.waitForResponse(`${origin}/api/notifications`);
  await page.clock.fastForward(5 * 60_000);
  await (await secondRead).finished();
  await expect(page.getByRole("list", { name: "Activity" }).getByRole("listitem")).toHaveText([
    "You won 12.5 test USDm 1hNew",
  ]);
});

test("dances that were already shown give no dot once the newest is judged", async ({ page }) => {
  await page.clock.install();
  let told = 5, count = 2;
  await serve(page, true, false, true, "strict-origin", options());
  await page.route(`${origin}/api/notifications`, (route) => route.fulfill({
    json: { schema: "pirate.community-notifications/1", communityId, viewerAuthorId: ownerAuthorId, items: [
      { kind: "dances_waiting", id: String(told), at: Date.now() - hour, count, firstEndsAt: Date.now() + 118 * hour },
    ] },
  }));
  await page.goto(origin + "/#/notifications");
  await expect(page.getByText("2 dances to review.")).toBeVisible();
  const onLeave = page.waitForResponse(`${origin}/api/notifications`);
  await page.goto(origin + "/#/songs");
  await (await onLeave).finished();
  const dot = page.getByRole("link", { name: "Notifications" }).locator(".bg-primary");
  const readAgain = async () => {
    const read = page.waitForResponse(`${origin}/api/notifications`);
    await page.clock.fastForward(5 * 60_000);
    await (await read).finished();
  };
  [told, count] = [4, 1];
  // The second read starts only after the page has taken the first.
  await readAgain();
  await readAgain();
  await expect(dot).toHaveCount(0);
  told = 6;
  await readAgain();
  await expect(dot).toBeVisible();
});

test("replies open their song, are told in Arabic, and only a later one is new", async ({ page }) => {
  const mine = "c".repeat(64), postId = "0x" + "d".repeat(64), start = Date.now() - 5 * hour;
  let at = start + 2, count = 2;
  await serve(page, true, false, true, "strict-origin", options());
  await page.route(`${origin}/api/notifications`, (route) => route.fulfill({
    json: { schema: "pirate.community-notifications/1", communityId, viewerAuthorId: ownerAuthorId, items: [
      { kind: "comment_reply", id: `${mine}:${at}`, at, count, postId },
      { kind: "song_comment", id: `${postId}:${start}`, at: start, count: 1, postId },
    ] },
  }));
  const rows = page.getByRole("list", { name: "Activity" }).getByRole("listitem");
  await page.goto(origin + "/#/notifications");
  await expect(rows).toHaveText(["2 replies to your comment 5hNew", "Someone commented on your song 5hNew"]);
  [at, count] = [start + 1, 1];
  await page.reload();
  await expect(rows).toHaveText(["Someone replied to your comment 5h", "Someone commented on your song 5h"]);
  [at, count] = [start + 3, 2];
  await page.goto(origin + "/?lang=ar#/notifications");
  await expect(rows).toHaveText(["الردود على تعليقك: 2 5hNew", "هناك تعليق على أغنيتك 5h"]);
  await expect(rows.first().locator('[lang="ar"][dir="rtl"]')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("replies-ar.png") });
  await rows.first().click();
  await expect(page).toHaveURL(`${origin}/?lang=ar#song-${postId}`);
});

test("a visitor's bell has no dot and asks for nothing", async ({ page }) => {
  const state = await serve(page, false, false, true, "strict-origin", options());
  await page.goto(origin + "/#/songs");
  await expect(page.getByRole("link", { name: "Notifications" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Notifications" }).locator(".bg-primary")).toHaveCount(0);
  expect(state.events.filter((event) => event.path === "/api/notifications")).toEqual([]);
});

test("owner posting, speech, .eth renewal, backup copy and live disk notices also appear in Arabic with rtl attributes", async ({ page }) => {
  await serve(page, true, false, true, "strict-origin", {
    ...options(),
    notifications: [
      { kind: "posting_funds_low", id: "1", at: Date.now() - hour },
      { kind: "speech_refused", id: "3", at: Date.now() - 2 * hour },
      { kind: "site_job_failing", id: "ens_page:1", at: Date.now() - 3 * hour, job: "ens_page" },
      { kind: "site_job_failing", id: "backup_copy:1", at: Date.now() - 3.5 * hour, job: "backup_copy" },
      { kind: "site_job_failing", id: "backup_copy:2", at: Date.now() - 3.75 * hour, job: "backup_copy", reason: "backup_copy_unreadable" },
      { kind: "site_job_failing", id: "live_storage:2", at: Date.now() - 4 * hour, job: "live_storage", reason: "live_disk_full" },
    ],
  });
  await page.goto(origin + "/?lang=ar#/notifications");
  const rows = page.getByRole("list", { name: "Activity" }).getByRole("listitem");
  await expect(rows).toHaveText([
    "المنشورات الجديدة في الانتظار لأن حساب النشر يحتاج إلى ETH؛ اطلب من مشغّل الخادم إضافة رصيد. 1hNew",
    "رُفضت خدمة الكلام؛ تحقّق أولًا من رصيدك أو الحد المسموح به في ElevenLabs، واطلب من مشغّل الخادم استبدال المفتاح إذا لزم الأمر. 2hNew",
    "لم تُجدَّد صفحتك على .eth منذ يومين وستتوقّف عن الفتح إذا استمر ذلك؛ اطلب من مشغّل الخادم إصلاحها. 3hNew",
    "لا توجد نسخة احتياطية منذ يومين. اسأل مشغّل الخادم. 3hNew",
    "تعذّر التحقّق من آخر نسخة احتياطية. اسأل مشغّل الخادم. 3hNew",
    "لا يمكن لأحد الدفع لبث مباشر لأن قرص كاتب تخزين البث ممتلئ؛ أفرغ مساحة على الخادم. 4hNew",
  ]);
  for (let i = 0; i < 6; i++) {
    const label = rows.nth(i).locator('[lang="ar"][dir="rtl"]');
    await expect(label).toHaveCount(1);
  }
});

test("an unknown kind of notice shows nothing instead of Your dance didn't pass", async ({ page }) => {
  await serve(page, true, false, true, "strict-origin", { ...options(), notifications: [] });
  await page.route(`${origin}/api/notifications`, (route) => route.fulfill({
    json: {
      schema: "pirate.community-notifications/1",
      communityId, viewerAuthorId: ownerAuthorId,
      items: [{ kind: "unknown_future_notice", id: "future-1", at: Date.now() - hour }],
    },
  }));
  await page.goto(origin + "/#/notifications");
  await expect(page.getByText("Nothing yet", { exact: true })).toBeVisible();
  await expect(page.getByText("Your dance didn't pass")).toHaveCount(0);
});

test("low post room (< 5 GiB) warns the owner in English and Arabic", async ({ page }) => {
  await serve(page, true, false, true, "strict-origin", {
    ...options(),
    notifications: [{ kind: "site_job_failing", id: "media_space:1", at: Date.now() - hour, job: "media_space", reason: "post_room_low" }],
  });
  await page.goto(origin + "/#/notifications");
  const rows = page.getByRole("list", { name: "Activity" }).getByRole("listitem");
  await expect(rows).toHaveText([
    "Less than 5 GiB is left for new posts. Free some disk space or use a larger disk before posting stops. 1hNew",
  ]);
  await page.goto(origin + "/?lang=ar#/notifications");
  await expect(rows).toHaveText([
    "بقي أقل من 5 GiB للمنشورات الجديدة. أفرغ مساحة على القرص أو استخدم قرصًا أكبر قبل أن يتوقّف النشر. 1h",
  ]);
  await expect(rows.first().locator('[lang="ar"][dir="rtl"]')).toHaveCount(1);
});

test("notifications after sign-in ended asks to sign in again instead of Couldn't load notifications and loads after signing in", async ({ page }) => {
  const app = await serveAccounts(page);
  app.signedInAs("first");
  let signedIn = true;
  await page.route(`${accountOrigin}/api/auth/verify`, async (route) => {
    signedIn = true;
    await route.fallback();
  });
  await page.route(`${accountOrigin}/api/notifications`, (route) =>
    signedIn
      ? route.fulfill({
          json: {
            schema: "pirate.community-notifications/1",
            communityId, viewerAuthorId: app.currentAuthorId(),
            items: [items()[0]!],
          },
        })
      : route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"session_required"}' }),
  );
  await page.goto(accountOrigin + "/#/songs");
  await expect(page.getByRole("link", { name: "Notifications" })).toBeVisible();
  // Session expires on the server while the tab is still open.
  signedIn = false;
  app.signedInAs(null);
  await page.getByRole("link", { name: "Notifications" }).click();
  await expect(page.getByText("You were signed out", { exact: true })).toBeVisible();
  await expect(page.getByText("Couldn’t load notifications")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await page.getByRole("main").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("list", { name: "Activity" }).getByRole("listitem")).toHaveText([
    "You won 12.5 test USDm 1hNew",
  ]);
});

test("leaving Notifications after a failed load or unacknowledged quiet refresh puts the bell dot back at once", async ({ page }) => {
  await page.clock.install();
  let mode: "empty" | "fail" | "prize" = "fail";
  await serve(page, true, false, true, "strict-origin", { ...options(), notifications: [] });
  await page.route(`${origin}/api/notifications`, (route) => {
    if (mode === "fail") {
      return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"fixture_outage"}' });
    }
    return route.fulfill({
      json: {
        schema: "pirate.community-notifications/1",
        communityId, viewerAuthorId: ownerAuthorId,
        items: mode === "empty" ? [] : [items()[0]!],
      },
    });
  });

  const bell = page.getByRole("link", { name: "Notifications" });
  const dot = bell.locator(".bg-primary");

  // 1. Failed load on Notifications: leaving restores the dot at once when the server answers.
  await page.goto(origin + "/#/songs");
  await expect(bell).toBeVisible();
  await bell.click();
  await expect(page.getByRole("alert")).toHaveText("Couldn’t load notifications");
  mode = "prize";
  const restoreOnLeave = page.waitForResponse(`${origin}/api/notifications`);
  await page.goBack();
  await (await restoreOnLeave).finished();
  await expect(dot).toBeVisible();

  // 2. Unacknowledged 5-minute quiet refresh on Notifications: leaving via Back puts the dot back at once.
  mode = "empty";
  await bell.click();
  await expect(page.getByText("Nothing yet", { exact: true })).toBeVisible();
  mode = "prize";
  const quietRead = page.waitForResponse(`${origin}/api/notifications`);
  await page.clock.fastForward(5 * 60_000);
  await (await quietRead).finished();
  await expect(page.getByRole("list", { name: "Activity" }).getByRole("listitem")).toHaveText([
    "You won 12.5 test USDm 1hNew",
  ]);
  const exitRead = page.waitForResponse(`${origin}/api/notifications`);
  await page.goBack();
  await (await exitRead).finished();
  await expect(dot).toBeVisible();
});

test("switching away before Notifications replies leaves notices unseen and restores the bell dot on exit", async ({ page }) => {
  await page.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });
    Object.assign(window, {
      __setHidden: (next: boolean) => {
        hidden = next;
        document.dispatchEvent(new Event("visibilitychange"));
      },
    });
  });
  let requestArrived!: () => void;
  const arrived = new Promise<void>((resolve) => { requestArrived = resolve; });
  let releaseLoad!: () => void;
  let holdNext = false;
  await serve(page, true, false, true, "strict-origin", { ...options(), notifications: [items()[0]!] });
  await page.route(`${origin}/api/notifications`, async (route) => {
    if (holdNext) {
      holdNext = false;
      requestArrived();
      await new Promise<void>((resolve) => { releaseLoad = resolve; });
    }
    await route.fallback();
  });

  await page.goto(origin + "/#/songs");
  const bell = page.getByRole("link", { name: "Notifications" });
  const dot = bell.locator(".bg-primary");
  await expect(dot).toBeVisible();

  holdNext = true;
  const hiddenResponse = page.waitForResponse(`${origin}/api/notifications`);
  await bell.click();
  await arrived;
  await page.evaluate(() => (window as unknown as { __setHidden(next: boolean): void }).__setHidden(true));
  releaseLoad();
  await (await hiddenResponse).finished();
  await expect(page.getByRole("list", { name: "Activity" }).getByRole("listitem")).toHaveText([
    "You won 12.5 test USDm 1hNew",
  ]);

  const exitRead = page.waitForResponse(`${origin}/api/notifications`);
  await page.goBack();
  await (await exitRead).finished();
  await expect(dot).toBeVisible();
});
