import { expect, test, type Browser } from "@playwright/test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const physicalDevices = process.env.PIRATE_LIVE_TEST_DEVICES === "physical";
const realSwarm = !!process.env.PIRATE_LIVE_REAL_SWARM;
const fixtureUploadDelayMs = Number(process.env.PIRATE_LIVE_SWARM_FIXTURE_DELAY_MS ?? 0);
test("owner broadcasts through the local community service and the public feed link becomes a seekable replay", async ({ playwright }) => {
  test.setTimeout(Number(process.env.PIRATE_LIVE_TEST_TIMEOUT_MS ?? 90_000));
  const publisher = privateKeyToAccount(generatePrivateKey());
  const server = spawn(process.execPath, ["harness/live-demo.ts"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: { ...process.env, PIRATE_LIVE_OWNER_ADDRESS: publisher.address, PIRATE_LIVE_DEMO_PORT: "0", ...(process.env.PIRATE_LIVE_REAL_SWARM ? {} : { PIRATE_LIVE_SWARM_FIXTURE: "1" }) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser: Browser | undefined;
  let journalTimer: ReturnType<typeof setInterval> | undefined, probeTimer: ReturnType<typeof setInterval> | undefined;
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
      reference?: string; feedIndex?: string; payloadSha256?: string; playlist?: { highestContiguousMediaSegment: number; closing: boolean };
    };
    type Journal = { gatewayUrl: string; feedOwner: string; feedTopic: string; events: JournalEvent[] };
    const journalSamples: Array<Record<string, unknown>> = [];
    const gatewayObservations: Array<Record<string, unknown>> = [];
    Object.assign(artifact, { journalSamples, gatewayObservations });
    const observedGatewayReferences = new Set<string>(), gatewayInFlight = new Set<string>();
    const gatewayProbePromises: Promise<void>[] = [];
    const fetchJournal = async (): Promise<Journal | null> => {
      if (!broadcastId) return null;
      const response = await host.request.get(origin + `/api/live/broadcast/${broadcastId}/journal`).catch(() => null);
      return response?.ok() ? await response.json() as Journal : null;
    };
    const sampleJournal = async (label: string) => {
      const journal = await fetchJournal();
      if (!journal) return;
      const inventory = journal.events.filter(row => row.kind === "media" && row.path.startsWith("segment-") && ["pending", "uploading"].includes(row.status)).length;
      journalSamples.push({ label, atMs: Date.now(), pendingOrUploadingMediaSegments: inventory, journal });
    };
    const probeGatewayReferences = async () => {
      const journal = await fetchJournal();
      if (!journal) return;
      for (const row of journal.events) {
        if (row.kind !== "media" || row.status !== "confirmed" || !row.reference) continue;
        if (observedGatewayReferences.has(row.reference) || gatewayInFlight.has(row.reference)) continue;
        gatewayInFlight.add(row.reference);
        const reference = row.reference, path = row.path, firstProbeAtMs = Date.now();
        gatewayProbePromises.push((async () => {
          try {
            const response = await host.request.get(`${journal.gatewayUrl.replace(/\/+$/, "")}/bzz/${reference}/`, { timeout: 5_000 });
            if (!response.ok()) return;
            const body = await response.body();
            if (!observedGatewayReferences.has(reference)) {
              observedGatewayReferences.add(reference);
              gatewayObservations.push({
                path, reference, firstProbeAtMs, firstSuccessfulAtMs: Date.now(), byteLength: body.byteLength,
                sha256: createHash("sha256").update(body).digest("hex"),
              });
            }
          } catch {
            // A later sample retries; absence stays explicit in the final receipt.
          } finally {
            gatewayInFlight.delete(reference);
          }
        })());
      }
    };
    page.setDefaultTimeout(12_000);
    viewer.setDefaultTimeout(12_000);
    const title = "Local community broadcast";
    const challenge = await host.request.post(origin + "/api/auth/challenge", {
      headers: { origin }, data: { address: publisher.address },
    });
    Object.assign(artifact, { challengeStatus: challenge.status() });
    expect(challenge.ok()).toBe(true);
    const { id, message } = await challenge.json();
    const login = await host.request.post(origin + "/api/auth/verify", {
      headers: { origin }, data: { id, signature: await publisher.signMessage({ message }) },
    });
    expect(login.ok()).toBe(true);
    await page.goto(origin);
    await page.getByRole("button", { name: "Post", exact: true }).click();
    await page.getByRole("button", { name: "Live", exact: true }).click();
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
    await page.getByLabel("Live title").fill(title);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const goLiveResponsePromise = page.waitForResponse(response => response.url().includes("/go-live") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Go live", exact: true }).click({ timeout: 20_000 });
    const goLiveBody = await (await goLiveResponsePromise).json() as { broadcast: { id: string } };
    broadcastId = goLiveBody.broadcast.id;
    journalTimer = setInterval(() => void sampleJournal("interval"), 1_000);
    probeTimer = setInterval(() => void probeGatewayReferences(), 500);
    await expect(page.locator("[data-live-broadcasting]")).toBeVisible();
    const goLiveAtMs = Date.now();
    await samplePublication("go-live");
    await page.getByRole("button", { name: "Copy post link" }).click();
    const postUrl = await page.evaluate(() => navigator.clipboard.readText());
    expect(new URL(postUrl).origin).toBe(origin);
    expect(new URL(postUrl).pathname).toMatch(/^\/posts\/[a-z0-9-]+\/$/);
    Object.assign(artifact, {
      origin, postUrl, capture, captureDevices: physicalDevices ? "physical" : "Chromium test devices",
      funding: "local fixture",
      storage: realSwarm ? "real Swarm node plus independent public API gateway" : "local D1/R2 publication journal plus explicit local Swarm API fixture",
      swarm: realSwarm ? {
        nodeUrl: process.env.LIVE_SWARM_NODE_URL,
        gatewayUrl: process.env.LIVE_SWARM_GATEWAY_URL,
        postageBatchId: process.env.LIVE_SWARM_POSTAGE_BATCH_ID,
      } : undefined,
      signIn: "signed SIWE fixture wallet",
      transportSelection: "normal community owner runtime",
    });
    await viewer.goto(origin);
    const card = viewer.getByRole("link", { name: "Live " + title, exact: true });
    await expect(card).toBeVisible();
    expect(new URL((await card.getAttribute("href"))!, origin).href).toBe(postUrl);
    await card.click();
    const viewerRequests: string[] = [];
    viewer.on("request", req => { try { viewerRequests.push(new URL(req.url()).href); } catch { /* blob and data object URLs are not gateway media */ } });
    const watch = viewer.locator("[data-live-watch]");
    await expect(watch).toHaveAttribute("data-live-broadcast-state", "live");
    await expect(viewer.getByRole("button", { name: "Sign in" })).toHaveCount(0);
    const video = viewer.locator("video");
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
    const endResponsePromise = page.waitForResponse(response => response.url().includes("/end") && response.request().method() === "POST");
    const endClickAtMs = Date.now();
    await page.getByRole("button", { name: "End live", exact: true }).click();
    const endResponse = await endResponsePromise;
    const endBody = await endResponse.json() as { broadcast: { endedAtMs?: number; publication?: unknown } };
    const endResponseAtMs = Date.now();
    endPublication = endBody.broadcast.publication;
    await expect(page.locator("[data-live-ended]")).toBeVisible({ timeout: Number(process.env.PIRATE_LIVE_END_TIMEOUT_MS ?? (fixtureUploadDelayMs > 0 ? 60_000 : 15_000)) });
    expect(endPublication).toMatchObject({ mode: "swarm", failedFiles: 0 });
    Object.assign(artifact, { endPublication, endClickAtMs, endResponseAtMs, terminalWriteAtMs: endBody.broadcast.endedAtMs ?? null });
    await expect(watch).toHaveAttribute("data-live-broadcast-state", "ended", { timeout: Number(process.env.PIRATE_LIVE_VIEWER_END_TIMEOUT_MS ?? 8_000) });
    expect(await playbackElement!.evaluate(node => node === document.querySelector("video"))).toBe(true);
    expect(viewer.url()).toBe(postUrl);
    const feed = await (await guest.request.get(origin + "/api/feed")).json();
    const post = feed.livePosts.find((row: { title: string }) => row.title === title);
    expect(post).toMatchObject({ postUrl: new URL(postUrl).pathname, state: "ended" });
    const playlist = await guest.request.get(origin + "/api/public/live/" + post.postId + "/live.m3u8");
    const finalPlaylistText = await playlist.text();
    expect(finalPlaylistText).toContain("#EXT-X-ENDLIST");
    if (journalTimer) clearInterval(journalTimer);
    if (probeTimer) clearInterval(probeTimer);
    await sampleJournal("after-end");
    await probeGatewayReferences();
    await Promise.allSettled(gatewayProbePromises);
    await expect.poll(async () => {
      await probeGatewayReferences();
      await Promise.allSettled(gatewayProbePromises);
      const journal = await fetchJournal();
      if (!journal) return -1;
      return journal.events.filter(row =>
        row.kind === "media" && row.reference && !observedGatewayReferences.has(row.reference)).length;
    }, { timeout: Number(process.env.PIRATE_LIVE_GATEWAY_PROBE_TIMEOUT_MS ?? 10_000), intervals: [500] }).toBe(0);
    const finalJournal = await fetchJournal();
    if (!finalJournal) throw new Error("live_publication_journal_unavailable");
    const mediaRows = finalJournal.events.filter(row => row.kind === "media" && row.reference);
    const journalReferences = new Set(mediaRows.map(row => row.reference));
    const playlistReferences = [...finalPlaylistText.matchAll(/\/bzz\/([0-9a-f]{64})\//g)].map(match => match[1]);
    const closingPlaylist = finalJournal.events.filter(row => row.kind === "playlist" && row.playlist?.closing).at(-1);
    const independentPublicVerification: Record<string, unknown> = { feedObserved: false };
    if (closingPlaylist?.payloadSha256) {
      const feedResponse = await host.request.get(
        `${finalJournal.gatewayUrl.replace(/\/+$/, "")}/feeds/${finalJournal.feedOwner}/${finalJournal.feedTopic}/`,
        { timeout: 10_000 },
      ).catch(() => null);
      independentPublicVerification.feedStatus = feedResponse?.status() ?? null;
      if (feedResponse?.ok()) {
        const payload = await feedResponse.body();
        const payloadSha256 = createHash("sha256").update(payload).digest("hex");
        let resolved = payload, playlistReference: string | undefined;
        try {
          const decoded = JSON.parse(new TextDecoder().decode(payload)) as { schema?: string; reference?: string };
          if (decoded.schema === "pirate.live-playlist-reference/1" && decoded.reference) {
            playlistReference = decoded.reference;
            const playlistResponse = await host.request.get(`${finalJournal.gatewayUrl.replace(/\/+$/, "")}/bzz/${playlistReference}/`, { timeout: 10_000 });
            if (playlistResponse.ok()) resolved = await playlistResponse.body();
          }
        } catch {
          // Short playlists are carried directly as feed payloads.
        }
        Object.assign(independentPublicVerification, {
          feedObserved: true,
          feedIndex: closingPlaylist.feedIndex,
          payloadSha256,
          payloadMatchesIntent: payloadSha256 === closingPlaylist.payloadSha256,
          ...(playlistReference ? { playlistReference } : {}),
          resolvedPlaylistMatchesServiceRead: new TextDecoder().decode(resolved) === finalPlaylistText,
        });
      }
    }
    const mediaReceipts = mediaRows.map(row => ({
      ...row,
      gateway: gatewayObservations.find(observation => observation.reference === row.reference) ?? { unobserved: true },
    }));
    const receiptVerificationCompletedAtMs = Date.now();
    Object.assign(artifact, { journalSamples, finalJournal, mediaReceipts, playlistReferences, independentPublicVerification, receiptVerificationCompletedAtMs });
    expect(independentPublicVerification).toMatchObject({ feedObserved: true, payloadMatchesIntent: true, resolvedPlaylistMatchesServiceRead: true });
    expect(playlistReferences.length).toBeGreaterThan(0);
    expect(playlistReferences.every(reference => journalReferences.has(reference))).toBe(true);
    expect(mediaReceipts.every(row => !(row.gateway as { unobserved?: boolean }).unobserved)).toBe(true);

    const later = await guest.newPage();
    const requests: string[] = [];
    later.on("request", req => requests.push(new URL(req.url()).pathname));
    const replayOpenStartedAtMs = Date.now();
    await later.goto(postUrl);
    const replay = later.locator("video");
    await expect.poll(() => replay.evaluate((node: HTMLVideoElement) => node.getVideoPlaybackQuality().totalVideoFrames), { timeout: Number(process.env.PIRATE_LIVE_REPLAY_TIMEOUT_MS ?? 5_000) }).toBeGreaterThan(0);
    const replayFirstFrameAtMs = Date.now();
    await expect.poll(() => replay.evaluate(node => {
      const duration = (node as HTMLVideoElement).duration;
      return Number.isFinite(duration) ? duration : 0;
    }), { timeout: Number(process.env.PIRATE_LIVE_REPLAY_TIMEOUT_MS ?? 5_000) }).toBeGreaterThan(requestedLiveSeconds);
    const seek = await replay.evaluate(async (node: HTMLVideoElement) => {
      node.pause();
      const from = node.currentTime;
      const target = from < node.duration / 2 ? node.duration * 0.7 : node.duration * 0.25;
      const seeked = new Promise<void>(resolve => node.addEventListener("seeked", () => resolve(), { once: true }));
      node.currentTime = target;
      await seeked;
      return { from, target, landed: node.currentTime, duration: node.duration };
    });
    expect(Math.abs(seek.from - seek.target)).toBeGreaterThan(1);
    expect(seek.landed).toBeCloseTo(seek.target, 1);
    await replay.evaluate((node: HTMLVideoElement) => node.play());
    await expect.poll(() => replay.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(seek.landed + 0.25);
    expect(requests).not.toContain("/api/feed");
    expect(await guest.cookies()).toHaveLength(0);
    Object.assign(artifact, {
      origin, postUrl, captureDevices: physicalDevices ? "physical" : "Chromium test devices",
      funding: "local fixture",
      storage: realSwarm ? "real Swarm node plus independent public API gateway" : "local D1/R2 publication journal plus explicit local Swarm API fixture",
      swarm: realSwarm ? {
        nodeUrl: process.env.LIVE_SWARM_NODE_URL,
        gatewayUrl: process.env.LIVE_SWARM_GATEWAY_URL,
        postageBatchId: process.env.LIVE_SWARM_POSTAGE_BATCH_ID,
      } : undefined,
      signIn: "signed SIWE fixture wallet",
      capture, decoded, requestedLiveSeconds, broadcastWallClockMs: Date.now() - goLiveAtMs,
      timeBeforeEnd, liveMeasurements, livePublication, publicationSamples, endPublication,
      transportSelection: "normal community owner runtime", viewerRequests, seek,
      journalSamples, finalJournal, mediaReceipts, playlistReferences, receiptVerificationCompletedAtMs,
      replayOpenStartedAtMs, replayFirstFrameAtMs,
      replayOpenToFirstFrameMs: replayFirstFrameAtMs - replayOpenStartedAtMs,
      endClickToVerifiedReplayFirstFrameMs: replayFirstFrameAtMs - endClickAtMs,
      terminalWriteToVerifiedReplayFirstFrameMs: endBody.broadcast.endedAtMs ? replayFirstFrameAtMs - endBody.broadcast.endedAtMs : null,
      replayOpenedWithoutFeed: true, finalState: post.state, serverErrors,
    });
    await writeFile(test.info().outputPath("live-service-journey.json"), JSON.stringify(artifact, null, 2));
    artifactWritten = true;
    await Promise.all([host.close(), guest.close()]);
  } finally {
    if (journalTimer) clearInterval(journalTimer);
    if (probeTimer) clearInterval(probeTimer);
    if (!artifactWritten && (Object.keys(artifact).length || serverErrors.length))
      await writeFile(test.info().outputPath("live-service-journey.json"), JSON.stringify({ ...artifact, incomplete: true, serverErrors }, null, 2));
    await browser?.close();
    server.kill("SIGTERM");
  }
});
