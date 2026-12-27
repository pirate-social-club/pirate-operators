import { expect, test, type Browser, type Page, type PlaywrightWorkerArgs } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { latch } from "../test/media-community-shell-fixture.ts";

const physicalDevices = process.env.PIRATE_LIVE_TEST_DEVICES === "physical";
const realSwarm = !!process.env.PIRATE_LIVE_REAL_SWARM;
// PIRATE_LIVE_REAL_SWARM=1 with PIRATE_LIVE_SWARM_FIXTURE=1 rehearses the public run's wall-clock
// path against the local Swarm fixture. Such a receipt is fixture evidence, never network evidence.
const fixtureSwarm = process.env.PIRATE_LIVE_SWARM_FIXTURE === "1" || !realSwarm;
const fixtureUploadDelayMs = Number(process.env.PIRATE_LIVE_SWARM_FIXTURE_DELAY_MS ?? 0);
const replayVerificationWindowMs = Number(process.env.PIRATE_LIVE_REPLAY_VERIFICATION_WINDOW_MS ?? 60_000);
const endResponseTimeoutMs = Number(process.env.PIRATE_LIVE_END_RESPONSE_TIMEOUT_MS ?? replayVerificationWindowMs);
// Launch pass bar, 2026-12-03: the viewer stays no more than 60 s behind the host, including at End,
// and the delay is not growing over the last minutes. "Not growing" is read here as a least-squares
// slope of at most 1 s per minute over the final 180 s; the threshold is the Live pair's reading.
const passBar = { maxDelayMs: 60_000, trendWindowMs: 180_000, maxTrendMsPerMinute: 1_000 };
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const gitText = (args: string[]) => {
  try { return execFileSync("git", args, { cwd: repositoryRoot, encoding: "utf8" }).trim(); } catch (error) { return `unavailable: ${error instanceof Error ? error.message : String(error)}`; }
};
const sourceIdentity = () => {
  const approvedBase = process.env.PIRATE_LIVE_APPROVED_BASE;
  const productChanges = approvedBase
    ? gitText(["diff", "--name-only", approvedBase, "--", ".", ":(exclude)apps/web/live-e2e"]).split("\n").filter(Boolean)
    : undefined;
  return {
    productCommit: gitText(["rev-parse", "HEAD"]),
    uncommittedPaths: gitText(["status", "--porcelain"]).split("\n").filter(Boolean),
    ...(approvedBase ? { approvedBase, productChangesSinceApprovedBase: productChanges, productDiffEmpty: productChanges!.length === 0 } : {}),
  };
};
type ViewerSample = { label?: string; atMs: number; playheadSeconds: number; displayedFrameAgeMs?: number };
const summarizeDelay = (samples: ViewerSample[], endAtMs?: number) => {
  const aged = samples.filter((sample): sample is ViewerSample & { displayedFrameAgeMs: number } => typeof sample.displayedFrameAgeMs === "number");
  if (!aged.length) return { agedSamples: 0, passBar, passes: null };
  const ages = aged.map(sample => sample.displayedFrameAgeMs).sort((a, b) => a - b);
  const percentile = (portion: number) => ages[Math.min(ages.length - 1, Math.ceil(ages.length * portion) - 1)];
  const endSample = [...aged].reverse().find(sample => sample.label === "end-click") ?? aged.at(-1)!;
  const windowEnd = endAtMs ?? endSample.atMs;
  const trendSamples = aged.filter(sample => sample.atMs >= windowEnd - passBar.trendWindowMs && sample.atMs <= windowEnd);
  let trendMsPerMinute: number | null = null;
  if (trendSamples.length >= 10) {
    const meanX = trendSamples.reduce((sum, s) => sum + s.atMs, 0) / trendSamples.length;
    const meanY = trendSamples.reduce((sum, s) => sum + s.displayedFrameAgeMs, 0) / trendSamples.length;
    const covariance = trendSamples.reduce((sum, s) => sum + (s.atMs - meanX) * (s.displayedFrameAgeMs - meanY), 0);
    const variance = trendSamples.reduce((sum, s) => sum + (s.atMs - meanX) ** 2, 0);
    trendMsPerMinute = variance ? Math.round(covariance / variance * 60_000) : null;
  }
  const mean = (rows: typeof aged) => rows.length ? Math.round(rows.reduce((sum, s) => sum + s.displayedFrameAgeMs, 0) / rows.length) : null;
  const maxDelayMs = ages.at(-1)!;
  const delayAtEndMs = endSample.displayedFrameAgeMs;
  const trendCovered = trendSamples.length ? trendSamples.at(-1)!.atMs - trendSamples[0]!.atMs : 0;
  return {
    agedSamples: aged.length,
    medianDelayMs: percentile(0.5), observedP95DelayMs: percentile(0.95), maxDelayMs,
    delayAtEndMs, delayAtEndSampleLabel: endSample.label ?? "interval", delayAtEndSampleAtMs: endSample.atMs,
    trendWindowSamples: trendSamples.length, trendWindowCoveredMs: trendCovered, trendMsPerMinute,
    meanDelayLast60sMs: mean(aged.filter(s => s.atMs > windowEnd - 60_000 && s.atMs <= windowEnd)),
    meanDelay120to180sBeforeEndMs: mean(aged.filter(s => s.atMs > windowEnd - 180_000 && s.atMs <= windowEnd - 120_000)),
    passBar,
    passes: maxDelayMs <= passBar.maxDelayMs && delayAtEndMs <= passBar.maxDelayMs
      && trendMsPerMinute !== null && trendCovered >= passBar.trendWindowMs * 0.9 && trendMsPerMinute <= passBar.maxTrendMsPerMinute,
  };
};
/** End live asks first, except to try again an end that was chosen before. */
const endLive = async (page: Page) => {
  const end = page.getByRole("button", { name: "End live", exact: true });
  // While an end is under way there is none, and then the heading says how it went.
  await expect(end).toBeVisible();
  const again = await page.getByRole("heading", { name: /^Couldn’t (end live|confirm the end)$/ }).count();
  await end.click();
  if (!again) await page.getByRole("dialog", { name: "End live?" }).getByRole("button", { name: "End live", exact: true }).click();
};
const writeReceipt = async (path: string, receipt: Record<string, unknown>) => {
  try {
    await writeFile(path, JSON.stringify(receipt, null, 2));
  } catch (error) {
    // A receipt too large to serialize must still leave the measurements behind.
    const { finalJournal: _journal, journalSamples: _samples, viewerRequests: _requests, ...rest } = receipt;
    await writeFile(path, JSON.stringify({ ...rest, receiptTrimmed: true, receiptWriteError: error instanceof Error ? error.message : String(error) }));
  }
};
test("owner broadcasts through the local community service and the public feed link becomes a seekable replay", async ({ playwright }) => {
  test.setTimeout(Number(process.env.PIRATE_LIVE_TEST_TIMEOUT_MS ?? 90_000));
  const publisher = privateKeyToAccount(generatePrivateKey());
  const server = spawn(process.execPath, ["harness/live-demo.ts"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: { ...process.env, PIRATE_LIVE_OWNER_ADDRESS: publisher.address, PIRATE_LIVE_DEMO_PORT: "0", ...(process.env.PIRATE_LIVE_REAL_SWARM ? {} : { PIRATE_LIVE_SWARM_FIXTURE: "1" }) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser: Browser | undefined;
  let journalTimer: ReturnType<typeof setInterval> | undefined, probeTimer: ReturnType<typeof setInterval> | undefined, viewerTimer: ReturnType<typeof setInterval> | undefined;
  const serverErrors: string[] = [], artifact: Record<string, unknown> = {};
  server.stderr?.on("data", chunk => {
    serverErrors.push(String(chunk));
    if (serverErrors.length > 80) serverErrors.splice(0, serverErrors.length - 80);
  });
  let artifactWritten = false;
  try {
    let origin = "", pin = "";
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith("local TLS public key pin: ")) pin = line.slice("local TLS public key pin: ".length);
      if (line.startsWith("local live demo ready: ")) {
        origin = new URL(line.slice("local live demo ready: ".length)).origin;
        break;
      }
    }
    expect(origin).toBeTruthy();
    expect(pin).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    browser = await playwright.chromium.launch({ executablePath: process.env.PIRATE_LIVE_TEST_CHROME, args: [
      "--use-fake-ui-for-media-stream", `--ignore-certificate-errors-spki-list=${pin}`, ...(physicalDevices ? [] : ["--use-fake-device-for-media-stream"]),
    ] });
    const host = await browser.newContext({ ignoreHTTPSErrors: true });
    await host.grantPermissions(["camera", "microphone", "clipboard-read", "clipboard-write"], { origin });
    const guest = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await host.newPage();
    const viewer = await guest.newPage();
    let broadcastId = "", endPublication: unknown;
    const publicationSamples: Array<Record<string, unknown>> = [];
    const samplePublication = async (label: string) => {
      if (!broadcastId) return;
      const response = await host.request.get(origin + `/api/live/broadcast/${broadcastId}`).catch(() => null);
      if (!response?.ok()) return;
      const body = await response.json() as { broadcast: { publication?: Record<string, unknown> } };
      publicationSamples.push({ label, atMs: Date.now(), publication: body.broadcast.publication });
    };
    type JournalEvent = {
      sequence: number; path: string; kind: string; status: string; byteLength: number;
      captureCompletedAtMs?: number; receivedAtMs: number; serviceReceivedAtMs?: number; confirmedAtMs?: number; nodeAcknowledgedAtMs?: number;
      reference?: string; feedIndex?: string; payloadSha256?: string; ingestSha256?: string; playlist?: { highestContiguousMediaSegment: number; closing: boolean; segmentDurations?: Array<{ segment: number; durationSeconds: number }> };
    };
    type Journal = { gatewayUrl: string; feedOwner: string; feedTopic: string; events: JournalEvent[] };
    const journalSamples: Array<Record<string, unknown>> = [];
    const gatewayObservations: Array<Record<string, unknown>> = [];
    const gatewayProbeAttempts: Array<Record<string, unknown>> = [];
    const viewerSamples: Array<Record<string, unknown>> = [], stallIntervals: Array<Record<string, number>> = [];
    Object.assign(artifact, { journalSamples, gatewayObservations, gatewayProbeAttempts, viewerSamples, stallIntervals });
    const observedGatewayReferences = new Set<string>(), gatewayInFlight = new Set<string>();
    const gatewayProbePromises: Promise<void>[] = [];
    // The whole journal grows with the broadcast, so the sampler and the gateway probe share one
    // request per second, and only a compact summary of each sample is kept in the receipt.
    let journalFetch: { startedAtMs: number; settled: boolean; promise: Promise<Journal | null> } | null = null;
    const journalFetchStats = { requests: 0, totalMs: 0, maxMs: 0, maxBytes: 0 };
    Object.assign(artifact, { journalFetchStats });
    const fetchJournal = async (maxAgeMs = 0): Promise<Journal | null> => {
      if (!broadcastId) return null;
      if (maxAgeMs > 0 && journalFetch && (!journalFetch.settled || Date.now() - journalFetch.startedAtMs <= maxAgeMs)) return journalFetch.promise;
      const startedAtMs = Date.now();
      const current = { startedAtMs, settled: false, promise: Promise.resolve<Journal | null>(null) };
      current.promise = (async () => {
        try {
          const response = await host.request.get(origin + `/api/live/broadcast/${broadcastId}/journal`).catch(() => null);
          const body = response?.ok() ? await response.body() : null;
          const elapsedMs = Date.now() - startedAtMs;
          journalFetchStats.requests++;
          journalFetchStats.totalMs += elapsedMs;
          journalFetchStats.maxMs = Math.max(journalFetchStats.maxMs, elapsedMs);
          journalFetchStats.maxBytes = Math.max(journalFetchStats.maxBytes, body?.byteLength ?? 0);
          latestJournal = body ? JSON.parse(body.toString("utf8")) as Journal : null;
          return latestJournal;
        } finally {
          current.settled = true;
        }
      })();
      journalFetch = current;
      return current.promise;
    };
    const sampleJournal = async (label: string, maxAgeMs = 0) => {
      const journal = await fetchJournal(maxAgeMs);
      if (!journal) return;
      const inventory = new Set(journal.events.filter(row => row.kind === "media" && row.path.startsWith("segment-") && ["pending", "uploading"].includes(row.status)).map(row => row.path)).size;
      const statusCounts: Record<string, number> = {};
      let confirmedMediaBytes = 0, highestConfirmedPlayableSegment = 0, lastNodeAcknowledgedAtMs = 0;
      for (const row of journal.events) {
        statusCounts[`${row.kind}:${row.status}`] = (statusCounts[`${row.kind}:${row.status}`] ?? 0) + 1;
        if (row.kind === "media" && row.status === "confirmed") confirmedMediaBytes += row.byteLength;
        if (row.kind === "playlist" && row.status === "confirmed")
          highestConfirmedPlayableSegment = Math.max(highestConfirmedPlayableSegment, row.playlist?.highestContiguousMediaSegment ?? 0);
        lastNodeAcknowledgedAtMs = Math.max(lastNodeAcknowledgedAtMs, row.nodeAcknowledgedAtMs ?? 0);
      }
      journalSamples.push({
        label, atMs: Date.now(), pendingOrUploadingMediaSegments: inventory, events: journal.events.length,
        statusCounts, confirmedMediaBytes, highestConfirmedPlayableSegment, lastNodeAcknowledgedAtMs: lastNodeAcknowledgedAtMs || null,
      });
    };
    const probeGatewayReferences = async () => {
      const journal = await fetchJournal(1_000);
      if (!journal) return;
      for (const row of journal.events) {
        if (row.kind !== "media" || row.status !== "confirmed" || !row.reference) continue;
        if (observedGatewayReferences.has(row.reference) || gatewayInFlight.has(row.reference)) continue;
        gatewayInFlight.add(row.reference);
        const reference = row.reference, path = row.path, firstProbeAtMs = Date.now();
        gatewayProbePromises.push((async () => {
          const attemptAtMs = Date.now();
          try {
            const response = await guest.request.get(`${journal.gatewayUrl.replace(/\/+$/, "")}/bzz/${reference}/`, { timeout: 5_000 });
            gatewayProbeAttempts.push({ path, reference, attemptAtMs, completedAtMs: Date.now(), status: response.status(), ok: response.ok() });
            if (!response.ok()) return;
            const body = await response.body();
            if (!observedGatewayReferences.has(reference)) {
              observedGatewayReferences.add(reference);
              gatewayObservations.push({
                path, reference, firstProbeAtMs, firstSuccessfulAtMs: Date.now(), byteLength: body.byteLength,
                sha256: createHash("sha256").update(body).digest("hex"),
              });
            }
          } catch (error) {
            gatewayProbeAttempts.push({
              path, reference, attemptAtMs, completedAtMs: Date.now(),
              error: error instanceof Error ? error.message : String(error),
            });
          } finally {
            gatewayInFlight.delete(reference);
          }
        })());
      }
    };
    let latestJournal: Journal | null = null;
    let playbackStarted = false, lastViewerTime = 0, openStallStart = 0;
    const sampleViewer = async (label = "interval") => {
      const state = await video.evaluate((node: HTMLVideoElement) => ({
        currentTime: node.currentTime, paused: node.paused, readyState: node.readyState,
        frames: node.getVideoPlaybackQuality().totalVideoFrames,
      })).catch(() => null);
      if (!state) return;
      const atMs = Date.now();
      const estimateDisplayedCaptureAtMs = () => {
        if (!state.frames || !latestJournal) return undefined;
        const mediaRow = (segment: number) => latestJournal!.events.find(row => row.path === `segment-${segment}.m4s` && row.captureCompletedAtMs);
        const playlists = latestJournal.events.filter(row => row.kind === "playlist" && row.playlist?.segmentDurations?.length);
        for (const playlist of [...playlists].reverse()) {
          const durations = [...playlist.playlist!.segmentDurations!].sort((a, b) => a.segment - b.segment);
          let mediaTime = 0;
          for (const row of durations) {
            const end = mediaTime + row.durationSeconds;
            if (state.currentTime <= end || row === durations.at(-1)) {
              const media = mediaRow(row.segment);
              if (!media?.captureCompletedAtMs) break;
              const offset = Math.max(0, Math.min(row.durationSeconds, state.currentTime - mediaTime));
              return {
                value: media.captureCompletedAtMs - row.durationSeconds * 1_000 + offset * 1_000,
                method: "segment-completion-minus-playlist-extinf",
              };
            }
            mediaTime = end;
          }
        }
        const firstSegment = mediaRow(1);
        return firstSegment?.captureCompletedAtMs === undefined ? undefined : {
          value: firstSegment.captureCompletedAtMs - 2_000 + state.currentTime * 1_000,
          method: "single-segment-target-duration-fallback",
        };
      };
      const displayedCapture = estimateDisplayedCaptureAtMs();
      const displayedCaptureAtMs = displayedCapture?.value;
      if (state.currentTime > 0) playbackStarted = true;
      if (playbackStarted) {
        const advancing = state.currentTime > lastViewerTime + 0.02;
        if (!advancing && !openStallStart) openStallStart = atMs;
        if (advancing && openStallStart) {
          stallIntervals.push({ startedAtMs: openStallStart, endedAtMs: atMs, durationMs: atMs - openStallStart });
          openStallStart = 0;
        }
      }
      lastViewerTime = state.currentTime;
      viewerSamples.push({
        label, atMs, playheadSeconds: state.currentTime, paused: state.paused, readyState: state.readyState, decodedFrames: state.frames,
        ...(displayedCaptureAtMs === undefined ? {} : {
          estimatedDisplayedFrameCaptureAtMs: Math.round(displayedCaptureAtMs),
          displayedFrameAgeMs: Math.round(atMs - displayedCaptureAtMs),
          displayedFrameCaptureTimeEstimation: displayedCapture!.method,
        }),
      });
    };
    page.setDefaultTimeout(12_000);
    viewer.setDefaultTimeout(12_000);
    const title = "Local community broadcast";
    const challenge = await host.request.post(origin + "/api/auth/challenge", {
      headers: { origin }, data: { address: publisher.address },
    });
    Object.assign(artifact, { challengeStatus: challenge.status(), ...sourceIdentity(), evidenceKind: realSwarm && !fixtureSwarm ? "public Swarm network" : "local Swarm API fixture", runConfiguration: { realSwarm, fixtureSwarm, wallClockLoop: realSwarm, endResponseTimeoutMs, passBar, fixtureUploadDelayMs, physicalDevices, requestedLiveSeconds: Number(process.env.PIRATE_LIVE_MIN_LIVE_SECONDS ?? 3), replayVerificationWindowMs, captureSource: physicalDevices ? "physical camera and microphone" : "Chromium synthetic camera and microphone", encoding: { container: "HLS/CMAF", videoCodec: "H.264", audioCodec: "Opus", videoBitrate: 1_100_000, audioBitrate: 96_000, targetDurationSeconds: 2 }, sampling: { viewerMs: 1_000, journalMs: 1_000, gatewayProbeMs: 500 } } });
    expect(challenge.ok()).toBe(true);
    const { id, message } = await challenge.json();
    const login = await host.request.post(origin + "/api/auth/verify", {
      headers: { origin }, data: { id, signature: await publisher.signMessage({ message }) },
    });
    expect(login.ok()).toBe(true);
    await page.goto(origin);
    await page.getByRole("button", { name: "Post", exact: true }).click();
    await page.getByRole("button", { name: "Live", exact: true }).click();
    await page.getByLabel("Live title").fill(title);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const preview = page.locator("[data-live-broadcast] video");
    await expect.poll(() => preview.evaluate((node: HTMLVideoElement) =>
      (node.srcObject as MediaStream | null)?.getTracks().filter(track => track.readyState === "live").length ?? 0),
      { message: "preview has active camera and microphone tracks" }).toBe(2);
    const capture = await preview.evaluate((node: HTMLVideoElement) => {
      const stream = node.srcObject as MediaStream;
      const { width, height, frameRate } = stream.getVideoTracks()[0]!.getSettings();
      const { sampleRate, channelCount } = stream.getAudioTracks()[0]!.getSettings();
      return { width, height, frameRate, sampleRate, channelCount };
    });
    const goLiveResponsePromise = page.waitForResponse(response => response.url().includes("/go-live") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Go live", exact: true }).click({ timeout: 20_000 });
    const goLiveBody = await (await goLiveResponsePromise).json() as { broadcast: { id: string; postPath: string } };
    broadcastId = goLiveBody.broadcast.id;
    journalTimer = setInterval(() => void sampleJournal("interval", 900), 1_000);
    probeTimer = setInterval(() => void probeGatewayReferences(), 500);
    await expect(page.locator("[data-live-broadcasting]")).toBeVisible();
    const goLiveAtMs = Date.now();
    await samplePublication("go-live");
    const postUrl = new URL(goLiveBody.broadcast.postPath, origin).href;
    expect(new URL(postUrl).origin).toBe(origin);
    expect(new URL(postUrl).pathname).toMatch(/^\/posts\/[a-z0-9-]+\/$/);
    Object.assign(artifact, {
      origin, postUrl, capture, captureDevices: physicalDevices ? "physical" : "Chromium test devices",
      funding: "local fixture",
      storage: realSwarm && !fixtureSwarm ? "real Swarm node plus independent public API gateway" : "local D1/R2 publication journal plus explicit local Swarm API fixture",
      swarm: realSwarm ? {
        nodeUrl: process.env.LIVE_SWARM_NODE_URL,
        gatewayUrl: process.env.LIVE_SWARM_GATEWAY_URL,
        postageBatchId: process.env.LIVE_SWARM_POSTAGE_BATCH_ID,
      } : undefined,
      signIn: "signed SIWE fixture wallet",
      transportSelection: "normal community owner runtime",
    });
    // The broadcast has its own read. With the songs held back only that can bring the card.
    const songs = (url: URL) => url.pathname === "/api/feed";
    if (!realSwarm || fixtureSwarm) await viewer.route(songs, (route) => route.abort());
    await viewer.goto(origin);
    // The page stands open before the post is public. Since private admission that takes until the
    // first playable playlist confirms, about 15 s on the public network in November.
    await expect.poll(async () => {
      const answer = await guest.request.get(origin + "/api/live/posts");
      return ((await answer.json()) as { livePosts?: unknown[] }).livePosts?.length;
    }, {
      message: "the live becomes public", intervals: [250],
      timeout: Number(process.env.PIRATE_LIVE_FEED_CARD_TIMEOUT_MS ?? (realSwarm ? 90_000 : 30_000)),
    }).toBe(1);
    const publicAtMs = Date.now();
    // The page asks every 3 s, so the card comes by itself soon after that, on a slow machine too.
    const card = viewer.getByRole("link", { name: "Live " + title, exact: true });
    await expect(card).toBeVisible({ timeout: 10_000 });
    Object.assign(artifact, { goLiveToPublicCardMs: Date.now() - goLiveAtMs, publicToCardMs: Date.now() - publicAtMs });
    await viewer.unroute(songs);
    // Whoever opens the community during the live finds it there.
    const later = await guest.newPage();
    await later.goto(origin);
    await expect(later.getByRole("link", { name: "Live " + title, exact: true })).toBeVisible({ timeout: 10_000 });
    await later.close();
    expect(new URL((await card.getAttribute("href"))!, origin).href).toBe(postUrl);
    await card.click();
    const viewerRequests: string[] = [];
    viewer.on("request", req => { try { viewerRequests.push(new URL(req.url()).href); } catch { /* blob and data object URLs are not gateway media */ } });
    const watch = viewer.locator("[data-live-watch]");
    await expect(watch).toHaveAttribute("data-live-broadcast-state", "live");
    // The optional chat button must never open sign-in just to watch.
    await expect(viewer.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
    await expect(viewer.locator("[data-sign-in-state]")).toHaveCount(0);
    const video = viewer.locator("video");
    viewerTimer = setInterval(() => void sampleViewer(), 1_000);
    const requestedLiveSeconds = Number(process.env.PIRATE_LIVE_MIN_LIVE_SECONDS ?? 3);
    if (realSwarm) {
      await expect.poll(
        () => video.evaluate(node => (node as HTMLVideoElement).currentTime),
        { timeout: Number(process.env.PIRATE_LIVE_FIRST_PICTURE_TIMEOUT_MS ?? 30_000) },
      ).toBeGreaterThan(0);
      while (Date.now() - goLiveAtMs < requestedLiveSeconds * 1000) {
        await page.waitForTimeout(5_000);
        await samplePublication("live");
      }
    } else if (fixtureUploadDelayMs > 0) {
      await expect.poll(
        () => video.evaluate(node => (node as HTMLVideoElement).currentTime),
        { timeout: 25_000 },
      ).toBeGreaterThan(0.5);
      const advancedFrom = await video.evaluate(node => (node as HTMLVideoElement).currentTime);
      await expect.poll(
        () => video.evaluate(node => (node as HTMLVideoElement).currentTime),
        { timeout: 20_000 },
      ).toBeGreaterThan(advancedFrom + 3);
      Object.assign(artifact, { fixtureUploadDelayMs, playbackAdvancedFrom: advancedFrom });
    } else {
      await expect.poll(
        () => video.evaluate(node => (node as HTMLVideoElement).currentTime),
        { timeout: Number(process.env.PIRATE_LIVE_PLAYBACK_TIMEOUT_MS ?? 20_000) },
      ).toBeGreaterThan(requestedLiveSeconds);
    }
    const timeBeforeEnd = await video.evaluate(node => (node as HTMLVideoElement).currentTime);
    const liveMeasurements = await watch.evaluate(node => ({ ...((node as HTMLElement).dataset) }));
    expect(broadcastId).toMatch(/^[a-f0-9-]{36}$/);
    const ownerBroadcast = await host.request.get(origin + `/api/live/broadcast/${broadcastId}`);
    expect(ownerBroadcast.ok()).toBe(true);
    const livePublication = ((await ownerBroadcast.json()) as { broadcast: { publication?: Record<string, unknown> } }).broadcast.publication;
    expect(livePublication).toMatchObject({ mode: "swarm", playback: "direct-gateway" });
    if (fixtureUploadDelayMs > 0) {
      expect(Number(livePublication!.confirmedPlaylistUpdates)).toBeGreaterThanOrEqual(2);
      expect(Number(livePublication!.pendingFiles) + Number(livePublication!.activeUploads)).toBeGreaterThan(0);
    }
    publicationSamples.push({ label: "before-end", atMs: Date.now(), publication: livePublication });
    Object.assign(artifact, { requestedLiveSeconds, timeBeforeEnd, liveMeasurements, livePublication, publicationSamples, viewerRequests, broadcastWallClockMs: Date.now() - goLiveAtMs });
    const decoded = await video.evaluate((node: HTMLVideoElement) => ({
      frames: node.getVideoPlaybackQuality().totalVideoFrames,
      audioBytes: (node as HTMLVideoElement & { webkitAudioDecodedByteCount: number }).webkitAudioDecodedByteCount,
    }));
    expect(decoded.frames).toBeGreaterThan(0);
    expect(decoded.audioBytes).toBeGreaterThan(0);
    expect(viewerRequests.some(url => new URL(url).pathname.startsWith("/bzz/"))).toBe(true);
    const playbackElement = await video.elementHandle();
    if (viewerTimer) clearInterval(viewerTimer);
    const endResponsePromise = page.waitForResponse(
      response => response.url().includes("/end") && response.request().method() === "POST",
      { timeout: endResponseTimeoutMs },
    );
    // The delay at End is part of the launch pass bar, so the last viewer sample is taken at the click.
    await sampleViewer("end-click");
    const endClickAtMs = Date.now();
    Object.assign(artifact, { endClickAtMs, endResponseDeadlineAtMs: endClickAtMs + endResponseTimeoutMs, delaySummary: summarizeDelay(viewerSamples as ViewerSample[], endClickAtMs) });
    await endLive(page);
    void sampleJournal("end-click");
    let endResponse;
    try {
      endResponse = await endResponsePromise;
    } catch (error) {
      Object.assign(artifact, {
        incompleteFinalization: true,
        endResponseError: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    const endBody = await endResponse.json() as { broadcast: { endedAtMs?: number; terminalWriteCompletedAtMs?: number; publication?: unknown } };
    const endResponseAtMs = Date.now();
    endPublication = endBody.broadcast.publication;
    await expect(page.locator("[data-live-ended]")).toBeVisible({ timeout: Number(process.env.PIRATE_LIVE_END_TIMEOUT_MS ?? (fixtureUploadDelayMs > 0 ? 60_000 : 15_000)) });
    expect(endPublication).toMatchObject({ mode: "swarm", failedFiles: 0 });
    const encoderStoppedText = await page.locator("[data-live-ended]").getAttribute("data-capture-encoder-stopped-at-ms");
    const encoderStoppedAtMs = encoderStoppedText ? Number(encoderStoppedText) : null;
    Object.assign(artifact, { endPublication, endClickAtMs, endResponseAtMs, terminalWritePreWriteAtMs: endBody.broadcast.endedAtMs ?? null, terminalWriteCompletedAtMs: endBody.broadcast.terminalWriteCompletedAtMs ?? null });
    await expect(watch).toHaveAttribute("data-live-broadcast-state", "ended", { timeout: Number(process.env.PIRATE_LIVE_VIEWER_END_TIMEOUT_MS ?? 8_000) });
    expect(await playbackElement!.evaluate(node => node === document.querySelector("video"))).toBe(true);
    expect(viewer.url()).toBe(postUrl);
    const feed = await (await guest.request.get(origin + "/api/feed")).json();
    const post = feed.livePosts.find((row: { title: string }) => row.title === title);
    expect(post).toMatchObject({ postUrl: new URL(postUrl).pathname, state: "ended" });
    const playlist = await guest.request.get(origin + "/api/public/live/" + post.postId + "/live.m3u8");
    const finalPlaylistText = await playlist.text();
    const finalPlaylistHasEndlist = finalPlaylistText.includes("#EXT-X-ENDLIST");
    if (journalTimer) clearInterval(journalTimer);
    if (probeTimer) clearInterval(probeTimer);
    if (viewerTimer) clearInterval(viewerTimer);
    await sampleJournal("after-end");
    await probeGatewayReferences();
    await Promise.allSettled(gatewayProbePromises);
    let gatewayProbeFailure: string | undefined;
    try {
      await expect.poll(async () => {
        await probeGatewayReferences();
        await Promise.allSettled(gatewayProbePromises);
        const journal = await fetchJournal();
        if (!journal) return -1;
        return journal.events.filter(row =>
          row.kind === "media" && row.reference && !observedGatewayReferences.has(row.reference)).length;
      }, { timeout: Number(process.env.PIRATE_LIVE_GATEWAY_PROBE_TIMEOUT_MS ?? 10_000), intervals: [500] }).toBe(0);
    } catch (error) {
      gatewayProbeFailure = error instanceof Error ? error.message : String(error);
    }
    const verificationFailures: string[] = [];
    if (gatewayProbeFailure) verificationFailures.push(`gateway probe incomplete: ${gatewayProbeFailure}`);
    const finalJournal = await fetchJournal();
    if (!finalJournal) verificationFailures.push("final publication journal unavailable");
    const journalEvents = finalJournal?.events ?? [];
    const mediaRows = journalEvents.filter(row => row.kind === "media" && row.reference);
    const playlistReferences = [...finalPlaylistText.matchAll(/\/bzz\/([0-9a-f]{64})\//g)].map(match => match[1]);
    const closingPlaylist = journalEvents.filter(row => row.kind === "playlist" && row.playlist?.closing).at(-1);
    const independentPublicVerification: Record<string, unknown> = { feedObserved: false };
    if (!closingPlaylist?.payloadSha256) {
      verificationFailures.push("closing playlist payload intent unavailable");
    } else if (finalJournal) {
      const feedVerificationDeadlineAtMs = endClickAtMs + replayVerificationWindowMs;
      const feedAttempts: Array<Record<string, unknown>> = [];
      const feedIndexValue = (value: unknown) => typeof value === "string" && /^[0-9a-f]+$/i.test(value) ? BigInt(`0x${value}`) : null;
      const expectedIndexValue = feedIndexValue(closingPlaylist.feedIndex);
      const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      for (;;) {
        const feedFetchStartedAtMs = Date.now();
        let feedResponse: Awaited<ReturnType<typeof guest.request.get>> | null = null;
        let feedFetchError: string | null = null;
        try {
          feedResponse = await guest.request.get(
            // No trailing slash: the public gateway answers 404 for `/feeds/{owner}/{topic}/` (2026-12-03 rerun).
            `${finalJournal.gatewayUrl.replace(/\/+$/, "")}/feeds/${finalJournal.feedOwner}/${finalJournal.feedTopic}`,
            { timeout: Math.min(10_000, Math.max(1, feedVerificationDeadlineAtMs - Date.now())) },
          );
        } catch (error) {
          feedFetchError = error instanceof Error ? error.message : String(error);
        }
        const feedFetchCompletedAtMs = Date.now();
        const attempt: Record<string, unknown> = {
          feedFetchStartedAtMs,
          feedFetchCompletedAtMs,
          feedFetchElapsedFromEndClickMs: feedFetchCompletedAtMs - endClickAtMs,
          feedStatus: feedResponse?.status() ?? null,
          ...(feedFetchError ? { feedFetchError } : {}),
        };
        let retryable = false, terminal = false;
        if (feedResponse?.ok()) {
          const observedFeedIndex = feedResponse.headers()["swarm-feed-index"] ?? null;
          const payload = await feedResponse.body();
          const payloadSha256 = createHash("sha256").update(payload).digest("hex");
          Object.assign(attempt, { observedFeedIndex, payloadSha256 });
          const observedIndexValue = feedIndexValue(observedFeedIndex);
          if (observedFeedIndex === closingPlaylist.feedIndex) {
            if (payloadSha256 === closingPlaylist.payloadSha256) {
              let resolved = payload, playlistReference: string | undefined,
                playlistReferenceStatus: number | null = null, playlistReferenceError: string | null = null;
              let decoded: { schema?: string; reference?: string } | null = null;
              try {
                decoded = JSON.parse(new TextDecoder().decode(payload)) as { schema?: string; reference?: string };
              } catch {
                decoded = null;
              }
              if (decoded?.schema === "pirate.live-playlist-reference/1" && decoded.reference) {
                playlistReference = decoded.reference;
                try {
                  const playlistResponse = await guest.request.get(`${finalJournal.gatewayUrl.replace(/\/+$/, "")}/bzz/${playlistReference}/`, { timeout: Math.min(10_000, Math.max(1, feedVerificationDeadlineAtMs - Date.now())) });
                  playlistReferenceStatus = playlistResponse.status();
                  if (playlistResponse.ok()) resolved = await playlistResponse.body();
                } catch (error) {
                  playlistReferenceError = error instanceof Error ? error.message : String(error);
                }
              }
              Object.assign(attempt, {
                ...(playlistReference ? { playlistReference, playlistReferenceStatus } : {}),
                ...(playlistReferenceError ? { playlistReferenceError } : {}),
                resolvedPlaylistMatchesServiceRead: new TextDecoder().decode(resolved) === finalPlaylistText,
              });
              Object.assign(independentPublicVerification, {
                feedObserved: true,
                expectedFeedIndex: closingPlaylist.feedIndex ?? null,
                observedFeedIndex,
                feedIndexMatches: true,
                payloadSha256,
                expectedPayloadSha256: closingPlaylist.payloadSha256,
                payloadMatchesIntent: true,
                ...(playlistReference ? { playlistReference, playlistReferenceStatus } : {}),
                ...(playlistReferenceError ? { playlistReferenceError } : {}),
                resolvedPlaylistMatchesServiceRead: new TextDecoder().decode(resolved) === finalPlaylistText,
              });
              retryable = !!(playlistReference && (playlistReferenceError || playlistReferenceStatus !== 200));
            } else {
              Object.assign(independentPublicVerification, {
                feedObserved: true,
                expectedFeedIndex: closingPlaylist.feedIndex ?? null,
                observedFeedIndex,
                feedIndexMatches: true,
                payloadSha256,
                expectedPayloadSha256: closingPlaylist.payloadSha256,
                payloadMatchesIntent: false,
                hashConflictAtExpectedIndex: true,
                resolvedPlaylistMatchesServiceRead: false,
              });
              terminal = true;
            }
          } else {
            retryable = expectedIndexValue !== null && observedIndexValue !== null && observedIndexValue < expectedIndexValue;
            if (!retryable) terminal = true;
          }
        } else {
          retryable = true;
        }
        feedAttempts.push(attempt);
        if (!retryable || terminal || Date.now() + 500 > feedVerificationDeadlineAtMs) break;
        await sleep(Math.min(500, Math.max(1, feedVerificationDeadlineAtMs - Date.now())));
      }
      const firstAttempt = feedAttempts[0], lastAttempt = feedAttempts.at(-1);
      Object.assign(independentPublicVerification, {
        feedFetchStartedAtMs: firstAttempt?.feedFetchStartedAtMs ?? null,
        feedFetchCompletedAtMs: lastAttempt?.feedFetchCompletedAtMs ?? null,
        feedFetchElapsedFromEndClickMs: lastAttempt?.feedFetchCompletedAtMs ? Number(lastAttempt.feedFetchCompletedAtMs) - endClickAtMs : null,
        replayVerificationWindowMs,
        replayVerificationDeadlineAtMs: feedVerificationDeadlineAtMs,
        feedObservedWithinReplayWindow: !!lastAttempt?.feedFetchCompletedAtMs && Number(lastAttempt.feedFetchCompletedAtMs) <= feedVerificationDeadlineAtMs,
        feedStatus: lastAttempt?.feedStatus ?? null,
        feedAttempts,
        ...(lastAttempt?.feedFetchError ? { feedFetchError: lastAttempt.feedFetchError } : {}),
        ...(independentPublicVerification.feedObserved ? {} : {
          observedFeedIndex: lastAttempt?.observedFeedIndex ?? null,
          expectedFeedIndex: closingPlaylist.feedIndex ?? null,
          payloadSha256: lastAttempt?.payloadSha256 ?? null,
        }),
      });
    }
    if (!finalPlaylistHasEndlist) verificationFailures.push("service-read final playlist lacks ENDLIST");
    if (!independentPublicVerification.feedObserved) verificationFailures.push(`public feed unobserved; last status ${String(independentPublicVerification.feedStatus ?? "none")}`);
    if (independentPublicVerification.feedIndexMatches !== true)
      verificationFailures.push(`public feed index mismatch: expected ${String(independentPublicVerification.expectedFeedIndex ?? "none")}, observed ${String(independentPublicVerification.observedFeedIndex ?? "none")}`);
    if (independentPublicVerification.payloadMatchesIntent !== true)
      verificationFailures.push(`public feed payload mismatch: expected ${String(independentPublicVerification.expectedPayloadSha256 ?? "none")}, observed ${String(independentPublicVerification.payloadSha256 ?? "none")}`);
    if (independentPublicVerification.resolvedPlaylistMatchesServiceRead !== true)
      verificationFailures.push("resolved public playlist does not match the service-read final playlist");
    if (independentPublicVerification.feedObservedWithinReplayWindow !== true)
      verificationFailures.push("public feed was not observed inside the declared replay verification window");

    const rowForPath = (path: string) => mediaRows.filter(row => row.path === path).at(-1);
    const segmentTotal = closingPlaylist?.playlist?.highestContiguousMediaSegment ?? 0;
    const expectedOrderedReferences = ["init.m4s", ...Array.from({ length: segmentTotal }, (_, index) => `segment-${index + 1}.m4s`)]
      .map(path => rowForPath(path)?.reference);
    const attemptsForReference = (reference: string | undefined) => gatewayProbeAttempts.filter(attempt => attempt.reference === reference);
    const unresolvedMediaReferences = mediaRows
      .filter(row => row.reference && !observedGatewayReferences.has(row.reference))
      .map(row => ({
        path: row.path, reference: row.reference,
        attemptCount: attemptsForReference(row.reference).length,
        lastAttempt: attemptsForReference(row.reference).at(-1) ?? null,
      }));
    const mediaReceipts = mediaRows.map(row => {
      const gateway = gatewayObservations.find(observation => observation.reference === row.reference) as Record<string, unknown> | undefined;
      const attempts = attemptsForReference(row.reference);
      return {
        ...row,
        gateway: gateway ? {
          ...gateway,
          attempts,
          byteLengthMatchesIngest: gateway.byteLength === row.byteLength,
          digestMatchesIngest: gateway.sha256 === row.ingestSha256,
        } : { unobserved: true, attempts, lastAttempt: attempts.at(-1) ?? null },
      };
    });
    const playlistOrderMatchesRecording = playlistReferences.length === expectedOrderedReferences.length &&
      playlistReferences.every((reference, index) => reference === expectedOrderedReferences[index]);
    const playlistOrderMismatches = expectedOrderedReferences.map((reference, index) => ({
      position: index,
      path: index === 0 ? "init.m4s" : `segment-${index}.m4s`,
      expectedReference: reference ?? null,
      observedReference: playlistReferences[index] ?? null,
    })).filter(row => row.expectedReference !== row.observedReference);
    if (playlistReferences.length > expectedOrderedReferences.length)
      playlistOrderMismatches.push({ position: expectedOrderedReferences.length, path: "extra", expectedReference: null, observedReference: playlistReferences[expectedOrderedReferences.length] ?? null });
    if (!playlistReferences.length) verificationFailures.push("final playlist contains no gateway media references");
    if (!playlistOrderMatchesRecording)
      verificationFailures.push(`final playlist order mismatch: ${JSON.stringify(playlistOrderMismatches)}`);
    for (const row of mediaReceipts) {
      const gateway = row.gateway as { unobserved?: boolean; byteLengthMatchesIngest?: boolean; digestMatchesIngest?: boolean };
      if (gateway.unobserved) verificationFailures.push(`unresolved media reference ${row.path}:${row.reference}`);
      else if (gateway.byteLengthMatchesIngest !== true) verificationFailures.push(`media byte length mismatch ${row.path}:${row.reference}`);
      else if (gateway.digestMatchesIngest !== true) verificationFailures.push(`media ingest digest mismatch ${row.path}:${row.reference}`);
    }
    const lastMediaAcknowledgedAtMs = Math.max(0, ...mediaRows.map(row => row.nodeAcknowledgedAtMs ?? 0));
    const receiptVerificationCompletedAtMs = Date.now();
    Object.assign(artifact, {
      journalSamples, finalJournal, mediaReceipts, unresolvedMediaReferences, playlistReferences, expectedOrderedReferences,
      playlistOrderMatchesRecording, playlistOrderMismatches, independentPublicVerification, verificationFailures,
      gatewayProbeAttempts, receiptVerificationCompletedAtMs, gatewayProbeFailure, encoderStoppedAtMs, lastMediaAcknowledgedAtMs,
      drainFromEncoderStopMs: encoderStoppedAtMs ? lastMediaAcknowledgedAtMs - encoderStoppedAtMs : null,
    });

    const requests: string[] = [];
    let replayOpenStartedAtMs: number | null = null, replayFirstFrameAtMs: number | null = null,
      seek: { from: number; target: number; landed: number; duration: number; paused: boolean } | null = null,
      replayFailure: string | null = null;
    if (!verificationFailures.length) {
      try {
        const later = await guest.newPage();
        await later.addInitScript(() => {
          document.addEventListener("playing", () => { document.documentElement.dataset.replayPlaying = "true"; }, { capture: true, once: true });
        });
        later.on("request", req => requests.push(new URL(req.url()).pathname));
        replayOpenStartedAtMs = Date.now();
        const replayObservationDeadlineAtMs = endClickAtMs + replayVerificationWindowMs;
        await later.goto(postUrl, { timeout: Math.max(1, replayObservationDeadlineAtMs - Date.now()) });
        const replay = later.locator("video");
        await expect.poll(
          () => replay.evaluate((node: HTMLVideoElement) => node.getVideoPlaybackQuality().totalVideoFrames),
          { timeout: Math.max(1, replayObservationDeadlineAtMs - Date.now()) },
        ).toBeGreaterThan(0);
        replayFirstFrameAtMs = Date.now();
        if (replayFirstFrameAtMs > replayObservationDeadlineAtMs)
          throw new Error(`verified replay first frame missed the replay deadline by ${replayFirstFrameAtMs - replayObservationDeadlineAtMs} ms`);
        await expect.poll(() => replay.evaluate(node => {
          const duration = (node as HTMLVideoElement).duration;
          return Number.isFinite(duration) ? duration : 0;
        }), { timeout: Number(process.env.PIRATE_LIVE_REPLAY_TIMEOUT_MS ?? 5_000) }).toBeGreaterThan(requestedLiveSeconds);
        // The first frame can be painted before playback starts. Until "playing", the page's autoplay
        // restarts a paused video, so a seek would be measured on a moving playhead.
        await expect(later.locator("html")).toHaveAttribute("data-replay-playing", "true",
          { timeout: Math.max(1, replayObservationDeadlineAtMs - Date.now()) });
        seek = await replay.evaluate(async (node: HTMLVideoElement) => {
          node.pause();
          const from = node.currentTime;
          const target = from < node.duration / 2 ? node.duration * 0.7 : node.duration * 0.25;
          const seeked = new Promise<void>(resolve => node.addEventListener("seeked", () => resolve(), { once: true }));
          node.currentTime = target;
          await seeked;
          return { from, target, landed: node.currentTime, duration: node.duration, paused: node.paused };
        });
        expect(seek.paused).toBe(true);
        expect(Math.abs(seek.from - seek.target)).toBeGreaterThan(1);
        expect(seek.landed).toBeCloseTo(seek.target, 1);
        await replay.evaluate((node: HTMLVideoElement) => node.play());
        await expect.poll(() => replay.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(seek!.landed + 0.25);
        expect(requests).not.toContain("/api/feed");
        expect(await guest.cookies()).toHaveLength(0);
      } catch (error) {
        replayFailure = error instanceof Error ? error.message : String(error);
      }
    } else {
      replayFailure = "signed-out replay not opened because independent public verification already failed";
    }
    if (openStallStart) stallIntervals.push({ startedAtMs: openStallStart, endedAtMs: endClickAtMs, durationMs: endClickAtMs - openStallStart });
    const ages = viewerSamples.map(sample => sample.displayedFrameAgeMs).filter((value): value is number => typeof value === "number").sort((a, b) => a - b);
    const percentile = (portion: number) => ages.length ? ages[Math.min(ages.length - 1, Math.ceil(ages.length * portion) - 1)] : null;
    const viewerSummary = {
      samples: viewerSamples.length,
      medianDisplayedFrameAgeMs: percentile(0.5),
      observedP95DisplayedFrameAgeMs: percentile(0.95),
      maxStallMs: stallIntervals.length ? Math.max(...stallIntervals.map(row => row.durationMs)) : 0,
      playheadAtEndSeconds: timeBeforeEnd,
      ...summarizeDelay(viewerSamples as ViewerSample[], endClickAtMs),
    };
    Object.assign(artifact, {
      origin, postUrl, captureDevices: physicalDevices ? "physical" : "Chromium test devices",
      funding: "local fixture",
      storage: realSwarm && !fixtureSwarm ? "real Swarm node plus independent public API gateway" : "local D1/R2 publication journal plus explicit local Swarm API fixture",
      swarm: realSwarm ? {
        nodeUrl: process.env.LIVE_SWARM_NODE_URL,
        gatewayUrl: process.env.LIVE_SWARM_GATEWAY_URL,
        postageBatchId: process.env.LIVE_SWARM_POSTAGE_BATCH_ID,
      } : undefined,
      signIn: "signed SIWE fixture wallet",
      capture, decoded, requestedLiveSeconds, broadcastWallClockMs: Date.now() - goLiveAtMs,
      timeBeforeEnd, liveMeasurements, livePublication, publicationSamples, endPublication,
      transportSelection: "normal community owner runtime", viewerRequests, seek,
      viewerSamples, stallIntervals, viewerSummary, journalSamples, finalJournal, mediaReceipts, unresolvedMediaReferences,
      playlistReferences, expectedOrderedReferences, playlistOrderMatchesRecording, playlistOrderMismatches,
      independentPublicVerification, verificationFailures, replayFailure, gatewayObservations, gatewayProbeAttempts, receiptVerificationCompletedAtMs,
      replayVerificationDeadlineAtMs: endClickAtMs + replayVerificationWindowMs,
      replayOpenStartedAtMs, replayFirstFrameAtMs,
      replayOpenToFirstFrameMs: replayOpenStartedAtMs !== null && replayFirstFrameAtMs !== null ? replayFirstFrameAtMs - replayOpenStartedAtMs : null,
      endClickToVerifiedReplayFirstFrameMs: replayFirstFrameAtMs !== null ? replayFirstFrameAtMs - endClickAtMs : null,
      replayFirstFrameWithinDeadline: replayFirstFrameAtMs !== null ? replayFirstFrameAtMs <= endClickAtMs + replayVerificationWindowMs : null,
      encoderStoppedAtMs, lastMediaAcknowledgedAtMs, drainFromEncoderStopMs: encoderStoppedAtMs ? lastMediaAcknowledgedAtMs - encoderStoppedAtMs : null,
      terminalWritePreWriteAtMs: endBody.broadcast.endedAtMs ?? null, terminalWriteCompletedAtMs: endBody.broadcast.terminalWriteCompletedAtMs ?? null,
      terminalWriteToVerifiedReplayFirstFrameMs: endBody.broadcast.terminalWriteCompletedAtMs && replayFirstFrameAtMs !== null ? replayFirstFrameAtMs - endBody.broadcast.terminalWriteCompletedAtMs : null,
      receiptOutcome: verificationFailures.length || (replayFailure && !verificationFailures.length) ? "failed" : "passed",
      replayOpenedWithoutFeed: replayFirstFrameAtMs !== null, finalState: post.state, serverErrors,
    });
    await writeReceipt(test.info().outputPath("live-service-journey.json"), artifact);
    artifactWritten = true;
    await Promise.all([host.close(), guest.close()]);
    const failures = [
      ...(verificationFailures.length ? [`independent public verification failed: ${verificationFailures.join("; ")}`] : []),
      ...(replayFailure && !verificationFailures.length ? [`verified replay failed: ${replayFailure}`] : []),
    ];
    if (failures.length) throw new Error(failures.join("\n"));
  } finally {
    if (journalTimer) clearInterval(journalTimer);
    if (probeTimer) clearInterval(probeTimer);
    if (viewerTimer) clearInterval(viewerTimer);
    if (!artifactWritten && (Object.keys(artifact).length || serverErrors.length))
      await writeReceipt(test.info().outputPath("live-service-journey.json"), { ...artifact, incomplete: true, delaySummary: summarizeDelay(artifact.viewerSamples as ViewerSample[] ?? []), serverErrors });
    await browser?.close();
    server.kill("SIGTERM");
  }
});
test("publisher lease recovery admits one watchable post while browsers stay idle", async ({ playwright }) => {
  test.setTimeout(45_000);
  const publisher = privateKeyToAccount(generatePrivateKey());
  const server = spawn(process.execPath, ["harness/live-demo.ts"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: {
      ...process.env,
      PIRATE_LIVE_OWNER_ADDRESS: publisher.address,
      PIRATE_LIVE_DEMO_PORT: "0",
      PIRATE_LIVE_SWARM_FIXTURE: "1",
      PIRATE_LIVE_SWARM_FIXTURE_DELAY_MS: "2500",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser: Browser | undefined;
  const serverErrors: string[] = [];
  server.stderr?.on("data", chunk => {
    serverErrors.push(String(chunk));
    if (serverErrors.length > 80) serverErrors.splice(0, serverErrors.length - 80);
  });
  const artifact: Record<string, unknown> = { productCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8" }).trim() };
  let artifactWritten = false;
  try {
    let origin = "", pin = "";
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith("local TLS public key pin: ")) pin = line.slice("local TLS public key pin: ".length);
      if (line.startsWith("local live demo ready: ")) {
        origin = new URL(line.slice("local live demo ready: ".length)).origin;
        break;
      }
    }
    expect(origin).toBeTruthy();
    browser = await playwright.chromium.launch({ executablePath: process.env.PIRATE_LIVE_TEST_CHROME, args: [
      "--use-fake-ui-for-media-stream", `--ignore-certificate-errors-spki-list=${pin}`, "--use-fake-device-for-media-stream",
    ] });
    const host = await browser.newContext({ ignoreHTTPSErrors: true });
    await host.grantPermissions(["camera", "microphone", "clipboard-read", "clipboard-write"], { origin });
    const guest = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await host.newPage();
    const viewer = await guest.newPage();
    const challenge = await host.request.post(origin + "/api/auth/challenge", {
      headers: { origin }, data: { address: publisher.address },
    });
    expect(challenge.ok()).toBe(true);
    const { id, message } = await challenge.json();
    const login = await host.request.post(origin + "/api/auth/verify", {
      headers: { origin }, data: { id, signature: await publisher.signMessage({ message }) },
    });
    expect(login.ok()).toBe(true);
    const title = "Recovered publisher broadcast";
    await page.goto(origin);
    await page.getByRole("button", { name: "Post", exact: true }).click();
    await page.getByRole("button", { name: "Live", exact: true }).click();
    await page.getByLabel("Live title").fill(title);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const goLiveResponsePromise = page.waitForResponse(response => response.url().includes("/go-live") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Go live", exact: true }).click({ timeout: 20_000 });
    const goLiveBody = await (await goLiveResponsePromise).json() as { broadcast: { id: string; postId: string; postPath: string } };
    const broadcastId = goLiveBody.broadcast.id;
    await viewer.goto(origin);

    const journal = async () => {
      const response = await host.request.get(origin + `/api/live/broadcast/${broadcastId}/journal`);
      return response.ok() ? await response.json() as { events: Array<Record<string, unknown>> } : null;
    };
    await expect.poll(async () => {
      const current = await journal();
      const status = (path: string) => current?.events.filter(row => row.path === path).at(-1)?.status;
      return status("init.m4s") === "uploading" && status("segment-1.m4s") === "uploading";
    }, { timeout: 12_000 }).toBe(true);
    const beforeRestart = await journal();
    const restart = await host.request.post(origin + "/api/local-live-debug/restart-live-transport", {
      data: { broadcastId, leaseMs: 1_800 },
    });
    expect(restart.ok()).toBe(true);
    const restartedAtMs = Date.now();

    const card = viewer.getByRole("link", { name: "Live " + title, exact: true });
    await expect(card).toHaveCount(1, { timeout: 18_000 });
    await expect(card).toBeVisible({ timeout: 1_000 });
    const cardVisibleAtMs = Date.now();
    const visibleCardCount = await card.count();
    expect(visibleCardCount).toBe(1);
    const cardUrl = new URL((await card.getAttribute("href"))!, origin);
    const expectedPostUrl = new URL(goLiveBody.broadcast.postPath, origin);
    expect(cardUrl.href).toBe(expectedPostUrl.href);
    await card.click();
    const watch = viewer.locator("[data-live-watch]");
    await expect(watch).toHaveAttribute("data-live-broadcast-state", "live");
    const video = viewer.locator("video");
    await expect.poll(
      () => video.evaluate(node => (node as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames),
      { timeout: 12_000 },
    ).toBeGreaterThan(0);
    const firstFrameAtMs = Date.now();
    const afterRecovery = await journal();
    const confirmedPlaylistCount = afterRecovery?.events.filter(row => row.kind === "playlist" && row.status === "confirmed").length ?? 0;
    expect(confirmedPlaylistCount).toBeGreaterThan(0);
    Object.assign(artifact, {
      schema: "pirate.live-scheduler-restart-browser/1",
      broadcastId,
      postId: goLiveBody.broadcast.postId,
      postUrl: cardUrl.href,
      expectedPostUrl: expectedPostUrl.href,
      beforeRestart,
      afterRecovery,
      restartedAtMs,
      cardVisibleAtMs,
      restartToVisibleCardMs: cardVisibleAtMs - restartedAtMs,
      restartToFirstFrameMs: firstFrameAtMs - restartedAtMs,
      visibleCardCount,
      confirmedPlaylistCount,
      fixtureUploadDelayMs: 2_500,
      shortenedLeaseMs: 1_800,
      serverErrors,
    });
    await writeFile(test.info().outputPath("live-scheduler-restart-browser.json"), JSON.stringify(artifact, null, 2));
    artifactWritten = true;
    await Promise.all([host.close(), guest.close()]);
  } finally {
    if (!artifactWritten)
      await writeFile(test.info().outputPath("live-scheduler-restart-browser.json"), JSON.stringify({ ...artifact, incomplete: true, serverErrors }, null, 2));
    await browser?.close();
    server.kill("SIGTERM");
  }
});
test("host retries a lost service acknowledgement and still finishes replay", async ({ playwright }) => {
  test.setTimeout(60_000);
  const publisher = privateKeyToAccount(generatePrivateKey());
  const server = spawn(process.execPath, ["harness/live-demo.ts"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: {
      ...process.env,
      PIRATE_LIVE_OWNER_ADDRESS: publisher.address,
      PIRATE_LIVE_DEMO_PORT: "0",
      PIRATE_LIVE_SWARM_FIXTURE: "1",
      PIRATE_LIVE_SWARM_FIXTURE_DELAY_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser: Browser | undefined;
  const serverErrors: string[] = [];
  server.stderr?.on("data", chunk => {
    serverErrors.push(String(chunk));
    if (serverErrors.length > 80) serverErrors.splice(0, serverErrors.length - 80);
  });
  const artifact: Record<string, unknown> = { productCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8" }).trim() };
  let artifactWritten = false;
  try {
    let origin = "", pin = "";
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith("local TLS public key pin: ")) pin = line.slice("local TLS public key pin: ".length);
      if (line.startsWith("local live demo ready: ")) {
        origin = new URL(line.slice("local live demo ready: ".length)).origin;
        break;
      }
    }
    expect(origin).toBeTruthy();
    browser = await playwright.chromium.launch({ executablePath: process.env.PIRATE_LIVE_TEST_CHROME, args: [
      "--use-fake-ui-for-media-stream", `--ignore-certificate-errors-spki-list=${pin}`, "--use-fake-device-for-media-stream",
    ] });
    const host = await browser.newContext({ ignoreHTTPSErrors: true });
    await host.grantPermissions(["camera", "microphone", "clipboard-read", "clipboard-write"], { origin });
    const page = await host.newPage();
    let droppedStatus = 0, nextMediaWhileWaiting = false, prematurePlaylist = false;
    let waitingForRetry = false;
    let nextSegment!: () => void;
    const thirdRequest = new Promise<void>(resolve => { nextSegment = resolve; });
    const mediaRequests: string[] = [], uiErrors: string[] = [];
    page.on("pageerror", error => uiErrors.push(error.message));
    await page.route("**/api/live/broadcast/*/file/*", async route => {
      const name = new URL(route.request().url()).pathname.split("/").at(-1)!;
      mediaRequests.push(name);
      if (name === "segment-3.m4s") {
        nextMediaWhileWaiting = waitingForRetry;
        nextSegment();
      }
      if (waitingForRetry && name === "live.m3u8" && route.request().postData()?.includes("segment-2.m4s"))
        prematurePlaylist = true;
      if (name === "segment-2.m4s" && !droppedStatus) {
        waitingForRetry = true;
        const response = await route.fetch();
        droppedStatus = response.status();
        // Keep the response open across a segment boundary. The encoder must
        // keep producing media while the next playlist waits for the retry.
        await Promise.race([thirdRequest, new Promise(resolve => setTimeout(resolve, 8_000))]);
        await route.abort("connectionreset");
        return;
      }
      if (name === "segment-2.m4s") {
        const retry = await route.fetch();
        expect(retry.status()).toBe(201);
        waitingForRetry = false;
        await route.fulfill({ response: retry });
        return;
      }
      await route.continue();
    });
    const challenge = await host.request.post(origin + "/api/auth/challenge", {
      headers: { origin }, data: { address: publisher.address },
    });
    expect(challenge.ok()).toBe(true);
    const { id, message } = await challenge.json();
    const login = await host.request.post(origin + "/api/auth/verify", {
      headers: { origin }, data: { id, signature: await publisher.signMessage({ message }) },
    });
    expect(login.ok()).toBe(true);
    await page.goto(origin);
    await page.getByRole("button", { name: "Post", exact: true }).click();
    await page.getByRole("button", { name: "Live", exact: true }).click();
    await page.getByLabel("Live title").fill("Recovered host upload");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const goLiveResponsePromise = page.waitForResponse(response => response.url().includes("/go-live") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Go live", exact: true }).click({ timeout: 20_000 });
    const goLiveBody = await (await goLiveResponsePromise).json() as { broadcast: { id: string; postId: string; postPath: string } };
    const broadcastId = goLiveBody.broadcast.id;
    const journal = async () => {
      const response = await host.request.get(origin + `/api/live/broadcast/${broadcastId}/journal`);
      return response.ok() ? await response.json() as { events: Array<Record<string, unknown>> } : null;
    };
    await expect.poll(() => droppedStatus, { timeout: 15_000 }).toBe(201);
    await expect.poll(() => waitingForRetry, { timeout: 15_000 }).toBe(false);
    await expect.poll(async () => {
      const current = await journal();
      return current?.events.filter(row => row.path === "segment-3.m4s" && row.status === "confirmed").length ?? 0;
    }, { timeout: 18_000 }).toBe(1);
    const beforeEnd = await journal();
    const segmentTwoRows = beforeEnd?.events.filter(row => row.path === "segment-2.m4s") ?? [];
    expect(segmentTwoRows).toHaveLength(1);
    expect(mediaRequests.filter(name => name === "segment-2.m4s").length).toBeGreaterThan(1);
    const hostFailureMessages = await page.getByText("The upload stopped.", { exact: true }).count();
    expect(hostFailureMessages).toBe(0);
    const endPromise = page.waitForResponse(response => response.url().endsWith("/end") && response.request().method() === "POST", { timeout: 20_000 });
    await endLive(page);
    const endResponse = await endPromise;
    const endBody = await endResponse.json() as { broadcast?: { state?: string; publication?: { failedFiles?: number } } };
    const afterEnd = await journal();
    Object.assign(artifact, {
      schema: "pirate.live-host-lost-response/1",
      nextMediaWhileWaiting, prematurePlaylist,
      droppedStatus,
      browserRequests: mediaRequests,
      segmentTwoJournalRows: segmentTwoRows.length,
      endStatus: endResponse.status(),
      endState: endBody.broadcast?.state,
      failedFiles: endBody.broadcast?.publication?.failedFiles,
      beforeEnd: beforeEnd?.events.map(({ path, status }) => ({ path, status })),
      afterEnd: afterEnd?.events.map(({ path, status }) => ({ path, status })),
      hostFailureMessageVisible: hostFailureMessages > 0,
      uiErrors,
      serverErrors,
    });
    await writeFile(test.info().outputPath("live-host-lost-response.json"), JSON.stringify(artifact, null, 2));
    artifactWritten = true;
    expect(nextMediaWhileWaiting).toBe(true);
    expect(prematurePlaylist).toBe(false);
    // The Swarm post plays a single live.m3u8 rendition directly.
    expect(mediaRequests).not.toContain("master.m3u8");
    expect(endResponse.status()).toBe(200);
    expect(endBody.broadcast?.state).toBe("ended");
    expect(endBody.broadcast?.publication?.failedFiles).toBe(0);
    expect(uiErrors).toEqual([]);
    await host.close();
  } finally {
    if (!artifactWritten)
      await writeFile(test.info().outputPath("live-host-lost-response.json"), JSON.stringify({ ...artifact, incomplete: true, serverErrors }, null, 2));
    await browser?.close();
    server.kill("SIGTERM");
  }
});

test("a second End click after an outage re-uploads the closing playlist and finishes replay", async ({ playwright }) => {
  test.setTimeout(60_000);
  const publisher = privateKeyToAccount(generatePrivateKey());
  const server = spawn(process.execPath, ["harness/live-demo.ts"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: {
      ...process.env,
      PIRATE_LIVE_OWNER_ADDRESS: publisher.address,
      PIRATE_LIVE_DEMO_PORT: "0",
      PIRATE_LIVE_SWARM_FIXTURE: "1",
      PIRATE_LIVE_SWARM_FIXTURE_DELAY_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser: Browser | undefined;
  const serverErrors: string[] = [];
  server.stderr?.on("data", chunk => {
    serverErrors.push(String(chunk));
    if (serverErrors.length > 80) serverErrors.splice(0, serverErrors.length - 80);
  });
  const artifact: Record<string, unknown> = { productCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8" }).trim() };
  let artifactWritten = false;
  try {
    let origin = "", pin = "";
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith("local TLS public key pin: ")) pin = line.slice("local TLS public key pin: ".length);
      if (line.startsWith("local live demo ready: ")) {
        origin = new URL(line.slice("local live demo ready: ".length)).origin;
        break;
      }
    }
    expect(origin).toBeTruthy();
    browser = await playwright.chromium.launch({ executablePath: process.env.PIRATE_LIVE_TEST_CHROME, args: [
      "--use-fake-ui-for-media-stream", `--ignore-certificate-errors-spki-list=${pin}`, "--use-fake-device-for-media-stream",
    ] });
    const host = await browser.newContext({ ignoreHTTPSErrors: true });
    await host.grantPermissions(["camera", "microphone", "clipboard-read", "clipboard-write"], { origin });
    const page = await host.newPage();
    let allowClosing = false;
    const closingRequests: Array<{ digest: string; result: string }> = [];
    const captureErrors: string[] = [];
    page.on("pageerror", error => captureErrors.push(error.message));
    await page.route("**/api/live/broadcast/*/file/live.m3u8", async route => {
      const raw = route.request().postDataBuffer() ?? Buffer.alloc(0);
      if (!raw.toString().includes("#EXT-X-ENDLIST")) return route.continue();
      const entry = { digest: createHash("sha256").update(raw).digest("hex"), result: "forwarded" };
      closingRequests.push(entry);
      if (!allowClosing) {
        entry.result = "temporarily-offline";
        return route.abort("connectionreset");
      }
      return route.continue();
    });
    const challenge = await host.request.post(origin + "/api/auth/challenge", {
      headers: { origin }, data: { address: publisher.address },
    });
    expect(challenge.ok()).toBe(true);
    const { id, message } = await challenge.json();
    const login = await host.request.post(origin + "/api/auth/verify", {
      headers: { origin }, data: { id, signature: await publisher.signMessage({ message }) },
    });
    expect(login.ok()).toBe(true);
    await page.goto(origin);
    await page.getByRole("button", { name: "Post", exact: true }).click();
    await page.getByRole("button", { name: "Live", exact: true }).click();
    await page.getByLabel("Live title").fill("Recovered end broadcast");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const goLiveResponsePromise = page.waitForResponse(response => response.url().includes("/go-live") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Go live", exact: true }).click({ timeout: 20_000 });
    const goLiveBody = await (await goLiveResponsePromise).json() as { broadcast: { id: string; postId: string; postPath: string } };
    const broadcastId = goLiveBody.broadcast.id;
    const journal = async () => {
      const response = await host.request.get(origin + `/api/live/broadcast/${broadcastId}/journal`);
      return response.ok() ? await response.json() as { events: Array<Record<string, unknown>> } : null;
    };
    await expect.poll(async () => (await journal())?.events.filter(row => row.kind === "playlist" && row.status === "confirmed").length, { timeout: 20_000 }).toBeGreaterThan(0);
    const clickEnd = async () => {
      const pending = page.waitForResponse(response => response.url().endsWith("/end") && response.request().method() === "POST", { timeout: 25_000 });
      await endLive(page);
      const response = await pending;
      const body = await response.json() as { error?: string; broadcast?: { state?: string } };
      return { status: response.status(), error: body.error, state: body.broadcast?.state };
    };
    const first = await clickEnd();
    expect(first.status).toBe(503);
    const requestsDuringOutage = closingRequests.length;
    expect(requestsDuringOutage).toBeGreaterThan(0);
    allowClosing = true;
    const second = await clickEnd();
    const closingRows = (await journal())?.events.filter(row => (row.playlist as { closing?: boolean } | undefined)?.closing) ?? [];
    const publicResponse = await host.request.get(origin + "/api/public/live/" + goLiveBody.broadcast.postId);
    const publicData = await publicResponse.json() as { broadcast?: { state?: string } };
    Object.assign(artifact, {
      schema: "pirate.live-retry-end-after-outage/1",
      originalPostPath: goLiveBody.broadcast.postPath,
      first,
      second,
      closingRequests,
      requestsDuringOutage,
      captureErrors,
      publicState: publicData.broadcast?.state,
      closingRows: closingRows.map(row => ({ status: row.status, sequence: row.sequence })),
    });
    await writeFile(test.info().outputPath("live-retry-end-after-outage.json"), JSON.stringify(artifact, null, 2));
    artifactWritten = true;
    expect(second.status).toBe(200);
    expect(second.state).toBe("ended");
    expect(publicData.broadcast?.state).toBe("ended");
    expect(closingRows.length).toBe(1);
    expect(closingRows[0]?.status).toBe("confirmed");
    expect(new Set(closingRequests.map(row => row.digest)).size).toBe(1);
    expect(closingRequests.length).toBeGreaterThan(requestsDuringOutage);
    await host.close();
  } finally {
    if (!artifactWritten)
      await writeFile(test.info().outputPath("live-retry-end-after-outage.json"), JSON.stringify({ ...artifact, incomplete: true, serverErrors }, null, 2));
    await browser?.close();
    server.kill("SIGTERM");
  }
});

/** Chromium on Linux cannot make AAC. This stands in for the encoder that Chrome
 * has on Windows, macOS and Android, and Safari has: real AAC-LC packets, but silent.
 * It runs inside the page, so it uses no class fields: they compile to outside helpers. */
const silentAacEncoder = ({ fails }: { fails: boolean }) => {
  const Native = globalThis.AudioEncoder;
  const nativeSupport = Native.isConfigSupported.bind(Native);
  const isAac = (config: AudioEncoderConfig) => config.codec === "mp4a.40.2";
  const silentAac = (init: AudioEncoderInit, config: AudioEncoderConfig) => {
    const { sampleRate, numberOfChannels } = config;
    const rate = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000].indexOf(sampleRate);
    const data = numberOfChannels === 1
      ? Uint8Array.of(0x00, 0xc8, 0x00, 0x80, 0x23, 0x80)
      : Uint8Array.of(0x21, 0x00, 0x49, 0x90, 0x02, 0x19, 0x00, 0x23, 0x80);
    const description = Uint8Array.of(0x10 | rate >> 1, (rate & 1) << 7 | numberOfChannels << 3);
    let start: number | undefined, samples = 0, packets = 0;
    const emit = (until: number) => {
      for (; packets < until; packets++)
        init.output(new EncodedAudioChunk({
          type: "key", data,
          timestamp: start! + Math.round(packets * 1024e6 / sampleRate),
          duration: Math.round(1024e6 / sampleRate),
        }), { decoderConfig: { codec: "mp4a.40.2", sampleRate, numberOfChannels, description } });
    };
    const encoder = {
      state: "configured", encodeQueueSize: 0, addEventListener() {}, removeEventListener() {},
      encode(sound: AudioData) {
        if (fails) return init.error(new DOMException("The encoder failed", "EncodingError"));
        start ??= sound.timestamp;
        samples += sound.numberOfFrames;
        emit(Math.floor(samples / 1024));
      },
      async flush() { emit(Math.ceil(samples / 1024)); },
      close() { encoder.state = "closed"; },
    };
    return encoder;
  };
  globalThis.AudioEncoder = new Proxy(Native, {
    // The codec is known only at configure().
    construct: (_, [init]) => {
      let encoder: object = new Native(init as AudioEncoderInit);
      return new Proxy({}, {
        get: (_, key) => {
          if (key === "configure") return (config: AudioEncoderConfig) => {
            if (isAac(config)) encoder = silentAac(init as AudioEncoderInit, config);
            else (encoder as AudioEncoder).configure(config);
          };
          const value = Reflect.get(encoder, key, encoder);
          return typeof value === "function" ? value.bind(encoder) : value;
        },
      });
    },
    get: (target, key) => key === "isConfigSupported"
      ? async (config: AudioEncoderConfig) => isAac(config) ? { supported: true, config } : nativeSupport(config)
      : Reflect.get(target, key),
  });
};

/** A signed-in host in a browser that says it makes AAC, on its own local service. */
async function withAacHost(playwright: PlaywrightWorkerArgs["playwright"], fails: boolean,
  run: (at: { origin: string; page: Page; browser: Browser }) => Promise<void>) {
  const publisher = privateKeyToAccount(generatePrivateKey());
  const server = spawn(process.execPath, ["harness/live-demo.ts"], {
    cwd: repositoryRoot,
    env: { ...process.env, PIRATE_LIVE_OWNER_ADDRESS: publisher.address, PIRATE_LIVE_DEMO_PORT: "0",
      PIRATE_LIVE_SWARM_FIXTURE: "1", PIRATE_LIVE_SWARM_FIXTURE_DELAY_MS: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let browser: Browser | undefined;
  try {
    let origin = "", pin = "";
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith("local TLS public key pin: ")) pin = line.slice("local TLS public key pin: ".length);
      if (line.startsWith("local live demo ready: ")) {
        origin = new URL(line.slice("local live demo ready: ".length)).origin;
        break;
      }
    }
    browser = await playwright.chromium.launch({ executablePath: process.env.PIRATE_LIVE_TEST_CHROME, args: [
      "--use-fake-ui-for-media-stream", `--ignore-certificate-errors-spki-list=${pin}`, "--use-fake-device-for-media-stream",
    ] });
    const host = await browser.newContext({ ignoreHTTPSErrors: true });
    await host.grantPermissions(["camera", "microphone"], { origin });
    await host.addInitScript(silentAacEncoder, { fails });
    const challenge = await host.request.post(origin + "/api/auth/challenge", { headers: { origin }, data: { address: publisher.address } });
    const { id, message } = await challenge.json();
    const login = await host.request.post(origin + "/api/auth/verify", {
      headers: { origin }, data: { id, signature: await publisher.signMessage({ message }) },
    });
    expect(login.ok()).toBe(true);
    await run({ origin, browser, page: await host.newPage() });
  } finally {
    await browser?.close();
    server.kill("SIGTERM");
  }
}
const goLive = async (page: Page, title: string) => {
  const init = page.waitForRequest(request => request.url().endsWith("/file/init.m4s"), { timeout: 30_000 });
  // A failed start sends none, and the test then says so itself.
  init.catch(() => undefined);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByLabel("Live title").fill(title);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const started = page.waitForResponse(response => response.url().includes("/go-live") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Go live", exact: true }).click({ timeout: 20_000 });
  const { broadcast } = await (await started).json() as { broadcast: { postId: string; postPath: string } };
  return { broadcast, sound: async () => {
    const header = (await init).postDataBuffer()!.toString("latin1");
    return ["mp4a", "Opus"].filter(codec => header.includes(codec));
  } };
};

test("a browser that makes AAC broadcasts AAC, and the live and its replay play it", async ({ playwright }) => {
  test.setTimeout(60_000);
  await withAacHost(playwright, false, async ({ origin, browser, page }) => {
    await page.goto(origin);
    const { broadcast, sound } = await goLive(page, "Heard everywhere");
    expect(await sound()).toEqual(["mp4a"]);

    const viewer = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
    // What the player has done so far, so that a failure says which part is missing.
    const playback = () => viewer.evaluate(() => {
      const video = document.querySelector<HTMLVideoElement & { webkitAudioDecodedByteCount: number }>("video");
      return {
        moved: !!video && video.currentTime > 0,
        pictures: (video?.getVideoPlaybackQuality().totalVideoFrames ?? 0) > 0,
        sound: (video?.webkitAudioDecodedByteCount ?? 0) > 0,
        error: video?.error?.message ?? (window as { __pirateLiveMeasurements?: { playbackError?: string } }).__pirateLiveMeasurements?.playbackError,
      };
    });
    const played = { moved: true, pictures: true, sound: true, error: undefined };
    // The post opens to others once its first part can be watched.
    await expect.poll(async () => (await viewer.goto(origin + broadcast.postPath))?.status(), { timeout: 20_000 }).toBe(200);
    await expect.poll(playback, { timeout: 20_000 }).toEqual(played);
    await endLive(page);
    await expect(page.locator("[data-live-ended]")).toBeVisible({ timeout: 20_000 });
    await viewer.reload();
    await expect(viewer.getByLabel("Watch replay")).toBeVisible({ timeout: 15_000 });
    await expect.poll(playback, { timeout: 15_000 }).toEqual(played);
    await writeFile(test.info().outputPath("live-aac.json"), JSON.stringify({ productCommit: gitText(["rev-parse", "HEAD"]), init: "mp4a", live: "played", replay: "played" }));
  });
});

test("after the browser's AAC encoder fails, the next live in the same page uses Opus", async ({ playwright }) => {
  test.setTimeout(60_000);
  await withAacHost(playwright, true, async ({ origin, page }) => {
    await page.goto(origin);
    await goLive(page, "No sound comes out");
    await expect(page.getByRole("heading", { name: "Live stopped" })).toBeVisible({ timeout: 15_000 });
    await endLive(page);
    await expect(page.getByRole("heading", { name: "Live ended" })).toBeVisible({ timeout: 25_000 });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.goto(origin + "/#/community");
    const { sound } = await goLive(page, "Second try");
    expect(await sound()).toEqual(["Opus"]);
    await writeFile(test.info().outputPath("live-aac-retry.json"), JSON.stringify({ productCommit: gitText(["rev-parse", "HEAD"]), first: "encoder failed", second: "Opus" }));
  });
});

// The actual app and community API share a single fixture instance. Three
// isolated cookie jars use a synthetic camera and temporary fixture accounts.
test("Live chat connects host, guest and member across two broadcasts", async ({ playwright }) => {
  test.setTimeout(180_000);
  await withAacHost(playwright, false, async ({ origin, browser, page: host }) => {
    const viewer = async () => (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
    const guest = await viewer(), member = await viewer();
    const screens = [host, guest, member];
    const sends: string[] = [];
    const errors: string[] = [];
    const sessions: string[] = [];
    for (const screen of screens) {
      screen.setDefaultTimeout(10_000);
      screen.on("pageerror", error => errors.push(error.message));
      screen.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/live-chat/") && request.method() === "POST") sends.push(path);
        if (screen === guest && path === "/api/session") sessions.push(path);
      });
    }
    const signIn = async (screen: Page) => {
      const viewerAccount = privateKeyToAccount(generatePrivateKey());
      const challenge = await screen.request.post(origin + "/api/auth/challenge", {
        headers: { origin }, data: { address: viewerAccount.address },
      });
      expect(challenge.ok()).toBe(true);
      const { id, message } = await challenge.json();
      const signed = await screen.request.post(origin + "/api/auth/verify", {
        headers: { origin }, data: { id, signature: await viewerAccount.signMessage({ message }) },
      });
      expect(signed.ok()).toBe(true);
    };
    await signIn(member);

    const button = (screen: Page, name: string) => screen.getByRole("button", { name, exact: true });
    const watch = (screen: Page) => screen.locator("[data-live-watch]");
    const log = (screen: Page) => screen.getByRole("log", { name: "Chat" });
    const field = (screen: Page) => screen.locator('input[name="live-chat"]');
    const video = (screen: Page) => screen.locator("[data-live-watch] video");
    const time = (screen: Page) => video(screen).evaluate((v: HTMLVideoElement) => v.currentTime);
    const playing = async (screen: Page) => {
      const before = await time(screen);
      await expect.poll(() => time(screen), { timeout: 25_000 }).toBeGreaterThan(before + 0.5);
    };
    const send = async (screen: Page, text: string) => {
      await field(screen).fill(text);
      await button(screen, "Send").click();
      await expect(field(screen)).toHaveValue("", { timeout: 10_000 });
    };
    const holdOne = async (screen: Page, url: string) => {
      const blocked = latch(), resume = latch();
      await screen.route(url, async route => {
        blocked.resolve();
        await resume.promise;
        await route.continue();
      }, { times: 1 });
      return { blocked, resume };
    };
    const cover = async (screen: Page, height: number) => screen.evaluate(height => {
      const viewport = window.visualViewport!;
      if (height) Object.defineProperty(viewport, "height", { configurable: true, value: innerHeight - height });
      else Reflect.deleteProperty(viewport, "height");
      viewport.dispatchEvent(new Event("resize"));
    }, height);
    const keyboard = async (screen: Page, text: string) => {
      const size = screen.viewportSize()!;
      const { width, height, inset } = screen === host
        ? { width: 568, height: 320, inset: 180 } : { width: 390, height: 844, inset: 310 };
      await screen.setViewportSize({ width, height });
      // Wait for the overlay input. The desktop panel can still be mounted
      // until the media query change reaches the page.
      const phoneField = screen.locator('div[data-live-chat] input[name="live-chat"]');
      await phoneField.fill(text);
      await expect(button(screen, "Send")).toBeVisible();
      await cover(screen, inset);
      const controls = [phoneField, button(screen, "Send")];
      if (screen === host) controls.push(button(host, "End live"), button(host, "Hide chat"));
      for (const control of controls) {
        await control.click({ trial: true });
        const box = (await control.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(height - inset);
      }
      if (screen === host) {
        await button(host, "End live").click();
        const dialog = host.getByRole("dialog", { name: "End live?" });
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(dialog).toHaveCount(0);
      }
      await cover(screen, 0);
      await screen.setViewportSize(size);
      await expect(screen.locator('section[data-live-chat] input[name="live-chat"]')).toHaveValue(text);
      console.log("live-chat keyboard checked", { width, height, inset });
    };

    // Fail one opening read, then simulate a session established in another
    // tab. The retry must use it without waiting for a slow public response.
    const retry = async () => {
      const before = await video(guest).elementHandle();
      const count = sends.length;
      const community = origin + "/api/public/community";
      await guest.route(community, route => route.abort(), { times: 1 });
      await button(guest, "Sign in to chat").click();
      await expect(button(guest, "Try again")).toBeVisible({ timeout: 10_000 });
      await playing(guest);
      await signIn(guest);
      const { blocked, resume } = await holdOne(guest, community);
      try {
        await button(guest, "Try again").click();
        await expect.poll(() => blocked.done).toBe(true);
        await expect(field(guest)).toHaveValue("");
        await playing(guest);
        expect(await before!.evaluate(node => node === document.querySelector("[data-live-watch] video"))).toBe(true);
        expect(sends).toHaveLength(count);
      } finally {
        resume.resolve();
      }
    };

    // Let the service accept the last message. Deliver its response before
    // or after the explicit End response, with both operations in flight.
    const finish = async (postId: string, first: "send" | "end") => {
      const path = origin + "/api/live-chat/" + postId;
      const endPath = "**/api/live/broadcast/*/end";
      const hold = latch();
      let accepted = 0;
      // Keep interception active until BOTH replies arrive. Expiring the
      // last handler while the other request is held lets Chromium resume it.
      await host.route(path, async route => {
        const response = await route.fetch();
        accepted = response.status();
        await hold.promise;
        await route.fulfill({ response });
      });
      const order: string[] = [];
      const sent = host.waitForResponse(path).then(reply => { order.push("send"); return reply; });
      const ended = host.waitForResponse(endPath).then(reply => { order.push("end"); return reply; });
      const closing = first === "send" ? await holdOne(host, endPath) : undefined;
      // A failed click can end the test before these two waits are reached.
      void sent.catch(() => {});
      void ended.catch(() => {});
      try {
        await field(host).fill("Thanks for watching");
        await button(host, "Send").click();
        await expect.poll(() => accepted).toBe(200);
        console.log("live-chat accepted final send, waiting for", first);
        await endLive(host);
        if (closing) {
          await expect.poll(() => closing.blocked.done).toBe(true);
          hold.resolve();
          await sent;
          closing.resume.resolve();
        }
        expect((await ended).ok()).toBe(true);
      } finally {
        closing?.resume.resolve();
        hold.resolve();
      }
      expect((await sent).ok()).toBe(true);
      await host.unroute(path);
      console.log("live-chat delivery order", order);
      expect(order).toEqual(first === "send" ? ["send", "end"] : ["end", "send"]);
      await expect(host.locator("[data-live-ended]")).toBeVisible({ timeout: 30_000 });
      await expect(log(host)).toHaveCount(0);
      await expect(field(host)).toHaveCount(0);
      return order;
    };
    const rounds: { postId: string; messages: string[]; order: string[]; elapsedMs: number }[] = [];
    await host.goto(origin);
    for (const round of [1, 2]) {
      const started = Date.now();
      console.log("live-chat starting broadcast", round);
      const { broadcast } = await goLive(host, "Live chat round " + round);
      const { postId, postPath } = broadcast;
      expect(rounds.map(r => r.postId)).not.toContain(postId);
      const metadata = origin + "/api/public/live/" + postId;
      const read = async () => {
        const response = await guest.request.get(metadata, { headers: { "x-live-chat": "start" } });
        return response.json() as Promise<{ broadcast?: { state: string }; chat?: { messages: unknown[] } }>;
      };
      await expect.poll(async () => (await read()).chat?.messages, { timeout: 30_000 }).toEqual([]);
      await Promise.all([guest.goto(origin + postPath), member.goto(origin + "/#song-" + postId)]);
      for (const screen of [guest, member])
        await expect(watch(screen)).toHaveAttribute("data-live-broadcast-state", "live", { timeout: 15_000 });
      await Promise.all([playing(guest), playing(member)]);
      console.log("live-chat viewers playing", round);
      await expect(button(guest, "Sign in to chat")).toBeVisible();
      await expect(field(member)).toHaveValue("");
      await expect(field(host)).toHaveValue("");
      await expect(field(guest)).toHaveCount(0);
      expect(sessions).toEqual([]);
      for (const screen of screens) {
        await expect(log(screen)).toHaveCount(1);
        await expect(log(screen).locator("[data-live-chat-message]")).toHaveCount(0);
      }
      const messages = ["Welcome " + round, "We can see you " + round];
      if (round === 1) await keyboard(host, messages[0]);
      await send(host, messages[0]);
      await expect(log(guest).getByText(messages[0], { exact: true })).toBeVisible({ timeout: 10_000 });
      if (round === 1) {
        await keyboard(member, messages[1]);
        // Hold a single metadata read. The picture must keep advancing and the
        // composer must survive a pause and resume without submitting itself.
        const before = await video(member).elementHandle();
        const { blocked, resume } = await holdOne(member, metadata);
        try {
          await field(member).focus();
          await expect.poll(() => blocked.done).toBe(true);
          await playing(member);
          await video(member).evaluate((v: HTMLVideoElement) => v.pause());
          await expect(log(member)).toHaveCount(0);
          await expect(field(member)).toHaveCount(0);
          expect(sends).toHaveLength(1);
        } finally {
          resume.resolve();
        }
        await watch(member).getByRole("button", { name: "Play", exact: true }).click();
        await expect(field(member)).toHaveValue(messages[1]);
        expect(await before!.evaluate(node => node === document.querySelector("[data-live-watch] video"))).toBe(true);
        expect(sends).toHaveLength(1);
        await field(member).press("Enter");
        await expect(field(member)).toHaveValue("");
      } else {
        await send(member, messages[1]);
      }
      for (const screen of screens) {
        await expect(log(screen).locator("bdi")).toHaveText(messages, { timeout: 12_000 });
        const rows = log(screen).locator("[data-live-chat-message]");
        await expect(rows.nth(0).getByText("Host", { exact: true })).toBeVisible();
        await expect(rows.nth(1).getByText("Host", { exact: true })).toHaveCount(0);
      }
      expect(sends.filter(path => path === "/api/live-chat/" + postId)).toHaveLength(2);
      console.log("live-chat three matching timelines", round);
      await Promise.all([playing(guest), playing(member)]);
      if (round === 1) {
        await field(member).fill("Unsent before End");
      } else {
        // A logout in a second tab invalidates the next write even before
        // this tab learns about it. The same player must keep going.
        const { csrf } = await (await member.request.get(origin + "/api/session")).json();
        const logout = await member.request.post(origin + "/api/logout", {
          headers: { origin, "x-csrf-token": csrf }, data: {},
        });
        expect(logout.ok()).toBe(true);
        const denied = member.waitForResponse(origin + "/api/live-chat/" + postId);
        await field(member).fill("Already signed out");
        await button(member, "Send").click();
        expect((await denied).status()).toBe(401);
        await expect(button(member, "Sign in to chat")).toBeVisible();
        await playing(member);
        console.log("live-chat signed-out write refused");
        await retry();
        console.log("live-chat guest retry completed");
        await expect(log(host).locator("bdi")).toHaveText(messages);
        expect((await read()).chat?.messages).toHaveLength(2);
      }
      const order = await finish(postId, round === 1 ? "send" : "end");
      for (const screen of [guest, member]) {
        await expect(watch(screen)).toHaveAttribute("data-live-broadcast-state", "ended", { timeout: 15_000 });
        await expect(log(screen)).toHaveCount(0);
        await expect(field(screen)).toHaveCount(0);
      }
      const ended = await read();
      expect(ended.broadcast?.state).toBe("ended");
      expect(ended.chat).toBeUndefined();
      rounds.push({ postId, messages, order, elapsedMs: Date.now() - started });
      console.log("live-chat broadcast ended", round, Date.now() - started);
      if (round === 1) {
        await guest.reload();
        await expect(guest.getByLabel("Watch replay")).toBeVisible({ timeout: 15_000 });
        await playing(guest);
        await expect(log(guest)).toHaveCount(0);
        await expect(button(guest, "Sign in to chat")).toHaveCount(0);
        await button(host, "Close live setup").click();
        await host.goto(origin + "/#/community");
      }
    }
    expect(sends).toHaveLength(7);
    expect(sessions.length).toBeGreaterThanOrEqual(2);
    expect(errors).toEqual([]);
    console.log("live-chat-rounds " + JSON.stringify({ rounds, attempts: sends.length, sessionReads: sessions.length }));
    await test.info().attach("live-chat-rounds", {
      body: JSON.stringify({ commit: gitText(["rev-parse", "HEAD"]), rounds, sends, sessions, errors }),
      contentType: "application/json",
    });
  });
});
