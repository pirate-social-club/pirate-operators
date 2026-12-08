// Offline packaged browser + API qualification of permitted Dance public-video
// feed publication through both normal installed Web2 entries:
// (1) resolveWeb2PrivateDanceV2Inputs (DANCE_PRIVATE_V2_PUBLIC_VIDEO_POSTING_JSON)
// (2) /api/capabilities verifying the account-scoped controller-signed
//     CommunityMediaPostingDecision on-chain before advertising publicVideo: true.
//
// Preserves PR #147's existing pre-settlement walkthrough untouched in
// test/linux-web2-dance-packaged-walkthrough.browser.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { Hex } from "viem";
import type { CommunityFeed } from "../packages/community/application-api.ts";
import { sha256 as mediaSha256 } from "../packages/community-media/validation.ts";
import type { DanceReview } from "../packages/dance/contracts.ts";
import {
  startPackagedDanceCommunity,
  verifyMediaPlaybackProvenance,
  type PackagedDanceCommunity,
  type SignedInSession,
} from "./fixtures/linux-web2-dance-packaged-community.ts";

const execFileAsync = promisify(execFile);
const webRequire = createRequire(
  new URL("../apps/web/package.json", import.meta.url),
);
const { chromium } = webRequire("@playwright/test") as {
  chromium: {
    launch(options: Record<string, unknown>): Promise<BrowserLike>;
  };
};

interface BrowserLike {
  newContext(options: Record<string, unknown>): Promise<ContextLike>;
  close(): Promise<void>;
}
interface ContextLike {
  addCookies(cookies: Array<Record<string, unknown>>): Promise<void>;
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}
interface LocatorLike {
  locator(selector: string): LocatorLike;
  first(): LocatorLike;
  count(): Promise<number>;
  textContent(): Promise<string | null>;
  getAttribute(name: string): Promise<string | null>;
  click(options?: Record<string, unknown>): Promise<void>;
  waitFor(options?: Record<string, unknown>): Promise<void>;
  isEnabled(): Promise<boolean>;
}
interface PageLike {
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  url(): string;
  locator(selector: string): LocatorLike;
  getByRole(role: string, options?: Record<string, unknown>): LocatorLike;
  getByText(text: string | RegExp, options?: Record<string, unknown>): LocatorLike;
  waitForFunction<T>(
    fn: (...args: unknown[]) => T,
    arg?: unknown,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  evaluate<T, A = void>(fn: (arg: A) => T, arg?: A): Promise<T>;
  screenshot(options: { path: string; fullPage?: boolean; timeout?: number }): Promise<Buffer>;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

async function createSyntheticSevenSecondMp4(
  dir: string,
  variant: number,
): Promise<{
  bytes: Uint8Array;
  sha256: string;
}> {
  const path = join(dir, `synthetic-7s-${variant}.mp4`);
  await execFileAsync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=360x640:rate=30:duration=7",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${440 + variant * 15}:sample_rate=48000:duration=7`,
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-metadata",
    `comment=take-${variant}`,
    path,
  ]);
  const bytes = new Uint8Array(await readFile(path));
  return { bytes, sha256: await mediaSha256(bytes) };
}

async function submitAndPassTakeViaApi(input: {
  community: PackagedDanceCommunity;
  actor: SignedInSession;
  clip: { bytes: Uint8Array; sha256: string };
  tag: string;
  showPubliclyIfPassed: boolean;
}): Promise<{ reviewId: string; mediaId: string; review: DanceReview }> {
  const { community, actor, clip, tag, showPubliclyIfPassed } = input;
  const authHeaders = {
    origin: community.origin,
    cookie: actor.cookieHeader,
    "x-csrf-token": actor.csrf,
    "x-dance-account": actor.accountId,
    "content-type": "application/json",
  };
  // Refresh the normal public song feed so chain_scan_state tracks newly mined
  // Anvil blocks (matching the browser journey where Home loads /api/feed
  // before opening Dance) and retry catalogue only on dance_publication_index_pending.
  let catalogueRes: Response | undefined;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const feedSync = await community.call("/api/feed");
    assert.equal(feedSync.status, 200, await feedSync.clone().text());
    catalogueRes = await community.call(
      `/api/dance/catalogue?songKey=${encodeURIComponent(community.songKey)}`,
      {
        headers: {
          cookie: actor.cookieHeader,
          "x-dance-account": actor.accountId,
        },
      },
    );
    if (catalogueRes.status === 200) break;
    const errBody = await catalogueRes.clone().text();
    if (
      catalogueRes.status === 503 &&
      errBody.includes("dance_publication_index_pending")
    ) {
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    break;
  }
  assert.ok(catalogueRes);
  assert.equal(catalogueRes.status, 200, await catalogueRes.clone().text());
  const catalogue = (await catalogueRes.json()) as {
    choices: Array<{
      communityId: string;
      songKey: string;
      songRevision: number;
      audioSha256: string;
      reference: { id: string; revision: number } | null;
      offerId: string | null;
    }>;
  };
  assert.ok(catalogue.choices.length >= 1, "expected at least one Dance catalogue choice");
  const choice = catalogue.choices[0]!;
  const target = {
    communityId: choice.communityId,
    songKey: choice.songKey,
    songRevision: choice.songRevision,
    audioSha256: choice.audioSha256,
    reference: choice.reference,
    offerId: choice.offerId,
  };

  const captureRes = await community.call("/api/dance/captures", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      version: "pirate.dance-capture-request/2",
      commandId: `cap_${tag}`,
      target,
      publication: { kind: "private" },
      consent: {
        accepted: true,
        version: community.dancePolicy.consent.version,
        termsHash: community.dancePolicy.consent.termsHash,
        publicityPolicyHash: community.dancePolicy.consent.publicityPolicyHash,
      },
    }),
  });
  assert.equal(captureRes.status, 200, await captureRes.clone().text());
  const capture = (await captureRes.json()) as {
    captureId: string;
    captureHash: string;
    startSample: number;
    durationSamples: number;
    songRevision: number;
  };

  const reserveRes = await community.call("/api/media", {
    method: "POST",
    headers: {
      ...authHeaders,
      "x-dance-capture-id": capture.captureId,
      "x-dance-capture-hash": capture.captureHash,
    },
    body: JSON.stringify({
      requestId: `req_${tag}`,
      songKey: community.songKey,
      songRevision: capture.songRevision,
      recordingSha256: clip.sha256,
      bytes: clip.bytes.byteLength,
      startSample: capture.startSample,
      durationSamples: capture.durationSamples,
      purpose: "private-review",
      publicConsent: false,
    }),
  });
  assert.equal(reserveRes.status, 201, await reserveRes.clone().text());
  const reserved = (await reserveRes.json()) as { id: string };

  const uploadRes = await community.call(`/api/media/${reserved.id}/upload`, {
    method: "PUT",
    headers: {
      origin: community.origin,
      cookie: actor.cookieHeader,
      "x-csrf-token": actor.csrf,
      "x-dance-account": actor.accountId,
    },
    body: Buffer.from(clip.bytes),
  });
  assert.equal(uploadRes.status, 200, await uploadRes.clone().text());

  const readyDeadline = Date.now() + 45_000;
  let statusState = "";
  while (Date.now() < readyDeadline) {
    const statusRes = await community.call(`/api/media/${reserved.id}`, {
      headers: {
        cookie: actor.cookieHeader,
        "x-dance-account": actor.accountId,
      },
    });
    assert.equal(statusRes.status, 200, await statusRes.clone().text());
    const statusBody = (await statusRes.json()) as { state: string; error?: string };
    statusState = statusBody.state;
    if (statusState === "ready") break;
    assert.notEqual(
      statusState,
      "failed",
      `private media render failed for ${tag}: ${statusBody.error}`,
    );
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(statusState, "ready", `media did not reach ready for ${tag}`);

  const submitRes = await community.call("/api/dance/reviews", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      commandId: `sub_${tag}`,
      captureId: capture.captureId,
      mediaId: reserved.id,
      recordingSha256: `0x${clip.sha256}`,
      showPubliclyIfPassed,
    }),
  });
  assert.equal(submitRes.status, 200, await submitRes.clone().text());

  // Issue canonical Pass verdict as second signed-in operator. Attempt 1 records
  // intentAcceptedAtMs; if Anvil is behind it, sync Anvil ahead of wall clock
  // and retry with the same idempotent commandId until 200 DanceReceipt returns.
  let verdictDone = false;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const verdictRes = await community.call(
      `/api/dance/reviews/${capture.captureId}/verdict`,
      {
        method: "POST",
        headers: {
          origin: community.origin,
          cookie: community.operator.cookieHeader,
          "x-csrf-token": community.operator.csrf,
          "x-dance-account": community.operator.accountId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commandId: `verdict_${tag}`,
          revision: 1,
          verdict: "pass",
          consentVersion: community.reviewerConsentVersion,
        }),
      },
    );
    if (verdictRes.status === 200) {
      verdictDone = true;
      break;
    }
    const errText = await verdictRes.text();
    assert.ok(
      verdictRes.status === 503,
      `unexpected verdict failure for ${tag} (${verdictRes.status}): ${errText}`,
    );
    await community.syncAnvilClockAheadOf(Date.now(), 5);
  }
  assert.equal(verdictDone, true, `Pass verdict did not reach safe finality for ${tag}`);

  const reviewRes = await community.call(`/api/dance/reviews/${capture.captureId}`, {
    headers: {
      cookie: actor.cookieHeader,
      "x-dance-account": actor.accountId,
    },
  });
  assert.equal(reviewRes.status, 200, await reviewRes.clone().text());
  const review = (await reviewRes.json()) as DanceReview;
  return { reviewId: capture.captureId, mediaId: reserved.id, review };
}

test(
  "installed Web2 Dance public-video posting decision qualifies /api/capabilities, signed-out phone-width PublicVideoFeedSection playback, switch-off, non-opt-in isolation, and unpermitted negative control",
  { timeout: 360_000 },
  async () => {
    const evidenceDir =
      process.env.PIRATE_PERMITTED_FEED_EVIDENCE_DIR?.trim() || null;
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
    }
    const workTmp = await mkdtemp(join(tmpdir(), "pirate-permitted-feed-"));
    const pageErrors: Array<{ actor: string; message: string }> = [];
    const screenshots: Array<{ step: string; path: string }> = [];

    const saveShot = async (page: PageLike, name: string) => {
      if (!evidenceDir) return null;
      const fullPath = join(evidenceDir, `${name}.png`);
      await page.screenshot({ path: fullPath, fullPage: true, timeout: 15_000 });
      screenshots.push({ step: name, path: fullPath });
      return fullPath;
    };

    const community = await startPackagedDanceCommunity();
    let browser: BrowserLike | undefined;
    const openContexts: ContextLike[] = [];
    try {
      const [clipNeg, clipOff, clipSecondOff, clipSecondOn] = await Promise.all([
        createSyntheticSevenSecondMp4(workTmp, 1),
        createSyntheticSevenSecondMp4(workTmp, 2),
        createSyntheticSevenSecondMp4(workTmp, 3),
        createSyntheticSevenSecondMp4(workTmp, 4),
      ]);
      browser = await chromium.launch({
        headless: true,
        proxy: { server: community.proxyUrl },
        args: [
          "--use-fake-ui-for-media-stream",
          "--use-fake-device-for-media-stream",
          `--use-file-for-fake-video-capture=${community.fakeMediaDevice.videoY4mPath}`,
          `--use-file-for-fake-audio-capture=${community.fakeMediaDevice.audioWavPath}`,
        ],
      });

      const openPhonePage = async (
        actorLabel: string,
        session?: SignedInSession,
      ) => {
        const context = await browser!.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width: 390, height: 844 },
        });
        openContexts.push(context);
        if (session) {
          await context.addCookies([
            {
              name: session.cookieName,
              value: session.cookieValue,
              url: community.origin,
              httpOnly: true,
              secure: true,
              sameSite: "Lax",
            },
          ]);
        }
        const page = await context.newPage();
        page.on("pageerror", (err: unknown) => {
          pageErrors.push({ actor: actorLabel, message: String(err) });
        });
        return { context, page };
      };

      // =====================================================================
      // Stage 1: Explicit negative control (unpermitted installed community)
      // =====================================================================
      const negCapsRes = await community.call("/api/capabilities");
      assert.equal(negCapsRes.status, 200);
      const negCaps = (await negCapsRes.json()) as {
        publicVideo?: boolean;
        dance?: { captureProfile?: string };
      };
      assert.equal(negCaps.publicVideo, undefined);
      assert.equal(negCaps.dance?.captureProfile, "private-v2");

      const negTake = await submitAndPassTakeViaApi({
        community,
        actor: community.member,
        clip: clipNeg,
        tag: "neg_control",
        showPubliclyIfPassed: true,
      });
      assert.equal(negTake.review.canonical?.canonical, true);
      assert.equal(negTake.review.canonical?.verdict, "pass");
      assert.equal(negTake.review.canonical?.finality, "safe");
      assert.equal(negTake.review.publicationChoice?.showPubliclyIfPassed, true);
      assert.equal(negTake.review.publicationChoice?.releaseState, "not_permitted");
      assert.equal(
        negTake.review.publicationChoice?.reason,
        "owner_decision_pending",
      );
      assert.equal(negTake.review.publicationChoice?.releasedMediaId, null);

      const negFeedRes = await community.call("/api/media/feed");
      assert.equal(negFeedRes.status, 200);
      const negFeed = (await negFeedRes.json()) as { items: unknown[] };
      assert.deepEqual(negFeed.items, []);

      assert.equal(
        (await community.call(`/api/media/${negTake.mediaId}/playback`)).status,
        401,
      );

      const negBrowser = await openPhonePage("signed-out-negative");
      await negBrowser.page.goto(`${community.origin}/#/`, {
        waitUntil: "domcontentloaded",
      });
      await negBrowser.page
        .locator(`a[href*="#song-${community.songPostId}"]`)
        .first()
        .waitFor({ state: "visible", timeout: 25_000 });
      const negHomeDom = await negBrowser.page.evaluate(
        (mediaId: string) => ({
          publicVideoSection: Boolean(
            document.querySelector("[data-public-video-feed]"),
          ),
          mediaPostCount: document.querySelectorAll("[data-media-post]").length,
          leakedPrivateId: document.body.innerHTML.includes(mediaId),
        }),
        negTake.mediaId,
      );
      assert.equal(negHomeDom.publicVideoSection, false);
      assert.equal(negHomeDom.mediaPostCount, 0);
      assert.equal(negHomeDom.leakedPrivateId, false);
      await saveShot(negBrowser.page, "01-negative-control-signed-out-home");
      await negBrowser.context.close();

      // =====================================================================
      // Stage 2: Rebind installed community with account-scoped controller-
      // signed CommunityMediaPostingDecision (disposable keys)
      // =====================================================================
      const rebound = await community.rebindPublicVideoPosting({
        accountId: community.member.accountId,
        wallet: community.member.wallet,
      });
      assert.ok(
        rebound.applicationBindingNames.includes(
          "DANCE_PRIVATE_V2_PUBLIC_VIDEO_POSTING_JSON",
        ),
        "installed NativeGraph must carry DANCE_PRIVATE_V2_PUBLIC_VIDEO_POSTING_JSON",
      );

      const permCapsRes = await community.call("/api/capabilities");
      assert.equal(permCapsRes.status, 200);
      const permCaps = (await permCapsRes.json()) as {
        publicVideo?: boolean;
        dance?: { captureProfile?: string };
      };
      assert.equal(permCaps.publicVideo, true);
      assert.equal(permCaps.dance?.captureProfile, "private-v2");

      // =====================================================================
      // Stage 3: Switch-off (showPubliclyIfPassed: false) & non-opt-in /
      // unpermitted second-user controls
      // =====================================================================
      const offTake = await submitAndPassTakeViaApi({
        community,
        actor: community.member,
        clip: clipOff,
        tag: "switch_off",
        showPubliclyIfPassed: false,
      });
      assert.equal(offTake.review.canonical?.canonical, true);
      assert.equal(offTake.review.canonical?.verdict, "pass");
      assert.equal(offTake.review.publicationChoice?.showPubliclyIfPassed, false);
      assert.equal(offTake.review.publicationChoice?.releaseState, "private_kept");
      assert.equal(offTake.review.publicationChoice?.reason, "show_publicly_off");
      assert.equal(offTake.review.publicationChoice?.releasedMediaId, null);

      const secondMember = await community.signInDisposableMember();
      assert.notEqual(secondMember.accountId, community.member.accountId);
      assert.notEqual(secondMember.wallet, community.member.wallet);

      // No separate second media grant for another user / user who did not opt in.
      const secondCapRes = await community.call(
        `/api/media/capability?songKey=${encodeURIComponent(community.songKey)}&songRevision=1`,
        { headers: { cookie: secondMember.cookieHeader } },
      );
      assert.equal(secondCapRes.status, 200, await secondCapRes.clone().text());
      const secondCap = (await secondCapRes.json()) as {
        publicPosting: { allowed: boolean; reason: string };
      };
      assert.equal(secondCap.publicPosting.allowed, false);
      assert.equal(
        secondCap.publicPosting.reason,
        "media_posting_decision_account_mismatch",
      );

      const secondDirectReserve = await community.call("/api/media", {
        method: "POST",
        headers: {
          origin: community.origin,
          cookie: secondMember.cookieHeader,
          "x-csrf-token": secondMember.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          requestId: "second_member_unpermitted_public_01",
          songKey: community.songKey,
          songRevision: 1,
          recordingSha256: clipSecondOff.sha256,
          bytes: clipSecondOff.bytes.byteLength,
          startSample: 0,
          durationSamples: 7 * 48_000,
          purpose: "public-feed",
          publicConsent: true,
        }),
      });
      assert.equal(secondDirectReserve.status, 403);
      assert.deepEqual(await secondDirectReserve.json(), {
        error: "media_public_posting_not_permitted",
      });

      const secondOffTake = await submitAndPassTakeViaApi({
        community,
        actor: secondMember,
        clip: clipSecondOff,
        tag: "second_off",
        showPubliclyIfPassed: false,
      });
      assert.equal(
        secondOffTake.review.publicationChoice?.releaseState,
        "private_kept",
      );
      assert.equal(secondOffTake.review.publicationChoice?.releasedMediaId, null);

      const secondOnTake = await submitAndPassTakeViaApi({
        community,
        actor: secondMember,
        clip: clipSecondOn,
        tag: "second_on_unpermitted",
        showPubliclyIfPassed: true,
      });
      assert.equal(
        secondOnTake.review.publicationChoice?.releaseState,
        "not_permitted",
      );
      assert.equal(
        secondOnTake.review.publicationChoice?.reason,
        "media_posting_decision_account_mismatch",
      );
      assert.equal(secondOnTake.review.publicationChoice?.releasedMediaId, null);

      const feedBeforePermitted = (await (
        await community.call("/api/media/feed")
      ).json()) as { items: unknown[] };
      assert.deepEqual(feedBeforePermitted.items, []);
      const publicMediaRowsBefore = await community.readSqliteRow<{ count: number }>(
        "SELECT count(*) AS count FROM community_media WHERE community_id=? AND purpose='public-feed'",
        [community.communityId],
      );
      assert.equal(publicMediaRowsBefore?.count ?? 0, 0);

      // =====================================================================
      // Stage 4: Permitted member opt-in (showPubliclyIfPassed: true) via
      // phone-width browser UI + operator Pass UI + fresh signed-out home UI
      // =====================================================================
      const memberUi = await openPhonePage("member-permitted", community.member);
      const operatorUi = await openPhonePage("operator-permitted", community.operator);

      await memberUi.page.goto(`${community.origin}/#/`, {
        waitUntil: "domcontentloaded",
      });
      await memberUi.page
        .locator(`a[href*="#song-${community.songPostId}"]`)
        .first()
        .click();
      await memberUi.page
        .locator('nav[aria-label="Song activities"] a[href*="/dance/"]')
        .first()
        .click();
      await memberUi.page
        .locator('[data-dance-song="ready"]')
        .waitFor({ state: "visible", timeout: 20_000 });
      await memberUi.page
        .locator('button[aria-label^="Open Dance 1"]')
        .first()
        .click();
      await memberUi.page
        .locator('[data-dance-selection="ready"]')
        .waitFor({ state: "visible", timeout: 15_000 });
      await memberUi.page
        .getByRole("button", { name: "Do this dance", exact: true })
        .click();
      await memberUi.page
        .getByRole("button", { name: "Accept and continue", exact: true })
        .click();
      await memberUi.page
        .locator('[data-dance-recorder="camera"]')
        .waitFor({ state: "visible", timeout: 25_000 });
      await memberUi.page.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>(
          'video[aria-label="Camera preview"]',
        );
        return Boolean(video && video.srcObject && video.readyState >= 1);
      }, undefined, { timeout: 15_000 });

      const uploadsBefore = community.renderedUploads().length;
      await memberUi.page.locator('button[aria-label="Record"]').click({ timeout: 15_000 });
      await memberUi.page
        .locator('[data-dance-recorder="review"]')
        .waitFor({ state: "visible", timeout: 60_000 });
      const publicSwitch = memberUi.page.locator("[data-dance-video-switch]");
      await publicSwitch.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await publicSwitch.getAttribute("aria-checked"), "true");
      await saveShot(memberUi.page, "02-member-ready-to-submit");

      const uploadsAfter = community.renderedUploads();
      assert.equal(uploadsAfter.length, uploadsBefore + 1);
      const browserUploadReceipt = uploadsAfter.at(-1)!;

      await memberUi.page
        .getByRole("button", { name: "Submit for review", exact: true })
        .click();
      await memberUi.page
        .getByRole("heading", { name: "Submitted", exact: true })
        .waitFor({ state: "visible", timeout: 25_000 });
      await saveShot(memberUi.page, "03-member-submitted");

      const submittedRow = await community.readSqliteRow<{
        review_id: string;
        receipt_json: string;
      }>(
        "SELECT review_id, receipt_json FROM dance_reviews WHERE community_id=? AND account_id=? ORDER BY rowid DESC LIMIT 1",
        [community.communityId, community.member.accountId],
      );
      assert.ok(submittedRow);
      const permittedReviewId = submittedRow.review_id;
      const permittedPrivateMediaId = (
        JSON.parse(submittedRow.receipt_json) as { mediaId: string }
      ).mediaId;
      assert.equal(permittedPrivateMediaId, browserUploadReceipt.mediaId);

      // Operator issues Pass verdict via phone-width browser UI.
      await operatorUi.page.goto(`${community.origin}/#/`, {
        waitUntil: "domcontentloaded",
      });
      await operatorUi.page
        .locator(`a[href*="#song-${community.songPostId}"]`)
        .first()
        .click();
      await operatorUi.page
        .locator('nav[aria-label="Song activities"] a[href*="/dance/"]')
        .first()
        .click();
      await operatorUi.page
        .locator('[data-dance-song="ready"]')
        .waitFor({ state: "visible", timeout: 20_000 });
      await operatorUi.page.locator("[data-dance-open-queue]").click();
      await operatorUi.page
        .locator('[data-dance-owner="queue"]')
        .waitFor({ state: "visible", timeout: 20_000 });
      await operatorUi.page
        .getByRole("button", { name: "Review recording", exact: true })
        .first()
        .click();
      await operatorUi.page
        .locator('[data-dance-owner="detail"]')
        .waitFor({ state: "visible", timeout: 20_000 });

      const passButton = operatorUi.page.getByRole("button", {
        name: "Pass",
        exact: true,
      });
      const emptyQueueText = operatorUi.page.getByText(
        "No recordings are waiting for review.",
        { exact: true },
      );
      await community.syncAnvilClockAheadOf(Date.now(), 5);
      for (let attempt = 1; attempt <= 6; attempt++) {
        await passButton.waitFor({ state: "visible", timeout: 10_000 });
        await passButton.click();
        const settled = await Promise.race([
          emptyQueueText
            .waitFor({ state: "visible", timeout: 30_000 })
            .then(() => "committed" as const),
          operatorUi.page
            .locator('[data-dance-owner="detail"] [role="alert"]')
            .waitFor({ state: "visible", timeout: 20_000 })
            .then(() => "alert" as const),
        ]);
        if (settled === "committed") break;
        const alertText = (
          await operatorUi.page
            .locator('[data-dance-owner="detail"] [role="alert"]')
            .first()
            .textContent()
        )?.trim();
        assert.ok(
          alertText?.includes("Waiting for chain confirmation"),
          `unexpected operator verdict UI error: ${alertText}`,
        );
        await community.syncAnvilClockAheadOf(Date.now(), 5);
      }
      assert.equal(await emptyQueueText.count(), 1);
      await saveShot(operatorUi.page, "04-operator-pass-committed");

      const permittedReviewRes = await community.call(
        `/api/dance/reviews/${permittedReviewId}`,
        {
          headers: {
            cookie: community.member.cookieHeader,
            "x-dance-account": community.member.accountId,
          },
        },
      );
      assert.equal(permittedReviewRes.status, 200);
      const permittedReview = (await permittedReviewRes.json()) as DanceReview;
      assert.equal(permittedReview.canonical?.canonical, true);
      assert.equal(permittedReview.canonical?.verdict, "pass");
      assert.equal(permittedReview.canonical?.finality, "safe");
      assert.equal(permittedReview.publicationChoice?.showPubliclyIfPassed, true);
      assert.equal(permittedReview.publicationChoice?.releaseState, "released");
      const releasedMediaId = permittedReview.publicationChoice?.releasedMediaId;
      assert.ok(
        typeof releasedMediaId === "string" &&
          /^[a-f0-9-]{36}$/.test(releasedMediaId),
        `expected releasedMediaId UUID, got ${String(releasedMediaId)}`,
      );
      assert.notEqual(
        releasedMediaId,
        permittedPrivateMediaId,
        "released public media ID must be distinct from private capture media ID",
      );

      // Verify member DanceResultPage reports posted-to-feed copy.
      await memberUi.page.goto(
        `${community.origin}/dance/${encodeURIComponent(community.communityId)}/reviews/${encodeURIComponent(permittedReviewId)}`,
        { waitUntil: "domcontentloaded" },
      );
      await memberUi.page
        .locator('[data-dance-result="ready"]')
        .waitFor({ state: "visible", timeout: 20_000 });
      await memberUi.page
        .getByText(
          "Your dance passed review. Your video was posted to the community feed.",
          { exact: true },
        )
        .waitFor({ state: "visible", timeout: 10_000 });
      await saveShot(memberUi.page, "05-member-result-released");

      // Verify API separation: /api/media/feed vs /api/feed (Song/Live rows).
      const mediaFeedRes = await community.call("/api/media/feed");
      assert.equal(mediaFeedRes.status, 200);
      const mediaFeed = (await mediaFeedRes.json()) as {
        items: Array<{ id: string; title: string; playbackUrl: string; durationMs: number }>;
      };
      assert.equal(mediaFeed.items.length, 1);
      assert.equal(mediaFeed.items[0]!.id, releasedMediaId);
      assert.equal(mediaFeed.items[0]!.title, community.songTitle);
      assert.equal(
        mediaFeed.items[0]!.playbackUrl,
        `/api/media/${releasedMediaId}/playback`,
      );

      const mainFeedRes = await community.call("/api/feed");
      assert.equal(mainFeedRes.status, 200);
      const mainFeed = (await mainFeedRes.json()) as CommunityFeed;
      assert.equal(mainFeed.schema, "pirate.community-feed/1");
      assert.equal(mainFeed.communityId, community.communityId);
      assert.ok(
        mainFeed.posts.some(
          (p) =>
            p.manifest.postId === community.songPostId &&
            p.manifest.title === community.songTitle,
        ),
        "/api/feed must continue serving Song rows",
      );
      assert.ok(
        Array.isArray(mainFeed.livePosts) && mainFeed.livePosts.length === 0,
        "/api/feed livePosts must remain an empty array distinct from Dance media",
      );
      assert.equal(
        JSON.stringify(mainFeed).includes(releasedMediaId),
        false,
        "released Dance media post must stay distinct from /api/feed Song and Live rows",
      );

      // Verify signed-out byte-range + full playback provenance of released rendition.
      const rangeRes = await community.call(
        `/api/media/${releasedMediaId}/playback`,
        { headers: { range: "bytes=0-15" } },
      );
      assert.equal(rangeRes.status, 206);
      assert.equal((await rangeRes.arrayBuffer()).byteLength, 16);

      const fullPlaybackRes = await community.call(
        `/api/media/${releasedMediaId}/playback`,
      );
      assert.equal(fullPlaybackRes.status, 200);
      const releasedBytes = new Uint8Array(await fullPlaybackRes.arrayBuffer());
      const playbackProvenance = await verifyMediaPlaybackProvenance(
        releasedBytes,
        7,
      );
      assert.equal(playbackProvenance.sha256, browserUploadReceipt.renderedSha256);
      assert.equal(playbackProvenance.videoCodec, "h264");
      assert.equal(playbackProvenance.audioCodec, "aac");
      assert.ok(playbackProvenance.audioProvenance.canonicalTone660HzRatio >= 0.9);
      assert.ok(playbackProvenance.audioProvenance.fakeMic440HzRatio <= 0.02);

      // Original private captures remain strictly inaccessible signed-out and to other users.
      for (const privId of [
        negTake.mediaId,
        offTake.mediaId,
        secondOffTake.mediaId,
        secondOnTake.mediaId,
        permittedPrivateMediaId,
      ]) {
        assert.equal(
          (await community.call(`/api/media/${privId}/playback`)).status,
          401,
          `private media ${privId} must return 401 signed-out`,
        );
      }
      const secondMemberPrivateRes = await community.call(
        `/api/media/${permittedPrivateMediaId}/playback`,
        {
          headers: { cookie: secondMember.cookieHeader },
        },
      );
      const secondMemberPrivateContentType =
        secondMemberPrivateRes.headers.get("content-type") ?? "";
      assert.ok(
        secondMemberPrivateContentType.includes("application/json"),
        `expected JSON denial body for second member private playback, got content-type=${secondMemberPrivateContentType}`,
      );
      const secondMemberPrivateBody = (await secondMemberPrivateRes.json()) as {
        error?: string;
      };
      assert.ok(
        (secondMemberPrivateRes.status === 410 &&
          secondMemberPrivateBody.error === "dance_media_unavailable") ||
          (secondMemberPrivateRes.status === 404 &&
            secondMemberPrivateBody.error === "media_not_found"),
        `original private capture must be denied to a second member (410 dance_media_unavailable or 404 media_not_found), got ${secondMemberPrivateRes.status} ${JSON.stringify(secondMemberPrivateBody)}`,
      );

      // =====================================================================
      // Fresh signed-out phone-width (390x844) home shell verification &
      // real browser <video> playback of the released rendition
      // =====================================================================
      const signedOutHome = await openPhonePage("signed-out-home-permitted");
      // Add one harmless non-session probe cookie so a regression from
      // credentials: "omit" to "same-origin" on /api/media/feed is detectable
      // on the actual wire Cookie header (verified via headerValue("cookie")
      // against a positive-control same-origin request that DOES send it).
      const probeCookieName = "pirate_omit_probe";
      const probeCookieValue = "no_session_probe_1";
      await signedOutHome.context.addCookies([
        {
          name: probeCookieName,
          value: probeCookieValue,
          url: community.origin,
          httpOnly: false,
          secure: true,
          sameSite: "Lax",
        },
      ]);
      const observedFeedRequests: Array<{
        url: string;
        cookieHeader: string | null;
        status: number;
      }> = [];
      const observedSameOriginProbeRequests: Array<{
        url: string;
        cookieHeader: string | null;
        status: number;
      }> = [];
      const headerReads: Promise<void>[] = [];
      let observedCapsPublicVideo: boolean | undefined;
      signedOutHome.page.on("response", (res: unknown) => {
        const r = res as {
          url(): string;
          status(): number;
          request(): { headerValue(name: string): Promise<string | null> };
          json(): Promise<Record<string, unknown>>;
        };
        const u = new URL(r.url());
        if (u.pathname === "/api/media/feed") {
          headerReads.push(
            r
              .request()
              .headerValue("cookie")
              .then((cookieHeader) => {
                observedFeedRequests.push({
                  url: u.pathname,
                  cookieHeader,
                  status: r.status(),
                });
              }),
          );
        } else if (u.pathname === "/api/capabilities" || u.pathname === "/api/feed") {
          headerReads.push(
            r
              .request()
              .headerValue("cookie")
              .then((cookieHeader) => {
                observedSameOriginProbeRequests.push({
                  url: u.pathname,
                  cookieHeader,
                  status: r.status(),
                });
              }),
          );
          if (u.pathname === "/api/capabilities" && r.status() === 200) {
            headerReads.push(
              r
                .json()
                .then((body) => {
                  if (typeof body.publicVideo === "boolean") {
                    observedCapsPublicVideo = body.publicVideo;
                  }
                })
                .catch(() => {}),
            );
          }
        }
      });

      await signedOutHome.page.goto(`${community.origin}/#/`, {
        waitUntil: "domcontentloaded",
      });
      await signedOutHome.page
        .locator('[data-public-video-feed="ready"]')
        .waitFor({ state: "visible", timeout: 25_000 });
      await signedOutHome.page
        .locator(`[data-media-post="${releasedMediaId}"]`)
        .waitFor({ state: "visible", timeout: 15_000 });
      await signedOutHome.page
        .locator(`a[href*="#song-${community.songPostId}"]`)
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      await Promise.all(headerReads);

      const homeDom = await signedOutHome.page.evaluate(
        (args: {
          releasedId: string;
          songPostId: string;
          privateIds: string[];
        }) => {
          const cards = Array.from(
            document.querySelectorAll("[data-media-post]"),
          ).map((el) => el.getAttribute("data-media-post"));
          const html = document.body.innerHTML;
          return {
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            publicFeedSectionReady: Boolean(
              document.querySelector('[data-public-video-feed="ready"]'),
            ),
            mediaPostIds: cards,
            hasSongRow: Boolean(
              document.querySelector(`a[href*="#song-${args.songPostId}"]`),
            ),
            leakedPrivateIds: args.privateIds.filter((id) => html.includes(id)),
          };
        },
        {
          releasedId: releasedMediaId,
          songPostId: community.songPostId,
          privateIds: [
            negTake.mediaId,
            offTake.mediaId,
            secondOffTake.mediaId,
            secondOnTake.mediaId,
            permittedPrivateMediaId,
          ],
        },
      );
      assert.equal(homeDom.viewportWidth, 390);
      assert.equal(homeDom.viewportHeight, 844);
      assert.equal(homeDom.publicFeedSectionReady, true);
      assert.deepEqual(homeDom.mediaPostIds, [releasedMediaId]);
      assert.equal(homeDom.hasSongRow, true);
      assert.deepEqual(homeDom.leakedPrivateIds, []);
      assert.equal(observedCapsPublicVideo, true);
      assert.ok(
        observedSameOriginProbeRequests.some(
          (req) =>
            req.status === 200 &&
            req.cookieHeader?.includes(`${probeCookieName}=${probeCookieValue}`) ===
              true,
        ),
        `positive control failed: expected same-origin request to send probe cookie, got ${JSON.stringify(observedSameOriginProbeRequests)}`,
      );
      assert.ok(
        observedFeedRequests.length >= 1 &&
          observedFeedRequests.every(
            (req) => req.status === 200 && req.cookieHeader === null,
          ),
        `expected /api/media/feed fetched with credentials omitted (no wire Cookie header even when probe cookie is present), got ${JSON.stringify(observedFeedRequests)}`,
      );

      // Play the released rendition in Chromium inside the signed-out home card.
      const videoPlayback = await signedOutHome.page.evaluate(
        async (releasedId: string) => {
          const card = document.querySelector(`[data-media-post="${releasedId}"]`);
          const video = card?.querySelector("video") as HTMLVideoElement | null;
          if (!video) throw new Error("missing_public_video_element");
          video.muted = true;
          video.preload = "auto";
          video.load();
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error(`video_metadata_timeout_readyState_${video.readyState}`)),
              15_000,
            );
            const done = () => {
              if (video.readyState >= 2) {
                clearTimeout(timeout);
                resolve();
              }
            };
            video.addEventListener("loadeddata", done, { once: true });
            video.addEventListener("canplay", done, { once: true });
            video.addEventListener(
              "error",
              () => {
                clearTimeout(timeout);
                reject(new Error(`video_error_${video.error?.code ?? "unknown"}`));
              },
              { once: true },
            );
            done();
          });
          await video.play();
          await new Promise<void>((resolve, reject) => {
            const deadline = Date.now() + 10_000;
            const check = () => {
              if (video.currentTime > 0.15) {
                resolve();
                return;
              }
              if (Date.now() > deadline) {
                reject(new Error(`video_did_not_advance_${video.currentTime}`));
                return;
              }
              setTimeout(check, 100);
            };
            check();
          });
          video.pause();
          return {
            src: video.getAttribute("src"),
            currentSrc: video.currentSrc,
            readyState: video.readyState,
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight,
            duration: video.duration,
            currentTime: video.currentTime,
            hasError: Boolean(video.error),
          };
        },
        releasedMediaId,
      );
      assert.equal(videoPlayback.src, `/api/media/${releasedMediaId}/playback`);
      assert.ok(videoPlayback.readyState >= 2);
      assert.equal(videoPlayback.videoWidth, community.fakeMediaDevice.videoWidth);
      assert.equal(videoPlayback.videoHeight, community.fakeMediaDevice.videoHeight);
      assert.ok(videoPlayback.duration > 6.5 && videoPlayback.duration < 7.5);
      assert.ok(videoPlayback.currentTime > 0.15);
      assert.equal(videoPlayback.hasError, false);
      await saveShot(
        signedOutHome.page,
        "06-signed-out-phone-home-public-video-playing",
      );

      assert.deepEqual(
        pageErrors,
        [],
        `unexpected uncaught page errors: ${JSON.stringify(pageErrors)}`,
      );

      if (evidenceDir) {
        const receipt = {
          schema: "pirate.dance-permitted-public-feed-receipt/1",
          recordedAtIso: new Date().toISOString(),
          origin: community.origin,
          communityId: community.communityId,
          songPostId: community.songPostId,
          songKey: community.songKey,
          songTitle: community.songTitle,
          negativeControlUnpermitted: {
            capabilitiesPublicVideo: negCaps.publicVideo ?? null,
            reviewId: negTake.reviewId,
            privateMediaId: negTake.mediaId,
            releaseState: negTake.review.publicationChoice?.releaseState,
            reason: negTake.review.publicationChoice?.reason,
            releasedMediaId: negTake.review.publicationChoice?.releasedMediaId,
            mediaFeedItemCount: negFeed.items.length,
            signedOutHomeDom: negHomeDom,
          },
          installedRebind: {
            bindingPresent: rebound.applicationBindingNames.includes(
              "DANCE_PRIVATE_V2_PUBLIC_VIDEO_POSTING_JSON",
            ),
            decisionScope: rebound.decision.decision,
            capabilitiesPublicVideo: permCaps.publicVideo,
          },
          switchOffAndNonOptInControls: {
            memberSwitchOff: {
              reviewId: offTake.reviewId,
              privateMediaId: offTake.mediaId,
              releaseState: offTake.review.publicationChoice?.releaseState,
              reason: offTake.review.publicationChoice?.reason,
              releasedMediaId: offTake.review.publicationChoice?.releasedMediaId,
            },
            secondMemberUnpermitted: {
              wallet: secondMember.wallet,
              accountId: secondMember.accountId,
              capability: secondCap.publicPosting,
              directPublicReserveStatus: secondDirectReserve.status,
              switchOffReleaseState:
                secondOffTake.review.publicationChoice?.releaseState,
              optInUnpermittedReleaseState:
                secondOnTake.review.publicationChoice?.releaseState,
              optInUnpermittedReason:
                secondOnTake.review.publicationChoice?.reason,
            },
          },
          permittedBrowserRelease: {
            permittedReviewId,
            privateMediaId: permittedPrivateMediaId,
            secondMemberPrivatePlaybackDenial: {
              status: secondMemberPrivateRes.status,
              error: secondMemberPrivateBody.error ?? null,
            },
            releasedMediaId,
            transactionHash: permittedReview.canonical?.transactionHash ?? null,
            mediaFeedItemCount: mediaFeed.items.length,
            apiFeedDistinctFromMediaFeed: true,
            playbackProvenance,
            signedOutPhoneHome: {
              dom: homeDom,
              observedSameOriginProbeRequests,
              observedFeedRequests,
              videoPlayback,
            },
          },
          screenshots,
          pageErrors,
        };
        await writeFile(
          join(evidenceDir, "permitted-public-feed-receipt.json"),
          JSON.stringify(receipt, null, 2) + "\n",
        );
        await writeFile(
          join(evidenceDir, "permitted-public-feed-summary.md"),
          [
            "# Offline Packaged Dance Permitted Public-Video Feed Qualification",
            "",
            `Origin: ${community.origin}`,
            `Community ID: ${community.communityId}`,
            `Song Post ID: ${community.songPostId} (${community.songTitle})`,
            `Negative control (unpermitted): capabilities.publicVideo=undefined, review=${negTake.reviewId}, releaseState=${negTake.review.publicationChoice?.releaseState}, reason=${negTake.review.publicationChoice?.reason}, feedItems=0`,
            `Installed binding rebind: DANCE_PRIVATE_V2_PUBLIC_VIDEO_POSTING_JSON bound for member account ${community.member.accountId} (${community.member.wallet}), capabilities.publicVideo=true`,
            `Switch-off control: review=${offTake.reviewId}, releaseState=${offTake.review.publicationChoice?.releaseState}, reason=${offTake.review.publicationChoice?.reason}, feedItems=0`,
            `Second non-permitted member control: account=${secondMember.accountId} (${secondMember.wallet}), capability=${secondCap.publicPosting.reason}, directReserve=403, switchOff=${secondOffTake.review.publicationChoice?.releaseState}, optIn=${secondOnTake.review.publicationChoice?.releaseState} (${secondOnTake.review.publicationChoice?.reason})`,
            `Permitted release: review=${permittedReviewId}, privateMediaId=${permittedPrivateMediaId} (401 signed-out, ${secondMemberPrivateRes.status} ${secondMemberPrivateBody.error ?? ""} second member), releasedMediaId=${releasedMediaId}, onChainTx=${permittedReview.canonical?.transactionHash ?? "none"}`,
            `Signed-out 390x844 home: PublicVideoFeedSection ready, exactly 1 data-media-post=${releasedMediaId}, video played (${videoPlayback.videoWidth}x${videoPlayback.videoHeight}, duration=${videoPlayback.duration.toFixed(2)}s, currentTime=${videoPlayback.currentTime.toFixed(2)}s), /api/media/feed fetched with credentials omitted, distinct from /api/feed Song rows.`,
            "",
            "## Screenshots",
            ...screenshots.map((s) => `- ${s.step}: ${s.path}`),
            "",
          ].join("\n"),
        );
      }
    } finally {
      for (const ctx of openContexts) {
        await ctx.close().catch(() => {});
      }
      await browser?.close().catch(() => {});
      await community.close();
      await rm(workTmp, { recursive: true, force: true }).catch(() => {});
    }
  },
);
