// Offline packaged installed-community regression for the owner-confirmed Dance
// public-video ruling. Every song is danceable and available for member videos,
// including an already-published song whose signed terms say
// allowsDerivatives:false. The installed community carries no release-baked
// per-member posting grant; the dancer's opt-in, the owner's Pass verdict, a
// signed-in account (no join gate) and ordinary publication checks decide
// everything.
//
//  - Old song (allowsDerivatives:false) + opt-in + Pass: reference selection,
//    capture and public member publication all succeed; the signed-out feed
//    lists and plays the released rendition; the private original stays restricted.
//  - Current song (allowsDerivatives:true) + opt-in + Pass: published; opt-out
//    stays private with the Pass verdict visible; a pending or not-passed
//    verdict stays private.
//
// Preserves the pre-settlement walkthrough in
// test/linux-web2-dance-packaged-walkthrough.browser.ts untouched.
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
  /** Owner verdict to record; "none" leaves the review pending. Default Pass. */
  verdict?: "pass" | "not_passed" | "none";
}): Promise<{ reviewId: string; mediaId: string; review: DanceReview }> {
  const { community, actor, clip, tag, showPubliclyIfPassed } = input;
  const verdict = input.verdict ?? "pass";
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
  let verdictDone = verdict === "none";
  for (let attempt = 1; attempt <= 6 && !verdictDone; attempt++) {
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
          verdict,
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

async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function capabilityFor(
  community: PackagedDanceCommunity,
  actor: SignedInSession,
) {
  const res = await community.call(
    `/api/media/capability?songKey=${encodeURIComponent(community.songKey)}&songRevision=1`,
    { headers: { cookie: actor.cookieHeader } },
  );
  assert.equal(res.status, 200, await res.clone().text());
  return (
    await jsonOf<{ publicPosting: { allowed: boolean; reason: string } }>(res)
  ).publicPosting;
}

async function mediaFeedIds(community: PackagedDanceCommunity) {
  const res = await community.call("/api/media/feed");
  assert.equal(res.status, 200);
  return (await jsonOf<{ items: Array<{ id: string }> }>(res)).items.map(
    (item) => item.id,
  );
}

function assertNoGrantBinding(community: PackagedDanceCommunity) {
  assert.ok(
    community.applicationBindingNames.includes("DANCE_PRIVATE_V2_POLICY_JSON"),
  );
  assert.deepEqual(
    community.applicationBindingNames.filter((name) =>
      name.includes("PUBLIC_VIDEO_POSTING"),
    ),
    [],
    "the installed release must carry no per-member posting grant",
  );
}

/** Signed-out playback of a released rendition matches the processor receipt
 * for the private take it came from. */
async function assertReleasedPlayback(
  community: PackagedDanceCommunity,
  releasedId: string,
  privateMediaId: string,
) {
  const rangeRes = await community.call(`/api/media/${releasedId}/playback`, {
    headers: { range: "bytes=0-15" },
  });
  assert.equal(rangeRes.status, 206);
  const fullRes = await community.call(`/api/media/${releasedId}/playback`);
  assert.equal(fullRes.status, 200);
  const provenance = await verifyMediaPlaybackProvenance(
    new Uint8Array(await fullRes.arrayBuffer()),
    7,
  );
  const rendered = community
    .renderedUploads()
    .find((upload) => upload.mediaId === privateMediaId);
  assert.ok(rendered, "expected the processor receipt for the private take");
  assert.equal(provenance.sha256, rendered.renderedSha256);
  assert.equal(provenance.videoCodec, "h264");
  assert.equal(provenance.audioCodec, "aac");
  assert.ok(provenance.audioProvenance.canonicalTone660HzRatio >= 0.9);
  assert.ok(provenance.audioProvenance.fakeMic440HzRatio <= 0.02);
  return provenance;
}

async function assertPrivateOriginalRestricted(
  community: PackagedDanceCommunity,
  privateMediaId: string,
  otherMember: SignedInSession,
) {
  assert.equal(
    (await community.call(`/api/media/${privateMediaId}/playback`)).status,
    401,
    "private original must be restricted signed out",
  );
  const other = await community.call(`/api/media/${privateMediaId}/playback`, {
    headers: { cookie: otherMember.cookieHeader },
  });
  assert.ok(
    [404, 410].includes(other.status),
    `private original must be denied to another member, got ${other.status}`,
  );
}

test(
  "installed Web2 Dance with an old allowsDerivatives:false song: opted-in Pass is selected, captured and published publicly with no release-baked grant",
  { timeout: 480_000 },
  async () => {
    const workTmp = await mkdtemp(join(tmpdir(), "pirate-song-policy-old-"));
    // The published song's signed terms say allowsDerivatives:false. The owner's
    // setup selection of this song as the Dance reference already succeeded in
    // fixture start-up (POST /api/dance/songs/:postId returned 200).
    const community = await startPackagedDanceCommunity({
      songAllowsPublicVideos: false,
    });
    try {
      const clip = await createSyntheticSevenSecondMp4(workTmp, 1);
      const secondMember = await community.signInDisposableMember();
      assert.equal(community.songAllowsPublicVideos, false);
      assertNoGrantBinding(community);
      const caps = await jsonOf<{
        publicVideo?: boolean;
        dance?: { captureProfile?: string };
      }>(await community.call("/api/capabilities"));
      assert.equal(caps.publicVideo, true);
      assert.equal(caps.dance?.captureProfile, "private-v2");

      // Reference selection: the old song is a Dance choice for members.
      const selection = await community.readSqliteRow<{ count: number }>(
        "SELECT count(*) AS count FROM dance_host_selections WHERE community_id=? AND song_key=?",
        [community.communityId, community.songKey],
      );
      assert.equal(selection?.count, 1);
      const catalogue = await jsonOf<{ choices: Array<{ songKey: string }> }>(
        await community.call(
          `/api/dance/catalogue?songKey=${encodeURIComponent(community.songKey)}`,
          {
            headers: {
              cookie: community.member.cookieHeader,
              "x-dance-account": community.member.accountId,
            },
          },
        ),
      );
      assert.ok(catalogue.choices.some((c) => c.songKey === community.songKey));

      // Normal entry: any signed-in account is admitted with no grant and no join gate.
      const ordinary = { allowed: true, reason: "active_member" };
      assert.deepEqual(await capabilityFor(community, community.member), ordinary);
      assert.deepEqual(await capabilityFor(community, secondMember), ordinary);

      // Capture and publication: opt-in plus owner Pass releases publicly.
      const take = await submitAndPassTakeViaApi({
        community,
        actor: community.member,
        clip,
        tag: "old_song_opt_in",
        showPubliclyIfPassed: true,
      });
      assert.equal(take.review.canonical?.verdict, "pass");
      assert.equal(take.review.canonical?.finality, "safe");
      assert.equal(take.review.publicationChoice?.showPubliclyIfPassed, true);
      assert.equal(take.review.publicationChoice?.releaseState, "released");
      const releasedId = take.review.publicationChoice?.releasedMediaId;
      assert.ok(typeof releasedId === "string" && /^[a-f0-9-]{36}$/.test(releasedId));
      assert.notEqual(releasedId, take.mediaId);
      assert.deepEqual(await mediaFeedIds(community), [releasedId]);
      await assertReleasedPlayback(community, releasedId, take.mediaId);
      await assertPrivateOriginalRestricted(community, take.mediaId, secondMember);
    } finally {
      await community.close();
      await rm(workTmp, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "installed Web2 Dance with a current allowsDerivatives:true song: opt-in Pass publishes to the signed-out phone feed; opt-out, pending and not-passed takes stay private",
  { timeout: 720_000 },
  async () => {
    const evidenceDir = process.env.PIRATE_PUBLIC_POSTING_EVIDENCE_DIR?.trim() || null;
    if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
    const workTmp = await mkdtemp(join(tmpdir(), "pirate-song-policy-new-"));
    const pageErrors: string[] = [];
    const community = await startPackagedDanceCommunity({
      songAllowsPublicVideos: true,
    });
    let browser: BrowserLike | undefined;
    let context: ContextLike | undefined;
    try {
      const [clipOn, clipOff, clipPending, clipFailed, clipSecondOn] =
        await Promise.all([
          createSyntheticSevenSecondMp4(workTmp, 2),
          createSyntheticSevenSecondMp4(workTmp, 3),
          createSyntheticSevenSecondMp4(workTmp, 4),
          createSyntheticSevenSecondMp4(workTmp, 5),
          createSyntheticSevenSecondMp4(workTmp, 6),
        ]);
      assert.equal(community.songAllowsPublicVideos, true);
      assertNoGrantBinding(community);
      const caps = await jsonOf<{ publicVideo?: boolean }>(
        await community.call("/api/capabilities"),
      );
      assert.equal(caps.publicVideo, true);
      assert.deepEqual(await mediaFeedIds(community), []);
      const secondMember = await community.signInDisposableMember();
      assert.notEqual(secondMember.accountId, community.member.accountId);

      // Opt-in + owner Pass: released publicly.
      const onTake = await submitAndPassTakeViaApi({
        community,
        actor: community.member,
        clip: clipOn,
        tag: "new_song_opt_in",
        showPubliclyIfPassed: true,
      });
      assert.equal(onTake.review.canonical?.verdict, "pass");
      assert.equal(onTake.review.publicationChoice?.releaseState, "released");
      const releasedId = onTake.review.publicationChoice?.releasedMediaId;
      assert.ok(typeof releasedId === "string" && /^[a-f0-9-]{36}$/.test(releasedId));
      assert.deepEqual(await mediaFeedIds(community), [releasedId]);
      const provenance = await assertReleasedPlayback(
        community,
        releasedId,
        onTake.mediaId,
      );
      await assertPrivateOriginalRestricted(community, onTake.mediaId, secondMember);

      // Opt-out + owner Pass: private, absent from feed and playback, verdict visible.
      const offTake = await submitAndPassTakeViaApi({
        community,
        actor: secondMember,
        clip: clipOff,
        tag: "new_song_opt_out",
        showPubliclyIfPassed: false,
      });
      assert.equal(offTake.review.canonical?.verdict, "pass");
      assert.equal(offTake.review.publicationChoice?.showPubliclyIfPassed, false);
      assert.equal(offTake.review.publicationChoice?.releaseState, "private_kept");
      assert.equal(offTake.review.publicationChoice?.reason, "show_publicly_off");
      assert.equal(offTake.review.publicationChoice?.releasedMediaId, null);
      assert.equal(
        (await community.call(`/api/media/${offTake.mediaId}/playback`)).status,
        401,
      );

      // Opt-in without a Pass (verdict still pending, then not passed): private.
      const pendingTake = await submitAndPassTakeViaApi({
        community,
        actor: secondMember,
        clip: clipPending,
        tag: "new_song_pending",
        showPubliclyIfPassed: true,
        verdict: "none",
      });
      assert.ok(!pendingTake.review.canonical, "no canonical verdict is pending");
      assert.equal(pendingTake.review.publicationChoice?.showPubliclyIfPassed, true);
      assert.notEqual(pendingTake.review.publicationChoice?.releaseState, "released");
      assert.equal(pendingTake.review.publicationChoice?.releasedMediaId, null);
      assert.equal(
        (await community.call(`/api/media/${pendingTake.mediaId}/playback`)).status,
        401,
      );
      const failedTake = await submitAndPassTakeViaApi({
        community,
        actor: secondMember,
        clip: clipFailed,
        tag: "new_song_not_passed",
        showPubliclyIfPassed: true,
        verdict: "not_passed",
      });
      assert.equal(failedTake.review.canonical?.verdict, "not_passed");
      assert.equal(failedTake.review.publicationChoice?.releaseState, "not_applicable");
      assert.equal(failedTake.review.publicationChoice?.releasedMediaId, null);
      assert.equal(
        (await community.call(`/api/media/${failedTake.mediaId}/playback`)).status,
        401,
      );
      assert.deepEqual(await mediaFeedIds(community), [releasedId]);

      // A second signed-in account also publishes with no grant of any kind.
      const secondOn = await submitAndPassTakeViaApi({
        community,
        actor: secondMember,
        clip: clipSecondOn,
        tag: "new_song_second_opt_in",
        showPubliclyIfPassed: true,
      });
      assert.equal(secondOn.review.publicationChoice?.releaseState, "released");
      const secondReleasedId = secondOn.review.publicationChoice?.releasedMediaId;
      assert.ok(typeof secondReleasedId === "string");
      assert.deepEqual(
        new Set(await mediaFeedIds(community)),
        new Set([releasedId, secondReleasedId]),
      );

      // Fresh signed-out phone-width home lists the released videos, nothing private.
      browser = await chromium.launch({
        headless: true,
        proxy: { server: community.proxyUrl },
      });
      context = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 390, height: 844 },
      });
      const page = await context.newPage();
      page.on("pageerror", (err: unknown) => pageErrors.push(String(err)));
      await page.goto(`${community.origin}/#/`, { waitUntil: "domcontentloaded" });
      await page
        .locator('[data-public-video-feed="ready"]')
        .waitFor({ state: "visible", timeout: 25_000 });
      await page
        .locator(`[data-media-post="${releasedId}"]`)
        .waitFor({ state: "visible", timeout: 15_000 });
      const dom = await page.evaluate(
        (args: { privateIds: string[] }) => {
          const html = document.body.innerHTML;
          return {
            viewportWidth: window.innerWidth,
            mediaPostIds: Array.from(document.querySelectorAll("[data-media-post]"))
              .map((el) => el.getAttribute("data-media-post"))
              .sort(),
            leakedPrivateIds: args.privateIds.filter((id) => html.includes(id)),
          };
        },
        {
          privateIds: [
            onTake.mediaId,
            offTake.mediaId,
            pendingTake.mediaId,
            failedTake.mediaId,
            secondOn.mediaId,
          ],
        },
      );
      assert.equal(dom.viewportWidth, 390);
      assert.deepEqual(dom.mediaPostIds, [releasedId, secondReleasedId].sort());
      assert.deepEqual(dom.leakedPrivateIds, []);
      const playback = await page.evaluate(async (id: string) => {
        const video = document
          .querySelector(`[data-media-post="${id}"]`)
          ?.querySelector("video") as HTMLVideoElement | null;
        if (!video) throw new Error("missing_public_video_element");
        video.muted = true;
        video.preload = "auto";
        video.load();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("video_metadata_timeout")),
            15_000,
          );
          const done = () => {
            if (video.readyState >= 2) {
              clearTimeout(timer);
              resolve();
            }
          };
          video.addEventListener("loadeddata", done, { once: true });
          video.addEventListener("canplay", done, { once: true });
          done();
        });
        await video.play();
        await new Promise((r) => setTimeout(r, 400));
        video.pause();
        return {
          src: video.getAttribute("src"),
          currentTime: video.currentTime,
          duration: video.duration,
          hasError: Boolean(video.error),
        };
      }, releasedId);
      assert.equal(playback.src, `/api/media/${releasedId}/playback`);
      assert.ok(playback.currentTime > 0.1);
      assert.ok(playback.duration > 6.5 && playback.duration < 7.5);
      assert.equal(playback.hasError, false);
      assert.deepEqual(pageErrors, []);
      if (evidenceDir) {
        await page.screenshot({
          path: join(evidenceDir, "signed-out-phone-home-public-video.png"),
          fullPage: true,
          timeout: 15_000,
        });
        await writeFile(
          join(evidenceDir, "song-policy-current-song-receipt.json"),
          JSON.stringify(
            {
              applicationBindingNames: community.applicationBindingNames,
              optIn: { reviewId: onTake.reviewId, releasedId, provenance },
              optOut: {
                reviewId: offTake.reviewId,
                releaseState: offTake.review.publicationChoice?.releaseState,
                verdict: offTake.review.canonical?.verdict,
              },
              pending: { reviewId: pendingTake.reviewId },
              notPassed: {
                reviewId: failedTake.reviewId,
                releaseState: failedTake.review.publicationChoice?.releaseState,
              },
              secondMemberReleasedId: secondReleasedId,
              signedOutHome: { ...dom, playback },
            },
            null,
            2,
          ) + "\n",
        );
      }
    } finally {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      await community.close();
      await rm(workTmp, { recursive: true, force: true }).catch(() => {});
    }
  },
);
