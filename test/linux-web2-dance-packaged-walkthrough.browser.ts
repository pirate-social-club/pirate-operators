// Offline browser qualification of the normal phone-width Dance capture/submit
// UI through a second signed-in operator's verdict UI, member result UI,
// community feed visibility, and Wallet state on a disposable packaged Linux
// Web2 community (built with real apps/web/dist/live assets and full-launch.mjs).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import type { Hex } from "viem";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import {
  danceSubmissionId,
  decodeDanceRegistration,
} from "../packages/dance-chain/v2/wire.ts";
import type {
  DancePublicVerdictsPage,
  DanceReview,
} from "../packages/dance/contracts.ts";
import type {
  RewardCredit,
  RewardWalletView,
} from "../packages/rewards/contracts.ts";
import {
  startPackagedDanceCommunity,
  verifyMediaPlaybackProvenance,
  type PackagedDanceCommunity,
  type RenderedUploadReceipt,
} from "./fixtures/linux-web2-dance-packaged-community.ts";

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
  evaluate<T>(fn: (el: Element) => T): Promise<T>;
}
interface RequestLike {
  method(): string;
  url(): string;
  allHeaders(): Promise<Record<string, string>>;
  postData(): string | null;
}
interface PageLike {
  reload(): Promise<unknown>;
  waitForRequest(matches: (request: RequestLike) => boolean): Promise<RequestLike>;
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

interface HttpSetupReceipt {
  category: "http_setup";
  step: string;
  timestampIso: string;
  detail: string;
  facts: Record<string, unknown>;
}

interface BrowserUiActionReceipt {
  category: "browser_ui_action";
  index: number;
  actor: "member" | "operator";
  action: string;
  url: string;
  timestampIso: string;
  screenshot: string | null;
  observedDom: Record<string, unknown>;
  verifiedFacts: Record<string, unknown>;
}

/** With rewards on, a song's activities open from its rewards button. */
async function openSongRewards(page: PageLike): Promise<void> {
  await page
    .getByRole("button", { name: /^Rewards, \d+ activit(y|ies)$/ })
    .click({ timeout: 20_000 });
}

test(
  "offline phone-width Dance capture/submit browser UI -> second-operator verdict UI -> member result, feed visibility, and Wallet on a disposable packaged community",
  { timeout: 300_000 },
  async (t) => {
    const evidenceDir = process.env.PIRATE_WALKTHROUGH_EVIDENCE_DIR?.trim() || null;
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
    }
    const httpSetup: HttpSetupReceipt[] = [];
    const browserUiActions: BrowserUiActionReceipt[] = [];
    const consoleErrors: Array<{ actor: string; message: string }> = [];
    const pageErrors: Array<{ actor: string; message: string }> = [];
    const apiEvents: Array<{
      actor: string;
      method: string;
      path: string;
      status: number;
    }> = [];

    const recordHttpSetup = (entry: {
      step: string;
      detail: string;
      facts: Record<string, unknown>;
    }) => {
      httpSetup.push({
        category: "http_setup",
        timestampIso: new Date().toISOString(),
        ...entry,
      });
    };

    const saveScreenshot = async (
      page: PageLike,
      slug: string,
    ): Promise<string | null> => {
      if (!evidenceDir) return null;
      const filename = `${String(browserUiActions.length + 1).padStart(2, "0")}-${slug}.png`;
      const fullPath = join(evidenceDir, filename);
      await page.screenshot({ path: fullPath, fullPage: true, timeout: 15_000 });
      return fullPath;
    };

    const recordUiAction = async (input: {
      page: PageLike;
      actor: "member" | "operator";
      action: string;
      slug: string;
      observedDom: Record<string, unknown>;
      verifiedFacts: Record<string, unknown>;
    }) => {
      const screenshot = await saveScreenshot(input.page, input.slug);
      console.error(
        `[walkthrough-ui] #${browserUiActions.length + 1} [${input.actor}] ${input.action}`,
      );
      browserUiActions.push({
        category: "browser_ui_action",
        index: browserUiActions.length + 1,
        actor: input.actor,
        action: input.action,
        url: input.page.url(),
        timestampIso: new Date().toISOString(),
        screenshot,
        observedDom: input.observedDom,
        verifiedFacts: input.verifiedFacts,
      });
    };

    const community: PackagedDanceCommunity = await startPackagedDanceCommunity({
      recordHttpSetupStep: recordHttpSetup,
    });
    let browser: BrowserLike | undefined;
    let memberContext: ContextLike | undefined;
    let operatorContext: ContextLike | undefined;
    try {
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

      const openContextFor = async (
        actor: "member" | "operator",
        session: PackagedDanceCommunity["member"],
        viewport: { width: number; height: number },
      ) => {
        const context = await browser!.newContext({
          ignoreHTTPSErrors: true,
          viewport,
        });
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
        const page = await context.newPage();
        page.on("console", (msg: unknown) => {
          const m = msg as { type(): string; text(): string };
          if (m.type() === "error") {
            console.error(`[walkthrough-console-error:${actor}] ${m.text()}`);
            consoleErrors.push({ actor, message: m.text() });
          }
        });
        page.on("pageerror", (err: unknown) => {
          console.error(`[walkthrough-pageerror:${actor}] ${String(err)}`);
          pageErrors.push({ actor, message: String(err) });
        });
        page.on("response", (res: unknown) => {
          const r = res as {
            url(): string;
            status(): number;
            request(): { method(): string };
            text(): Promise<string>;
          };
          const u = new URL(r.url());
          if (u.pathname.startsWith("/api/")) {
            if (u.pathname.startsWith("/api/media") || r.status() >= 400) {
              if (r.status() >= 400) {
                void r
                  .text()
                  .then((body) =>
                    console.error(
                      `[walkthrough-api:${actor}] ${r.request().method()} ${u.pathname} -> ${r.status()} body=${body.slice(0, 400)}`,
                    ),
                  )
                  .catch(() => {});
              } else {
                console.error(
                  `[walkthrough-api:${actor}] ${r.request().method()} ${u.pathname} -> ${r.status()}`,
                );
              }
            }
            apiEvents.push({
              actor,
              method: r.request().method(),
              path: u.pathname,
              status: r.status(),
            });
          }
        });
        return { context, page };
      };

      // Phone-width viewport (< 768 px) is required by dancePostingAllowed().
      const openedMember = await openContextFor(
        "member",
        community.member,
        { width: 390, height: 844 },
      );
      memberContext = openedMember.context;
      const memberPage = openedMember.page;

      const openedOperator = await openContextFor(
        "operator",
        community.operator,
        { width: 390, height: 844 },
      );
      operatorContext = openedOperator.context;
      const operatorPage = openedOperator.page;

    // -------------------------------------------------------------------------
    // UI Action 1: Member opens Community Home Feed on phone-width viewport
    // -------------------------------------------------------------------------
    await memberPage.goto(`${community.origin}/#/`, { waitUntil: "domcontentloaded" });
    const songLinkOnFeed = memberPage
      .locator(`a[href*="#song-${community.songPostId}"]`)
      .first();
    await songLinkOnFeed.waitFor({ state: "visible", timeout: 25_000 });
    const feedSongHeading = (
      await memberPage.getByText(community.songTitle, { exact: true }).first().textContent()
    )?.trim();
    assert.equal(feedSongHeading, community.songTitle);
    const viewportMetrics = await memberPage.evaluate(() => ({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      origin: location.origin,
      isSecureContext: window.isSecureContext,
    }));
    assert.equal(viewportMetrics.innerWidth, 390);
    assert.equal(viewportMetrics.origin, community.origin);
    assert.equal(viewportMetrics.isSecureContext, true);
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Open community home feed at phone width (390x844)",
      slug: "member-home-feed",
      observedDom: {
        songTitle: feedSongHeading,
        songLinkHref: await songLinkOnFeed.getAttribute("href"),
        viewport: viewportMetrics,
      },
      verifiedFacts: {
        communityId: community.communityId,
        songPostId: community.songPostId,
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 2: Member opens song detail and navigates to Dance via UI link
    // -------------------------------------------------------------------------
    await songLinkOnFeed.click();
    await openSongRewards(memberPage);
    const danceActivityLink = memberPage
      .locator('nav[aria-label="Song activities"] a[href*="/dance/"]')
      .first();
    await danceActivityLink.waitFor({ state: "visible", timeout: 20_000 });
    const danceHref = await danceActivityLink.getAttribute("href");
    await danceActivityLink.click();
    await memberPage
      .locator('[data-dance-song="ready"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    const danceChoiceButton = memberPage
      .locator('button[aria-label^="Open Dance 1"]')
      .first();
    await danceChoiceButton.waitFor({ state: "visible", timeout: 15_000 });
    const danceChoiceLabel = await danceChoiceButton.getAttribute("aria-label");
    assert.equal(danceChoiceLabel, "Open Dance 1 · 7 s");
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Open song detail and click Dance activity link",
      slug: "member-dance-song-list",
      observedDom: {
        danceHref,
        danceChoiceLabel,
      },
      verifiedFacts: {
        songKey: community.songKey,
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 3: Select Dance 1, click Do this dance, accept terms, open camera
    // -------------------------------------------------------------------------
    await danceChoiceButton.click();
    await memberPage
      .locator('[data-dance-selection="ready"]')
      .waitFor({ state: "visible", timeout: 15_000 });
    const doThisDanceButton = memberPage.getByRole("button", {
      name: "Do this dance",
      exact: true,
    });
    await doThisDanceButton.waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(await doThisDanceButton.isEnabled(), true);
    await doThisDanceButton.click();

    const acceptTermsButton = memberPage.getByRole("button", {
      name: "Accept and continue",
      exact: true,
    });
    await acceptTermsButton.waitFor({ state: "visible", timeout: 15_000 });
    const termsText = (
      await memberPage.locator('section[aria-label="Captured Dance terms"]').textContent()
    )?.trim();
    assert.ok(termsText?.includes("Before you record"));
    await acceptTermsButton.click();

    await memberPage
      .locator('[data-dance-recorder="camera"]')
      .waitFor({ state: "visible", timeout: 25_000 });
    const recordButton = memberPage.locator('button[aria-label="Record"]');
    await recordButton.waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(await recordButton.isEnabled(), true);
    await memberPage.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>(
        'video[aria-label="Camera preview"]',
      );
      return Boolean(video && video.srcObject && video.readyState >= 1);
    }, undefined, { timeout: 15_000 });
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Select Dance 1, accept terms, and open live fake-device camera preview",
      slug: "member-camera-preview",
      observedDom: {
        recorderState: "camera",
        termsHeadingPresent: true,
        recordButtonLabel: await recordButton.getAttribute("aria-label"),
      },
      verifiedFacts: {
        postingViewportWidth: 390,
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 4: Record 7-second take from deterministic fake media device,
    // upload to /api/media, wait for packaged dance-renderer.mjs to reach ready
    // -------------------------------------------------------------------------
    console.error("[walkthrough-ui] clicking Record button...");
    await recordButton.click({ timeout: 15_000 });
    console.error("[walkthrough-ui] Record clicked; watching recorder state...");
    const recordDeadline = Date.now() + 60_000;
    let lastStateLog = "";
    let checkpointBeforeMine: string | null = null;
    let minedBlockNumber: bigint | null = null;
    while (Date.now() < recordDeadline) {
      const snap = await memberPage.evaluate(() => {
        const root = document.querySelector("[data-dance-recorder]");
        const statusEl = document.querySelector('[role="status"]');
        const alertEl = document.querySelector('[role="alert"]');
        const elapsedEl = document.querySelector("[data-dance-recorder] span, [data-dance-recorder] p");
        return {
          state: root?.getAttribute("data-dance-recorder") ?? null,
          statusText: statusEl?.textContent?.trim() ?? null,
          alertText: alertEl?.textContent?.trim() ?? null,
          bodySnippet: document.body.innerText.replace(/\s+/g, " ").trim().slice(0, 240),
          elapsedText: elapsedEl?.textContent?.trim() ?? null,
        };
      });
      const sig = `${snap.state}|${snap.statusText}|${snap.alertText}|${snap.bodySnippet}`;
      if (sig !== lastStateLog) {
        lastStateLog = sig;
        console.error(`[walkthrough-recorder] ${JSON.stringify(snap)}`);
      }
      // Advance Anvil with empty block(s) mid-capture so verifiedPostsHead
      // moves strictly to/past D1 chain_scan_state.next_block, proving
      // POST /api/media refreshes the lagging index cursor instead of 503.
      if (minedBlockNumber === null && snap.state === "capturing" && !snap.statusText) {
        const before = await community.readSqliteRow<{ next_block: string }>(
          "SELECT next_block FROM chain_scan_state WHERE chain_id=6343 LIMIT 1",
          [],
        );
        assert.ok(before, "expected persisted chain_scan_state cursor before mining");
        checkpointBeforeMine = before.next_block;
        const firstMined = await community.syncAnvilClockAheadOf(Date.now(), 0);
        const mined =
          firstMined.blockNumber - 1n >= BigInt(checkpointBeforeMine)
            ? firstMined
            : await community.syncAnvilClockAheadOf(Date.now(), 0);
        minedBlockNumber = mined.blockNumber;
        assert.ok(
          minedBlockNumber - 1n >= BigInt(checkpointBeforeMine),
          `expected verifiedPostsHead (${minedBlockNumber - 1n}) >= checkpoint next_block (${checkpointBeforeMine})`,
        );
        console.error(
          `[walkthrough-moving-head] ${JSON.stringify({
            checkpointBeforeMine,
            minedBlockNumber: minedBlockNumber.toString(),
            state: snap.state,
          })}`,
        );
      }
      if (snap.state === "review") break;
      if (snap.state === "recovery" || snap.alertText) {
        if (evidenceDir) {
          await memberPage
            .screenshot({
              path: join(evidenceDir, "debug-recorder-failure.png"),
              fullPage: true,
              timeout: 10_000,
            })
            .catch(() => {});
        }
        throw new Error(
          `Dance recorder failed before review: ${JSON.stringify(snap)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    await memberPage
      .locator('[data-dance-recorder="review"]')
      .waitFor({ state: "visible", timeout: 5_000 });
    const submitButton = memberPage.getByRole("button", {
      name: "Submit for review",
      exact: true,
    });
    await submitButton.waitFor({ state: "visible", timeout: 20_000 });
    const publicSwitch = memberPage.locator("[data-dance-video-switch]");
    await publicSwitch.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await publicSwitch.getAttribute("aria-checked"), "false");
    await publicSwitch.click();
    const switchCheckedBeforeSubmit = await publicSwitch.getAttribute("aria-checked");
    assert.equal(switchCheckedBeforeSubmit, "true");

    assert.ok(minedBlockNumber !== null, "expected empty block advance during capture");
    const memberMediaPosts = apiEvents.filter(
      (e) => e.actor === "member" && e.method === "POST" && e.path === "/api/media",
    );
    assert.equal(memberMediaPosts.length, 1);
    assert.equal(
      memberMediaPosts[0]!.status,
      201,
      `POST /api/media must return 201 after moving-head index refresh, got ${JSON.stringify(memberMediaPosts)}`,
    );
    assert.equal(
      apiEvents.some((e) => e.actor === "member" && e.status === 503),
      false,
      `unexpected 503 during moving-head capture: ${JSON.stringify(apiEvents)}`,
    );
    const checkpointAfterUpload = await community.readSqliteRow<{ next_block: string }>(
      "SELECT next_block FROM chain_scan_state WHERE chain_id=6343 LIMIT 1",
      [],
    );
    assert.ok(
      checkpointAfterUpload &&
        BigInt(checkpointAfterUpload.next_block) > minedBlockNumber - 1n,
      `expected chain_scan_state.next_block (${checkpointAfterUpload?.next_block}) > verified head (${minedBlockNumber - 1n})`,
    );

    const uploads = community.renderedUploads();
    assert.equal(uploads.length, 1, "expected packaged dance-renderer to process the browser-recorded MP4");
    const uploadReceipt: RenderedUploadReceipt = uploads[0]!;
    assert.equal(uploadReceipt.processor, "FFmpegMediaProcessor");
    assert.equal(uploadReceipt.sourceVideoCodec, "h264");
    assert.ok(
      uploadReceipt.sourceAudioCodec === "opus" || uploadReceipt.sourceAudioCodec === "aac",
      `expected opus or aac source audio, got ${uploadReceipt.sourceAudioCodec}`,
    );
    assert.equal(uploadReceipt.sourceWidth, community.fakeMediaDevice.videoWidth);
    assert.equal(uploadReceipt.sourceHeight, community.fakeMediaDevice.videoHeight);
    assert.ok(uploadReceipt.sourceHeight > uploadReceipt.sourceWidth, "source capture must be portrait");
    assert.ok(
      Math.abs(uploadReceipt.sourceDurationSec - 7.0) < 0.15,
      `expected 7.0s bounded recording, got ${uploadReceipt.sourceDurationSec}s`,
    );
    assert.ok(
      uploadReceipt.sourceAudioProvenance,
      "expected source Opus/AAC microphone audio provenance metrics",
    );
    assert.ok(
      uploadReceipt.sourceAudioProvenance.fakeMic440HzRatio >= 0.85,
      `expected captured source mic audio to carry 440 Hz fake microphone tone, got ${JSON.stringify(uploadReceipt.sourceAudioProvenance)}`,
    );
    assert.ok(
      uploadReceipt.sourceAudioProvenance.canonicalTone660HzRatio <= 0.05,
      `expected source mic audio to be distinct from 660 Hz canonical song, got ${JSON.stringify(uploadReceipt.sourceAudioProvenance)}`,
    );
    assert.equal(uploadReceipt.renderedVideoCodec, "h264");
    assert.equal(uploadReceipt.renderedAudioCodec, "aac");
    assert.equal(uploadReceipt.renderedStreamCount, 2);
    assert.equal(uploadReceipt.renderedWidth, community.fakeMediaDevice.videoWidth);
    assert.equal(uploadReceipt.renderedHeight, community.fakeMediaDevice.videoHeight);
    assert.equal(uploadReceipt.renderedDurationMs, 7000);
    assert.ok(
      Math.abs(uploadReceipt.renderedFormatDurationSec - 7.0) <= 0.1,
      `expected measured rendition duration near 7.0s, got ${uploadReceipt.renderedFormatDurationSec}s`,
    );
    assert.ok(
      uploadReceipt.renderedAudioProvenance.canonicalTone660HzRatio >= 0.9,
      `expected rendered audio to come from canonical 660 Hz song, got ${JSON.stringify(uploadReceipt.renderedAudioProvenance)}`,
    );
    assert.ok(
      uploadReceipt.renderedAudioProvenance.fakeMic440HzRatio <= 0.02,
      `expected source microphone audio omitted from rendition, got ${JSON.stringify(uploadReceipt.renderedAudioProvenance)}`,
    );
    assert.ok(
      uploadReceipt.renderedAudioProvenance.minWindowRms >= 0.05 &&
        uploadReceipt.renderedAudioProvenance.minWindowRms >=
          uploadReceipt.renderedAudioProvenance.rms * 0.9,
      `expected continuous canonical song audio across all 1s windows, got ${JSON.stringify(uploadReceipt.renderedAudioProvenance)}`,
    );
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Record 7-second take on deterministic fake device and wait for packaged FFmpegMediaProcessor render ready",
      slug: "member-recorded-ready-to-submit",
      observedDom: {
        recorderState: "review",
        showPubliclyIfPassedChecked: switchCheckedBeforeSubmit,
        submitButtonVisible: true,
      },
      verifiedFacts: {
        ...uploadReceipt,
        movingHeadRefresh: {
          checkpointBeforeMine,
          minedBlockNumber: minedBlockNumber.toString(),
          checkpointAfterUpload: checkpointAfterUpload.next_block,
          mediaPostStatus: memberMediaPosts[0]!.status,
        },
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 5: Member clicks Submit for review
    // -------------------------------------------------------------------------
    await submitButton.click();
    await memberPage
      .getByRole("heading", { name: "Submitted", exact: true })
      .waitFor({ state: "visible", timeout: 25_000 });
    const submittedMeta = memberPage.locator("[data-dance-submitted-meta]");
    await submittedMeta.waitFor({ state: "visible", timeout: 10_000 });
    const submittedTimeIso = await submittedMeta
      .locator("time")
      .first()
      .getAttribute("datetime");
    assert.ok(submittedTimeIso, "expected trusted submission <time datetime>");

    const submittedRow = await community.readSqliteRow<{
      review_id: string;
      state: string;
      receipt_json: string;
    }>(
      "SELECT review_id, state, receipt_json FROM dance_reviews WHERE community_id=? AND account_id=? ORDER BY rowid DESC LIMIT 1",
      [community.communityId, community.member.accountId],
    );
    assert.ok(submittedRow, "expected submitted dance_reviews row in packaged D1");
    const reviewId = submittedRow.review_id;
    const storedReceipt = JSON.parse(submittedRow.receipt_json) as {
      mediaId: string;
      sealedAtMs: number;
      trustedSubmittedAtMs: number;
      reviewDeadlineMs: number;
      showPubliclyIfPassed: boolean;
    };
    assert.equal(submittedRow.state, "awaiting_review");
    assert.equal(storedReceipt.mediaId, uploadReceipt.mediaId);
    assert.equal(storedReceipt.showPubliclyIfPassed, true);
    assert.equal(
      submittedTimeIso,
      new Date(storedReceipt.trustedSubmittedAtMs).toISOString(),
    );
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Submit recorded dance take for review via browser UI",
      slug: "member-submitted",
      observedDom: {
        heading: "Submitted",
        submittedMetaText: (await submittedMeta.textContent())?.trim(),
        submittedTimeIso,
      },
      verifiedFacts: {
        reviewId,
        mediaId: storedReceipt.mediaId,
        sealedAtMs: storedReceipt.sealedAtMs,
        trustedSubmittedAtMs: storedReceipt.trustedSubmittedAtMs,
        reviewDeadlineMs: storedReceipt.reviewDeadlineMs,
        showPubliclyIfPassed: storedReceipt.showPubliclyIfPassed,
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 6: Second signed-in operator opens Dance review queue UI
    // -------------------------------------------------------------------------
    await operatorPage.goto(`${community.origin}/#/`, { waitUntil: "domcontentloaded" });
    const opSongLink = operatorPage
      .locator(`a[href*="#song-${community.songPostId}"]`)
      .first();
    await opSongLink.waitFor({ state: "visible", timeout: 25_000 });
    await opSongLink.click();
    await openSongRewards(operatorPage);
    const opDanceLink = operatorPage
      .locator('nav[aria-label="Song activities"] a[href*="/dance/"]')
      .first();
    await opDanceLink.waitFor({ state: "visible", timeout: 20_000 });
    await opDanceLink.click();
    await operatorPage
      .locator('[data-dance-song="ready"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    const openQueueButton = operatorPage.locator("[data-dance-open-queue]");
    await openQueueButton.waitFor({ state: "visible", timeout: 15_000 });
    await openQueueButton.click();

    await operatorPage
      .locator('[data-dance-owner="queue"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    const reviewRecordingButton = operatorPage
      .locator('[data-dance-owner="queue"] li button')
      .first();
    await reviewRecordingButton.waitFor({ state: "visible", timeout: 15_000 });
    const queueDeadlineIso = await operatorPage
      .locator('[data-dance-owner="queue"] time')
      .first()
      .getAttribute("datetime");
    assert.equal(
      queueDeadlineIso,
      new Date(storedReceipt.reviewDeadlineMs).toISOString(),
    );
    await recordUiAction({
      page: operatorPage,
      actor: "operator",
      action: "Second signed-in operator opens Dance review queue via UI",
      slug: "operator-queue",
      observedDom: {
        ownerSurfaceState: "queue",
        queueDeadlineIso,
      },
      verifiedFacts: {
        operatorWallet: community.operator.wallet,
        reviewId,
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 7: Operator opens review detail, previews private video, and
    // commits Pass verdict in UI (verifying on-chain DanceVerdictsV2 receipt)
    // -------------------------------------------------------------------------
    await reviewRecordingButton.click();
    await operatorPage
      .locator('[data-dance-owner="detail"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    const operatorVideo = operatorPage.locator("video[data-dance-operator-video]");
    await operatorVideo.waitFor({ state: "visible", timeout: 20_000 });
    const operatorVideoSrc = await operatorVideo.getAttribute("src");
    assert.equal(
      operatorVideoSrc,
      `/api/media/${encodeURIComponent(storedReceipt.mediaId)}/playback`,
    );
    await operatorPage.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>(
        "video[data-dance-operator-video]",
      );
      return Boolean(video && video.readyState >= 1 && video.videoWidth > 0 && video.videoHeight > 0);
    }, undefined, { timeout: 20_000 });
    const operatorVideoFacts = await operatorVideo.evaluate((el) => {
      const v = el as HTMLVideoElement;
      return {
        readyState: v.readyState,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(3)) : null,
      };
    });
    assert.equal(operatorVideoFacts.videoWidth, community.fakeMediaDevice.videoWidth);
    assert.equal(operatorVideoFacts.videoHeight, community.fakeMediaDevice.videoHeight);
    assert.ok(
      operatorVideoFacts.duration !== null &&
        Math.abs(operatorVideoFacts.duration - 7.0) <= 0.1,
      `expected operator preview video duration near 7.0s, got ${operatorVideoFacts.duration}`,
    );

    // Fetch the exact playback URL rendered in the operator's <video> element
    // and verify measured codecs, video timing, SHA-256 identity with
    // FFmpegMediaProcessor output, and canonical song audio provenance
    // (confirming source microphone audio was omitted).
    const operatorPlaybackRes = await community.call(operatorVideoSrc!, {
      headers: { cookie: community.operator.cookieHeader },
    });
    assert.equal(operatorPlaybackRes.status, 200);
    const operatorPlaybackBytes = new Uint8Array(
      await operatorPlaybackRes.arrayBuffer(),
    );
    const operatorPlaybackProvenance = await verifyMediaPlaybackProvenance(
      operatorPlaybackBytes,
      7.0,
    );
    assert.equal(
      operatorPlaybackProvenance.sha256,
      uploadReceipt.renderedSha256,
      "operator playback bytes must match FFmpegMediaProcessor rendered SHA-256",
    );
    assert.equal(operatorPlaybackProvenance.videoCodec, "h264");
    assert.equal(operatorPlaybackProvenance.audioCodec, "aac");
    assert.equal(operatorPlaybackProvenance.streamCount, 2);
    assert.equal(operatorPlaybackProvenance.width, community.fakeMediaDevice.videoWidth);
    assert.equal(operatorPlaybackProvenance.height, community.fakeMediaDevice.videoHeight);
    assert.equal(operatorPlaybackProvenance.verifiedVideoDurationMs, 7000);
    assert.ok(
      operatorPlaybackProvenance.audioProvenance.canonicalTone660HzRatio >= 0.9,
      `expected operator preview audio from canonical 660 Hz song, got ${JSON.stringify(operatorPlaybackProvenance.audioProvenance)}`,
    );
    assert.ok(
      operatorPlaybackProvenance.audioProvenance.fakeMic440HzRatio <= 0.02,
      `expected operator preview audio to omit source mic audio, got ${JSON.stringify(operatorPlaybackProvenance.audioProvenance)}`,
    );
    assert.ok(
      operatorPlaybackProvenance.audioProvenance.minWindowRms >= 0.05 &&
        operatorPlaybackProvenance.audioProvenance.minWindowRms >=
          operatorPlaybackProvenance.audioProvenance.rms * 0.9,
      `expected continuous canonical song audio in operator preview, got ${JSON.stringify(operatorPlaybackProvenance.audioProvenance)}`,
    );

    await recordUiAction({
      page: operatorPage,
      actor: "operator",
      action: "Operator inspects private recording preview in browser verdict UI",
      slug: "operator-detail-preview",
      observedDom: {
        ownerSurfaceState: "detail",
        operatorVideoSrc,
        operatorVideoFacts,
      },
      verifiedFacts: {
        reviewId,
        mediaId: storedReceipt.mediaId,
        operatorPlaybackMatchesRenderedSha256:
          operatorPlaybackProvenance.sha256 === uploadReceipt.renderedSha256,
        operatorPlaybackProvenance,
      },
    });

    // Issue Pass in the browser UI. Because local Anvil starts behind wall
    // clock, the press gets the real 503 dance_chain_time_pending, which stores
    // the decision and shows it as Saved. We then advance Anvil to
    // ceil(intentAcceptedAtMs / 1000) with 5 seconds of wall-clock headroom so
    // all 4 auto-mined verdict transactions stay <= wall clock, and repeat the
    // same command in place of the maintenance pass that publishes it.
    const passButton = operatorPage.getByRole("button", {
      name: "Pass",
      exact: true,
    });
    await passButton.waitFor({ state: "visible", timeout: 10_000 });

    const emptyQueueText = operatorPage.getByText("Nothing to review", { exact: true });
    const savedRow = operatorPage
      .locator('[data-dance-owner="queue"] li [role="status"]')
      .first();
    const [verdictRequest] = await Promise.all([
      operatorPage.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname === `/api/dance/reviews/${reviewId}/verdict`,
      ),
      passButton.click(),
    ]);
    const afterPass = await Promise.race([
      emptyQueueText.waitFor({ state: "visible", timeout: 20_000 }).then(() => "published" as const),
      savedRow.waitFor({ state: "visible", timeout: 20_000 }).then(() => "saved" as const),
    ]);
    // One press either way: a stored verdict is never shown as an error.
    assert.equal(await operatorPage.getByRole("alert").count(), 0);
    assert.equal(await passButton.count(), 0);
    let publicationAttempts = 1;
    if (afterPass === "saved") {
      assert.equal(await savedRow.textContent(), "Saved");
      const headers = Object.fromEntries(
        Object.entries(await verdictRequest.allHeaders()).filter(
          ([name]) => name === "content-type" || name.startsWith("x-"),
        ),
      );
      const command = {
        path: new URL(verdictRequest.url()).pathname,
        headers,
        body: verdictRequest.postData()!,
      };
      let status = 0;
      while (status !== 200 && publicationAttempts < 4) {
        publicationAttempts += 1;
        await community.syncAnvilClockAheadOf(Date.now(), 5);
        const answer = await operatorPage.evaluate(async ({ path, headers, body }) => {
          const response = await fetch(path, { method: "POST", headers, body });
          return { status: response.status, text: await response.text() };
        }, command);
        status = answer.status;
        assert.ok(
          status === 200 || status === 503,
          `unexpected answer to the repeated verdict command: ${status} ${answer.text}`,
        );
      }
      assert.equal(status, 200, "the stored verdict was never published");
      await operatorPage.reload();
      await emptyQueueText.waitFor({ state: "visible", timeout: 20_000 });
    }

    // Verify exact on-chain DanceVerdictsV2 record on Anvil.
    const expectedSubId = danceSubmissionId(
      community.publicationSource.domain,
      community.member.wallet,
      reviewId as Hex,
    );
    const [onChainVerdict, onChainReg] = await Promise.all([
      community.anvilClient.readContract({
        address: community.danceContract,
        abi: danceVerdictsAbi,
        functionName: "verdicts",
        args: [expectedSubId],
      }),
      community.anvilClient.readContract({
        address: community.danceContract,
        abi: danceVerdictsAbi,
        functionName: "registrationOf",
        args: [expectedSubId],
      }),
    ]);
    assert.equal(onChainVerdict[5], 1, "on-chain DanceVerdictsV2 category must be PASS (1)");
    assert.equal(
      onChainVerdict[3].toLowerCase(),
      community.operator.wallet,
      "on-chain reviewer wallet must match second operator",
    );
    const decodedReg = decodeDanceRegistration(
      community.publicationSource.domain,
      onChainReg[0],
      onChainReg[1],
      onChainReg[2],
    );
    assert.equal(
      decodedReg.submission.reviewDeadlineMs,
      BigInt(storedReceipt.reviewDeadlineMs),
    );

    const reviewAfterVerdictRes = await community.call(
      `/api/dance/reviews/${reviewId}`,
      {
        headers: {
          cookie: community.member.cookieHeader,
          "x-dance-account": community.member.accountId,
        },
      },
    );
    assert.equal(reviewAfterVerdictRes.status, 200);
    const reviewAfterVerdict = (await reviewAfterVerdictRes.json()) as DanceReview;
    assert.equal(reviewAfterVerdict.canonical?.canonical, true);
    assert.equal(reviewAfterVerdict.canonical?.verdict, "pass");
    assert.equal(reviewAfterVerdict.canonical?.finality, "safe");
    assert.ok(reviewAfterVerdict.canonical?.transactionHash);
    // The member's switch defaults to public, and every song is available for
    // member videos, so opt-in plus the owner's Pass releases the take.
    assert.equal(reviewAfterVerdict.publicationChoice?.releaseState, "released");
    const releasedMediaId = reviewAfterVerdict.publicationChoice?.releasedMediaId;
    assert.ok(
      typeof releasedMediaId === "string" && /^[a-f0-9-]{36}$/.test(releasedMediaId),
    );
    assert.notEqual(releasedMediaId, storedReceipt.mediaId);

    await recordUiAction({
      page: operatorPage,
      actor: "operator",
      action: "Second signed-in operator issues Pass verdict in browser UI",
      slug: "operator-verdict-committed",
      observedDom: {
        ownerSurfaceState: "queue",
        queueEmptyMessage: "Nothing to review",
        afterPass,
        publicationAttempts,
      },
      verifiedFacts: {
        reviewId,
        commandId: reviewAfterVerdict.decision?.commandId,
        transactionHash: reviewAfterVerdict.canonical?.transactionHash,
        onChainCategory: onChainVerdict[5],
        onChainReviewerWallet: onChainVerdict[3].toLowerCase(),
        publicationReleaseState: reviewAfterVerdict.publicationChoice?.releaseState,
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 8: Member verifies concrete Passed verdict in browser UI
    // (both via normal Dance selection pill -> review screen and result route)
    // -------------------------------------------------------------------------
    await memberPage.goto(`${community.origin}/#/`, { waitUntil: "domcontentloaded" });
    await memberPage
      .locator(`a[href*="#song-${community.songPostId}"]`)
      .first()
      .click();
    await openSongRewards(memberPage);
    await memberPage
      .locator('nav[aria-label="Song activities"] a[href*="/dance/"]')
      .first()
      .click();
    await memberPage
      .locator('[data-dance-song="ready"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    await memberPage
      .locator('button[aria-label^="Open Dance 1"]')
      .first()
      .click();
    const verdictPill = memberPage.locator("[data-dance-verdict-pill]");
    await verdictPill.waitFor({ state: "visible", timeout: 20_000 });
    const verdictPillText = (await verdictPill.textContent())?.replace(/\s+/g, " ").trim();
    assert.ok(
      verdictPillText?.includes("Your video") && verdictPillText?.includes("Passed"),
      `unexpected verdict pill text: ${verdictPillText}`,
    );
    await verdictPill.click();
    await memberPage
      .locator('[data-dance-review="ready"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    const reviewHeading = (
      await memberPage.locator('[data-dance-review="ready"] h2').first().textContent()
    )?.trim();
    const reviewMeta = (
      await memberPage.locator("[data-dance-submitted-meta]").textContent()
    )?.trim();
    const reviewTimeIso = await memberPage
      .locator("[data-dance-submitted-meta] time")
      .first()
      .getAttribute("datetime");
    const expectedReleasedDetail =
      "Your dance passed review. Your video was posted to the community feed.";
    await memberPage
      .getByText(expectedReleasedDetail, { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(reviewHeading, "Passed");
    assert.equal(
      reviewTimeIso,
      new Date(storedReceipt.trustedSubmittedAtMs).toISOString(),
    );
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Member opens Dance verdict pill and verifies Passed review state",
      slug: "member-verdict-review",
      observedDom: {
        verdictPillText,
        reviewHeading,
        reviewMeta,
        reviewTimeIso,
        releaseExplanation: expectedReleasedDetail,
      },
      verifiedFacts: {
        reviewId,
        verdict: "pass",
        finality: "safe",
        transactionHash: reviewAfterVerdict.canonical?.transactionHash,
      },
    });

    // Also open the canonical member DanceResultPage route directly.
    await memberPage.goto(
      `${community.origin}/dance/${encodeURIComponent(community.communityId)}/reviews/${encodeURIComponent(reviewId)}`,
      { waitUntil: "domcontentloaded" },
    );
    await memberPage
      .locator('[data-dance-result="ready"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    const resultTitle = (
      await memberPage.locator('[data-dance-result="ready"] h1').first().textContent()
    )?.trim();
    const resultVerdictHeading = (
      await memberPage.locator('[data-dance-result="ready"] h2').first().textContent()
    )?.trim();
    const resultSubmittedTimeIso = await memberPage
      .locator('[data-dance-result="ready"] time')
      .first()
      .getAttribute("datetime");
    assert.equal(resultTitle, "Your dance result");
    assert.equal(resultVerdictHeading, "Passed");
    assert.equal(
      resultSubmittedTimeIso,
      new Date(storedReceipt.trustedSubmittedAtMs).toISOString(),
    );
    await memberPage
      .getByText(expectedReleasedDetail, { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });

    // Confirm signed-out public verdict API returns the exact committed verdict.
    const publicVerdictsRes = await community.call(
      `/api/public/dance/verdicts?wallet=${encodeURIComponent(community.member.wallet)}`,
    );
    assert.equal(publicVerdictsRes.status, 200);
    const publicVerdicts = (await publicVerdictsRes.json()) as DancePublicVerdictsPage;
    assert.ok(
      publicVerdicts.items.some(
        (item) =>
          item.reviewId === reviewId &&
          item.verdict === "pass" &&
          item.transactionHash === reviewAfterVerdict.canonical?.transactionHash,
      ),
    );
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Member opens DanceResultPage and verifies concrete Passed verdict and timestamp",
      slug: "member-result-page",
      observedDom: {
        resultTitle,
        resultVerdictHeading,
        resultSubmittedTimeIso,
        releaseExplanation: expectedReleasedDetail,
      },
      verifiedFacts: {
        reviewId,
        publicVerdictsMatchedCount: publicVerdicts.items.filter(
          (item) => item.reviewId === reviewId,
        ).length,
        transactionHash: reviewAfterVerdict.canonical?.transactionHash,
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 9: Verify Community Feed visibility in browser
    // -------------------------------------------------------------------------
    await memberPage.goto(`${community.origin}/#/`, { waitUntil: "domcontentloaded" });
    const feedSongLinkAfter = memberPage
      .locator(`a[href*="#song-${community.songPostId}"]`)
      .first();
    await feedSongLinkAfter.waitFor({ state: "visible", timeout: 20_000 });
    // The public video section mounts after the capability and feed reads settle.
    await memberPage
      .locator('[data-public-video-feed="ready"]')
      .waitFor({ state: "visible", timeout: 25_000 });
    await memberPage
      .locator(`[data-media-post="${releasedMediaId}"]`)
      .waitFor({ state: "visible", timeout: 15_000 });
    const feedState = await memberPage.evaluate(
      (args: { mediaId: string; releasedId: string; songPostId: string }) => {
        const publicVideoSection = document.querySelector("[data-public-video-feed]");
        const releasedCard = document.querySelector(
          `[data-media-post="${args.releasedId}"]`,
        );
        const mediaCard = document.querySelector(`[data-media-post="${args.mediaId}"]`);
        const bodyHtml = document.body.innerHTML;
        return {
          hasSongLink: Boolean(
            document.querySelector(`a[href*="#song-${args.songPostId}"]`),
          ),
          publicVideoSectionPresent: Boolean(publicVideoSection),
          releasedMediaCardPresent: Boolean(releasedCard),
          privateMediaCardPresent: Boolean(mediaCard),
          privateMediaIdLeakedInDom: bodyHtml.includes(args.mediaId),
        };
      },
      {
        mediaId: storedReceipt.mediaId,
        releasedId: releasedMediaId,
        songPostId: community.songPostId,
      },
    );
    assert.equal(feedState.hasSongLink, true);
    assert.equal(feedState.publicVideoSectionPresent, true);
    assert.equal(feedState.releasedMediaCardPresent, true);
    assert.equal(feedState.privateMediaCardPresent, false);
    assert.equal(feedState.privateMediaIdLeakedInDom, false);

    const mediaFeedRes = await community.call("/api/media/feed");
    assert.equal(mediaFeedRes.status, 200);
    const mediaFeed = (await mediaFeedRes.json()) as {
      items: Array<{ id: string }>;
    };
    assert.deepEqual(
      mediaFeed.items.map((item) => item.id),
      [releasedMediaId],
    );
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Member verifies community home feed released-video identity and private-original non-leakage",
      slug: "member-feed-visibility",
      observedDom: {
        songTitle: community.songTitle,
        ...feedState,
      },
      verifiedFacts: {
        songPostId: community.songPostId,
        mediaFeedItemCount: mediaFeed.items.length,
        releaseState: reviewAfterVerdict.publicationChoice?.releaseState,
      },
    });

    // -------------------------------------------------------------------------
    // UI Action 10: Verify Member Wallet state in browser (/wallet)
    // -------------------------------------------------------------------------
    await memberPage.goto(`${community.origin}/wallet`, {
      waitUntil: "domcontentloaded",
    });
    const walletHub = memberPage.locator("[data-wallet-hub]");
    await walletHub.waitFor({ state: "visible", timeout: 25_000 });
    await memberPage
      .getByText("$2.50", { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
    const [walletApiRes, creditsApiRes] = await Promise.all([
      community.call("/api/rewards/wallet", {
        headers: { cookie: community.member.cookieHeader },
      }),
      community.call("/api/rewards/credits", {
        headers: { cookie: community.member.cookieHeader },
      }),
    ]);
    assert.equal(walletApiRes.status, 200);
    assert.equal(creditsApiRes.status, 200);
    const walletApi = (await walletApiRes.json()) as RewardWalletView;
    const creditsApi = (await creditsApiRes.json()) as { items: RewardCredit[] };
    assert.equal(walletApi.schema, "pirate.learner-wallet/1");
    assert.equal(walletApi.address.toLowerCase(), community.member.wallet);
    assert.equal(walletApi.balanceAtomic, community.memberSeededBalanceAtomic);
    assert.equal(walletApi.drawings.length, 1, "expected exactly one attached drawing in member wallet response");
    const expectedDrawing = walletApi.drawings[0]!;
    assert.equal(expectedDrawing.offerId, community.rewardOfferId);
    assert.equal(expectedDrawing.drawingId, "1");
    assert.equal(expectedDrawing.cutoffAt, community.rewardCutoffAt);
    assert.equal(expectedDrawing.state, "open");
    assert.equal(expectedDrawing.qualified, null);
    assert.equal(creditsApi.items.length, 0, "expected zero pre-settlement credits");

    const winningsGroup = memberPage.locator('div[role="group"][aria-label="Pool winnings"]');
    await winningsGroup.waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(
      await winningsGroup.locator('[role="alert"]').count(),
      0,
      "Pool winnings must not render a load-error alert",
    );
    assert.equal(
      await winningsGroup.locator("button").count(),
      0,
      "Pre-settlement Pool winnings must not render a Try again or Claim button",
    );
    const expectedDrawingDate = await memberPage.evaluate(
      (cutoffMs: number) => new Date(cutoffMs).toLocaleDateString(),
      expectedDrawing.cutoffAt,
    );
    const expectedWinningsLine = `${expectedDrawingDate}: Still checking if you qualify.`;
    const walletSummaryText = (await walletHub.textContent())?.replace(/\s+/g, " ").trim() ?? "";
    const winningsText = (await winningsGroup.textContent())?.replace(/\s+/g, " ").trim() ?? "";
    assert.ok(walletSummaryText.includes("Balance"), walletSummaryText);
    assert.ok(walletSummaryText.includes("$2.50"), walletSummaryText);
    assert.ok(walletSummaryText.includes("test USDm"), walletSummaryText);
    assert.ok(walletSummaryText.includes("Pending rewards: $0.00"), walletSummaryText);
    assert.equal(
      winningsText,
      expectedWinningsLine,
      `expected exact open drawing row "${expectedWinningsLine}", got "${winningsText}"`,
    );
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Member opens Wallet UI and verifies concrete balance, rewards summary, and open Pool winnings drawing",
      slug: "member-wallet-state",
      observedDom: {
        walletSummaryText,
        winningsText,
        expectedWinningsLine,
        winningsAlertCount: 0,
      },
      verifiedFacts: {
        memberWallet: community.member.wallet,
        seededBalanceAtomic: community.memberSeededBalanceAtomic,
        rewardOfferId: community.rewardOfferId,
        drawing: expectedDrawing,
        preSettlementCreditCount: creditsApi.items.length,
      },
    });

    // Open Receive sheet in Wallet UI to verify exact full member wallet address.
    const receiveButton = memberPage.getByRole("button", { name: "Receive", exact: true });
    await receiveButton.waitFor({ state: "visible", timeout: 10_000 });
    await receiveButton.click();
    await memberPage
      .getByText(community.member.wallet, { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    await recordUiAction({
      page: memberPage,
      actor: "member",
      action: "Member opens Wallet Receive sheet and verifies exact full wallet address",
      slug: "member-wallet-receive",
      observedDom: {
        fullAddressRenderedInReceiveSheet: community.member.wallet,
      },
      verifiedFacts: {
        memberWallet: community.member.wallet,
      },
    });

    assert.deepEqual(
      pageErrors,
      [],
      `unexpected uncaught page errors: ${JSON.stringify(pageErrors)}`,
    );

    const receiptPayload = {
      schema: "pirate.dance-browser-packaged-walkthrough-receipt/1",
      recordedAtIso: new Date().toISOString(),
      origin: community.origin,
      communityId: community.communityId,
      songPostId: community.songPostId,
      songKey: community.songKey,
      songTitle: community.songTitle,
      roles: {
        member: {
          wallet: community.member.wallet,
          accountId: community.member.accountId,
          authorId: community.member.authorId,
          consentPurpose: "dance-verdict",
        },
        ownerController: {
          wallet: community.operator.wallet,
          accountId: community.operator.accountId,
          authorId: community.operator.authorId,
          consentPurpose: "dance-review-attribution",
          authorityNote:
            "Spec 021 section 15.5 reserves private Dance review queue, detail, and media access for the current community owner/controller.",
        },
        publisher: {
          wallet: community.publisherWallet,
          authorityNote:
            "Signs the canonical on-chain DanceVerdictsV2 transaction via COMMUNITY_PUBLISHER_PRIVATE_KEY.",
        },
      },
      fakeMediaDevice: {
        videoWidth: community.fakeMediaDevice.videoWidth,
        videoHeight: community.fakeMediaDevice.videoHeight,
        micToneHz: community.fakeMediaDevice.micToneHz,
        canonicalSongToneHz: community.fakeMediaDevice.canonicalSongToneHz,
      },
      walletVerificationScope: {
        verifiedSlice: "pre_settlement_wallet_balance_open_drawing_and_receive_address",
        seededBalanceAtomic: community.memberSeededBalanceAtomic,
        attachedOfferId: community.rewardOfferId,
        settledCreditDependency:
          "The offer-bound Dance -> close/settle -> settled $10.00 Wallet credit step depends on the separate unmerged Dance offerId + services/web2-song-rewards.ts Dance CategoricalRewardReader landing on origin/main (independently proven at the API layer in DANCE-WALLET-27860cf7.md).",
      },
      reviewId,
      mediaId: storedReceipt.mediaId,
      onChainTransactionHash: reviewAfterVerdict.canonical?.transactionHash ?? null,
      httpSetup,
      browserUiActions,
      apiEventCount: apiEvents.length,
      consoleErrors,
      pageErrors,
    };
    if (evidenceDir) {
      await writeFile(
        join(evidenceDir, "walkthrough-receipt.json"),
        JSON.stringify(receiptPayload, null, 2) + "\n",
      );
      const summaryLines = [
        "# Offline Dance Browser Packaged Walkthrough Receipt",
        "",
        `Origin: ${community.origin}`,
        `Community ID: ${community.communityId}`,
        `Song Post ID: ${community.songPostId} (${community.songTitle})`,
        `Member Role: ${community.member.wallet} (account ${community.member.accountId}, consent: dance-verdict)`,
        `Owner/Controller Reviewer Role: ${community.operator.wallet} (account ${community.operator.accountId}, consent: dance-review-attribution; Spec 021 section 15.5 owner/controller authority)`,
        `Publisher Signer Role: ${community.publisherWallet} (signs canonical DanceVerdictsV2 transaction)`,
        `Review ID: ${reviewId}`,
        `Media ID: ${storedReceipt.mediaId}`,
        `On-chain Verdict Tx: ${reviewAfterVerdict.canonical?.transactionHash ?? "none"}`,
        `Wallet Verification Scope: Pre-settlement Wallet ($2.50 test USDm balance, Pending rewards: $0.00, open Pool winnings drawing for ${community.rewardOfferId}, and full Receive wallet address) verified on this disjoint 30a7ea2d branch; the offer-bound Dance -> settled $10.00 Wallet credit step depends on the separate services/web2-song-rewards.ts Dance reader landing on origin/main (independently proven at the API layer in DANCE-WALLET-27860cf7.md).`,
        "",
        "## HTTP Setup Steps (Non-UI)",
        ...httpSetup.map(
          (step, idx) => `${idx + 1}. ${step.step}: ${step.detail}`,
        ),
        "",
        "## Browser UI Actions",
        ...browserUiActions.map(
          (step) =>
            `${step.index}. [${step.actor}] ${step.action} (${step.url})${step.screenshot ? ` -> ${step.screenshot}` : ""}`,
        ),
        "",
      ];
      await writeFile(
        join(evidenceDir, "walkthrough-summary.md"),
        summaryLines.join("\n"),
      );
    }
    } finally {
      // Always close browser contexts and Chromium BEFORE tearing down the
      // CONNECT proxy and packaged community runtime so active tunnels cannot
      // stall cleanup on either success or failure paths.
      await operatorContext?.close().catch(() => {});
      await memberContext?.close().catch(() => {});
      await browser?.close().catch(() => {});
      await community.close();
    }
  },
);
