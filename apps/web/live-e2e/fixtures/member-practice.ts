import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { chromium, expect, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { fixtureInstrumentalWav } from "../../karaoke-e2e/fixture.ts";
import { fixtureOwner } from "../account-fixture.ts";
import { catalogPostId as postId, ownerAuthorId as authorId, policy } from "../community-fixture.ts";
import { openingAnswer } from "../capabilities-fixture.ts";
import { danceCaptureV2Fixture } from "../../../../test/fixtures/dance-capture-v2.ts";
import { hashJson } from "../../../../packages/community/common.ts";
import type { DanceCataloguePage } from "../../../../packages/dance/production.ts";
import { clip } from "./member-actions.ts";

const hex = (digit: string, n = 64) => "0x" + digit.repeat(n);
const address = hex("2", 40), authority = hex("8"), token = "b".repeat(64);
const ticketId = hex("a"), proof = "e".repeat(64);
const accountId = "11111111-1111-4111-8111-111111111111";
const line = { lineId: hex("4"), ordinal: 1, text: "Across the water", startMs: 0, endMs: 1400, words: [] };

// Chromium loads AudioWorklets outside Playwright routes. Serve only the
// packed scripts over isolated loopback TLS so the real script-src applies.
export async function withWorklet(site: string, host: string, run: (page: Page) => Promise<void>) {
  const pem = execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-subj", "/CN=localhost", "-days", "1", "-keyout", "-", "-out", "-",
  ], { stdio: ["ignore", "pipe", "ignore"] });
  const name = new URL(host).hostname;
  const local = createServer({ key: pem, cert: pem }, async (req, res) => {
    const file = req.url ?? "";
    const bytes = req.headers.host === name && /^\/app\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(file)
      && await readFile(join(site, file)).catch(() => null);
    if (!bytes) return void res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": "text/javascript" }).end(bytes);
  });
  await new Promise<void>((resolve, reject) => {
    local.once("error", reject);
    local.listen(0, "127.0.0.1", resolve);
  });
  try {
    const { port } = local.address() as { port: number };
    const browser = await chromium.launch({ args: [
      "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--no-proxy-server",
      "--host-resolver-rules=MAP " + name + " 127.0.0.1:" + port + ", MAP * ~NOTFOUND",
    ] });
    try {
      await run(await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 },
        serviceWorkers: "block", ignoreHTTPSErrors: true }));
    } finally { await browser.close(); }
  } finally {
    local.closeAllConnections();
    local.close();
  }
}

export async function practice(page: Page, host: string, origin: string, canonicalOrigin: string,
  communityId: string, activity: "study" | "sing" | "missing" | "dance") {
  page.setDefaultTimeout(12000);
  const movie = activity === "dance" ? await clip(page, host) : null;
  const audio = fixtureInstrumentalWav(12000);
  const scope = JSON.stringify([host, communityId, canonicalOrigin, 2, authority]);
  await page.addInitScript(({ scope, token }) => {
    sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({ scope, until: Date.now() + 3600000 }));
    sessionStorage.setItem("pirate.named-member.token", token);
  }, { scope, token });
  const song = { chainId: 6343, postsContract: hex("1", 40), postId, communityId, lyricRevision: 1 };
  const lessonId = randomUUID(), attemptId = randomUUID();
  const lesson = {
    schema: "pirate.study.lesson/1", kind: "say-it-back", lessonId, song, status: "active",
    current: { line: { ...song, lineId: line.lineId, lineVersion: 1, text: line.text, language: "en",
      manifestDigest: hex("5") }, presentationNumber: 1, takeNumber: 1, attempt: null },
    startedAt: Date.now(), expiresAt: Date.now() + 3600000, completedAt: null, completionReason: null, lastAttempt: null,
    progress: { total: 1, resolved: 0, mastered: 0, presentations: 0, presentationCap: 3, firstPassGraded: 0, firstPassCorrect: 0 },
    qualification: "not_evaluated",
  };
  const completed = { ...lesson, status: "completed", current: null, completedAt: Date.now(), completionReason: "all_resolved",
    progress: { ...lesson.progress, resolved: 1, mastered: 1, presentations: 1, firstPassGraded: 1, firstPassCorrect: 1 } };
  const attempt = { attemptId, line: lesson.current.line, lesson: { lessonId, presentationNumber: 1, takeNumber: 1 } };
  const ticket = { ticket: { body: { ticketId } }, socketUrl: canonicalOrigin.replace("https:", "wss:") + "/attempt", proof };
  const counts = { lessons: 0, answers: 0, tickets: 0, sockets: 0, frames: 0, scores: 0, finishes: 0, captures: 0, guides: 0, clips: 0 };
  const { privateCapture, publicityPolicyHash } = danceCaptureV2Fixture();
  const { captureHash: _, consent: ignored, ...base } = privateCapture;
  const now = Date.now(), referenceId = randomUUID();
  const audioSha256 = "0x" + createHash("sha256").update(audio).digest("hex");
  const pages: { songKey: string; first: DanceCataloguePage; second: DanceCataloguePage } | null =
    activity === "dance" ? JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { memberDancePages } from "../../test/fixtures/member-dance-pages.ts";
      console.log(JSON.stringify(await memberDancePages(process.argv[1], process.argv[2])));
    `, communityId, audioSha256], { encoding: "utf8" })) : null;
  const catalogueQueries: string[] = [];
  const snapshot = { ...base, communityId, learner: { accountId, wallet: address }, offer: null,
    songKey: pages?.songKey ?? base.songKey, termsHash: pages?.first.consent.termsHash ?? base.termsHash,
    audioSha256, reservedAtMs: now, expiresAtMs: now + 300000 };
  const captureHash = hashJson({ schema: "pirate.dance-private-capture/2", capture: snapshot });
  const target = { communityId, songKey: snapshot.songKey, songRevision: snapshot.songRevision, audioSha256: snapshot.audioSha256,
    reference: { id: base.reference.id, revision: base.reference.revision }, offerId: null };
  const consent = { version: "fixture-consent-v5", termsHash: snapshot.termsHash, publicityPolicyHash,
    text: "Perform the selected dance.", admission: "admitted" };
  let capture: object | undefined;
  const id = randomUUID(), received: Buffer[] = [];
  let recordingSha256 = "", uploaded = false;
  const status = () => ({
    id, purpose: "private-review", expiresAt: snapshot.expiresAtMs, canRetry: false,
    state: uploaded ? "ready" : "uploading",
    ...(uploaded && { ready: {
      id, version: "pirate.community-media/1", revision: 1, purpose: "private-review", accountId, communityId,
      recordingSha256, audioSha256: target.audioSha256.slice(2), songKey: target.songKey, songRevision: target.songRevision,
      startSample: snapshot.startSample, durationSamples: snapshot.durationSamples, mediaPolicyVersion: snapshot.mediaPolicyVersion,
      readyAt: Date.now(), expiresAt: snapshot.expiresAtMs, rendition: { durationMs: 6000, width: 360, height: 640,
        videoCodec: "h264", audioCodec: "aac", bytes: movie!.length, sha256: createHash("sha256").update(movie!).digest("hex") },
    }, playbackUrl: "/api/media/" + id + "/playback" }),
  });
  const audioPath = "/api/public/posts/" + postId + "/audio", playback = "/api/media/" + referenceId + "/playback";
  await page.routeWebSocket(/\/attempt\?/, socket => {
    counts.sockets++;
    expect(socket.url()).toBe(origin.replace("https:", "wss:") + "/attempt?ticketId=" + ticketId + "&proof=" + proof);
    socket.onMessage(message => {
      if (typeof message === "string") {
        if (JSON.parse(message).type === "finish") counts.finishes++;
        return;
      }
      if (++counts.frames === 8) {
        counts.scores++;
        socket.send(JSON.stringify({ type: "line_scores", latestLineId: line.lineId,
          lineScores: [{ lineId: line.lineId, scoredLineIndex: 0, score: 0.82, uncertain: false }] }));
      }
    });
    socket.send(JSON.stringify({ type: "ready", attemptId, resumed: false }));
  });
  await page.route(origin + "/**", async route => {
    const req = route.request(), h = await req.allHeaders(), { pathname: path, search } = new URL(req.url());
    const headers = { "access-control-allow-origin": host, "cache-control": "no-store" };
    const json = (json: object | null, status = 200) => route.fulfill({ json, headers, status });
    expect(h.cookie || h.referer || h["x-csrf-token"]).toBeFalsy();
    expect(h.origin).toBe(host);
    if (!path.startsWith("/api/named/")) {
      expect(h.authorization).toBeUndefined();
      if (path === "/.well-known/pirate-client.json") return json({ schema: "pirate.community-client-config/1",
        communityId, canonicalOrigin, memberAccess: { authority, generation: 2, origins: [host] } });
      if (path.startsWith("/api/capabilities")) {
        const full = { schema: "pirate.community-capabilities/1", signIn: true, membership: false, policyVersion: policy,
          study: true, studyRuntime: "private-v5", learningServiceMode: "internal", creatorConnection: false, upload: false,
          publication: false, dance: { version: "pirate.dance-capability/2", communityId, captureProfile: "private-v2",
            media: { version: "pirate.community-media/1", purpose: "private-review", policyVersion: "pirate.dance-private/1",
              maximumBytes: 32 * 1024 * 1024 } } };
        return json(path.endsWith("/opening") ? openingAnswer(full) : full);
      }
      if (path === "/api/feed") return json({ schema: "pirate.community-feed/1", communityId, posts: [{
        manifest: { schema: "pirate.community-post/3", postId, authorId, title: "Night crossing", language: "en", rating: "general" },
        lyricsText: line.text, audioUrl: audioPath, postUrl: "/#song-" + postId, transactionHash: hex("5"),
        ...(activity === "study" && { practice: { chainId: song.chainId, postsContract: song.postsContract } }),
      }] });
      if (activity === "study" && path === "/api/public/posts/" + postId + "/engagement") return json({
        communityId, postId, viewer: null, participation: true, score: 0, viewerVote: null, voteVersion: 0,
        comments: [], commentCount: 0, nextCursor: null });
      if (path === "/api/public/authors") return json({ schema: "pirate.community-profile-list/1", communityId, profiles: [] });
      if (path === "/api/public/posts/" + postId + "/karaoke") return json({ lines: [line], segments: [] });
      if (path === audioPath) {
        counts.guides++;
        return route.fulfill({ body: audio, contentType: "audio/wav", headers });
      }
      return route.fallback();
    }
    expect(h.authorization).toBe("Bearer " + token);
    if (path === "/api/named/session") return json({ authenticated: true, communityId, generation: 2, csrf: "",
      expiresInMs: 3600000, expiresAt: Date.now() + 3600000, mossAddress: address, authorId,
      publisher: false, publicResults: "unavailable", creator: null, pendingConnection: null });
    const action = path.replace(/^\/api\/named\/actions\//, "");
    if (action === "profile/owner") return json(fixtureOwner(communityId, accountId, authorId));
    console.log("practice request", req.method(), action);
    if (action.startsWith("study/")) expect(h["x-study-account"]).toBe(address);
    if (action === "study/lessons/" + lessonId + "/streak") return json(counts.answers
      ? { kind: "earned", lessonId, postId, current: 3, today: 2, week: [true, true, true, false, false, false, false] } : { kind: "none" });
    if (action === "posts/" + postId + "/leaderboard") {
      expect(req.method()).toBe("GET");
      const own = { rank: 1, current: 3, handle: "crew.pirate" };
      return json({ kind: "ready", rows: [own, { rank: 2, current: 1, handle: "port.pirate" }],
        viewer: { ...own, best: 3, days: 4, week: [true, true, true, false, false, false, false] } });
    }
    if (activity === "study" && action === "posts/" + postId + "/engagement") return json({
      communityId, postId, viewer: { authorId, access: "verify" }, score: 0, viewerVote: null, voteVersion: 0 });
    if (action === "study/song") return json(song);
    if (action === "study/lessons" && req.method() === "POST") {
      counts.lessons++;
      expect(req.postDataJSON()).toMatchObject({ song, resume: true, publication: { kind: "private" } });
      return route.fulfill({ json: lesson, headers: { ...headers, "x-study-lesson": "open", "access-control-expose-headers": "x-study-lesson" } });
    }
    if (action === "study/lessons/" + lessonId + "/attempts") return json({ lesson, attempt: { ...attempt, state: "ready" } });
    if (action === "study/lessons/" + lessonId + "/attempts/" + attemptId + "/audio") {
      expect(req.method()).toBe("PUT");
      expect(req.postDataBuffer()!.length).toBeGreaterThan(100);
      expect(Number(h["x-study-duration-ms"])).toBeGreaterThan(900);
      counts.answers++;
      return json({ attempt: { ...attempt, state: "assessed", grade: { correct: true, heardTranscript: line.text, matchKind: "exact" } },
        lesson: completed });
    }
    if (action === "study/lessons/" + lessonId) return json(counts.answers ? completed : lesson);
    if (action === "study/lessons/" + lessonId + "/publication") return json({ state: "private" });
    if (action === "karaoke/posts/" + postId + "/instrumental")
      return activity === "missing" ? json({ error: "public_song_not_found" }, 404)
        : route.fulfill({ contentType: "audio/mpeg", body: fixtureInstrumentalWav(4000), headers });
    if (action === "karaoke/tickets/" + ticketId + "/streak") {
      expect(h["x-study-account"]).toBe(address);
      expect([counts.scores, counts.finishes]).toEqual([1, 1]);
      return json({ kind: "earned", ticketId, postId, current: 3, today: 2, week: [true, true, true, false, false, false, false] });
    }
    if (action === "karaoke/tickets") {
      expect(req.postDataJSON()).toEqual({ postId });
      counts.tickets++;
      // The service saved the ticket, then its answer was lost.
      return route.abort("connectionreset");
    }
    if (action === "karaoke/attempt" && search === "?postId=" + postId) {
      expect(h["x-study-account"]).toBe(address);
      if (counts.scores && counts.finishes) return json({ state: "finished", record: { consented: false, consent: null, publication: null },
        result: { body: { ticketId, status: "completed", summary: { scoreBps: 8200 }, lines: [], unmeasuredCount: 0,
          presentation: { finalScore: 0.82, lyricsScore: 0.88, timingScore: null, timingTrend: "on_time",
            scoredLineCount: 1, uncertainLineCount: 0, bestCombo: 1 } } } });
      return json(counts.tickets ? { ...ticket, state: "open", elapsedMs: null } : { state: "none" });
    }
    if (action.startsWith("dance/")) expect(h["x-dance-account"]).toBe(accountId);
    if (action === "media" && req.method() === "POST") {
      expect(h["x-dance-account"]).toBe(accountId);
      expect(h["x-dance-capture-id"]).toBe(snapshot.captureId);
      expect(h["x-dance-capture-hash"]).toBe(captureHash);
      expect(req.postDataJSON()).toMatchObject({ purpose: "private-review", publicConsent: false });
      recordingSha256 = req.postDataJSON().recordingSha256;
      return json(status(), 201);
    }
    if (action === "media/" + id + "/upload") {
      expect(h["x-dance-account"]).toBe(accountId);
      const [, offset, total] = h["x-pirate-upload"]!.split(" ");
      expect(Number(offset)).toBe(Buffer.concat(received).length);
      received.push(req.postDataBuffer()!);
      const file = Buffer.concat(received);
      if (file.length < Number(total)) return route.fulfill({ status: 204, headers });
      expect(createHash("sha256").update(file).digest("hex")).toBe(recordingSha256);
      uploaded = true;
      return json(status());
    }
    if (action === "media/" + id) return json(status());
    if (action === "dance/catalogue" && pages) {
      catalogueQueries.push(search);
      const first = "?songKey=" + target.songKey;
      if (search === first) return json(pages.first);
      expect(search).toBe(first + "&cursor=" + encodeURIComponent(pages.first.cursor!));
      return json(pages.second);
    }
    if (action === "dance/latest") return json(null);
    if (action === "dance/reference") {
      expect(JSON.parse(new URLSearchParams(search).get("target")!)).toEqual(target);
      return json({ target, url: canonicalOrigin + playback, expiresAt: now + 90000, renewAt: now + 60000 });
    }
    if (action === playback.slice(5) && movie) {
      counts.clips++;
      return route.fulfill({ body: movie, contentType: "video/mp4", headers });
    }
    if (action === "dance/captures") {
      counts.captures++;
      const body = req.postDataJSON();
      expect(body).toMatchObject({ target, publication: { kind: "private" }, consent: {
        accepted: true, version: consent.version, termsHash: consent.termsHash, publicityPolicyHash,
      } });
      capture = { ...snapshot, captureHash, consent: { ...consent, text: undefined, admission: undefined, accepted: true,
        receiptId: body.commandId, accountId, captureId: snapshot.captureId, captureHash, acceptedAtMs: now + 1 } };
      return json(capture);
    }
    if (action === "dance/captures/" + snapshot.captureId + "/access") return json({ version: "pirate.dance-capture-access/2", capture });
    if (action === "dance/captures/" + snapshot.captureId + "/guide") return json({ ...target,
      access: "public", playback_url: canonicalOrigin + audioPath });
    return route.fallback();
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  page.on("pageerror", error => console.error(error.message));
  page.on("console", message => {
    if (message.type() === "error") console.error("practice browser", message.text().slice(0, 250));
  });
  try {
    if (activity === "dance") {
      await page.goto(host + "/dance/" + communityId + "/songs/" + target.songKey);
      const choices = page.locator('[data-dance-song="ready"] button[aria-label^="Open Dance"]');
      const labels = () => choices.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label")));
      await expect(choices).toHaveCount(20);
      const first = await labels();
      await button("More dances").click();
      await expect(choices).toHaveCount(21);
      expect(await labels()).toEqual([...first, "Open Dance 21 · 6 s"]);
      await expect(button("More dances")).toHaveCount(0);
      expect(catalogueQueries).toHaveLength(2);
      console.log("Dance catalogue", pages!.first.cursor!.length, "cursor characters, 20 + 1 choices");
      await button("Open Dance 21 · 6 s").click();
      await expect(page.locator("video[src^='blob:']").first()).toBeVisible();
      await expect.poll(() => page.locator("video[src^='blob:']").first().evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(1);
      await button("Play video").click();
      await expect.poll(() => page.locator("video[src^='blob:']").first().evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.1);
      await button("Do this dance").click();
      // An admitted private dance reserves directly on this tap.
      await expect(page.locator('[data-dance-recorder="camera"]')).toBeVisible({ timeout: 20000 });
      expect(counts.captures).toBe(1);
      await expect.poll(() => page.locator('video[aria-label="Camera preview"]').evaluate((v: HTMLVideoElement) =>
        !!v.srcObject && v.videoWidth > 0 && v.readyState >= 2), { timeout: 15000 }).toBe(true);
      await page.locator('button[aria-label="Record"]').click({ timeout: 20000 });
      await expect(page.locator('[data-dance-recorder="review"]')).toBeVisible({ timeout: 35000 });
      await button("Play recording").click();
      await expect.poll(() => page.locator('video[aria-label="Your private recording"]').evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.1);
      expect(uploaded).toBe(true);
      expect(counts.captures).toBe(1);
      expect(counts.guides).toBeGreaterThan(0);
      expect(counts.clips).toBeGreaterThan(0);
    } else if (activity === "study") {
      // Renewing the named session changes the expiry checked by the lesson.
      // Observe both request orders, including a renewal sent before the POST.
      const sessionUrl = origin + "/api/named/session";
      const lessonUrl = origin + "/api/named/actions/study/lessons";
      const pending = new Set<string>();
      let overlap = false, opened = false, checkedAfterOpen = false;
      page.on("request", request => {
        const url = request.url();
        if (request.method() !== "POST" || (url !== lessonUrl && url !== sessionUrl)) return;
        if (url === sessionUrl && opened) checkedAfterOpen = true;
        pending.add(url);
        if (pending.size > 1) overlap = true;
      });
      page.on("response", response => {
        if (response.request().method() !== "POST") return;
        pending.delete(response.url());
        if (response.url() === lessonUrl && response.ok()) opened = true;
      });
      await page.goto(host + "/?study=" + postId);
      await button("Record").click();
      expect({ overlap, checkedAfterOpen }).toEqual({ overlap: false, checkedAfterOpen: true });
      await page.waitForTimeout(1500);
      await button("Stop").click();
      await expect(page.locator("[data-activity-results]")).toBeVisible({ timeout: 15000 });
      expect([counts.lessons, counts.answers]).toEqual([1, 1]);
      await button("Continue").click();
      await expect(page.getByText("day streak")).toBeVisible();
      await button("Continue").click();
      await expect(page.getByText("day streak")).toHaveCount(0);
      // The board's code arrives with the song and shows the same count.
      await page.goto(host + "/#song-" + postId);
      const row = button("Leaderboard, number 1 is crew.pirate, 3 day streak");
      await row.click();
      const board = page.getByRole("dialog", { name: "Song leaderboard" });
      await expect(board).toContainText("port.pirate");
      await board.getByRole("button", { name: "Back" }).click();
      await expect(board).toHaveCount(0);
      await expect(row).toBeFocused();
      await expect(page).toHaveURL(host + "/#song-" + postId);
    } else {
      await page.goto(host + "/?sing=" + postId);
      if (activity === "missing") {
        await expect(page.getByText("This song is no longer here.", { exact: true }).first()).toBeVisible();
        expect(counts.tickets).toBe(0);
      } else {
        await button("Start").click();
        await expect.poll(() => counts.frames, { timeout: 15000 }).toBeGreaterThan(7);
        await expect.poll(() => page.locator(".live-karaoke-overlay audio").first().evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThan(0.1);
        await expect(page.getByText("Great work!", { exact: true }).first()).toBeVisible({ timeout: 15000 });
        expect([counts.tickets, counts.sockets, counts.scores, counts.finishes]).toEqual([1, 1, 1, 1]);
        await button("Continue").click();
        await expect(page.getByText("day streak")).toBeVisible();
        await expect(page.getByText("Great work!", { exact: true })).toHaveCount(0);
        await button("Continue").click();
        await expect(page.locator(".live-karaoke-overlay")).toHaveCount(0);
      }
    }
  } finally {
    console.log("packed practice", activity, counts, (await page.locator("body").innerText({ timeout: 1000 }).catch(() => "closed")).slice(-450));
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
}
