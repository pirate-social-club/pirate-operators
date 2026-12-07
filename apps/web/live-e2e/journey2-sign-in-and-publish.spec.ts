import http from "node:http";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

const DIST_LIVE = resolve(
  fileURLToPath(new URL("../dist/live", import.meta.url)),
);
const PENPAL_PATH = resolve(
  fileURLToPath(new URL("../node_modules/penpal/dist/penpal.mjs", import.meta.url)),
);
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
};

const COMMUNITY_ID = "0x" + "1".repeat(64);
const AUTHOR_ID = "0x" + "2".repeat(64);
const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const WALLET_ADDRESS = "0x" + "3".repeat(40);
const SUBMISSION_ID = "44444444-4444-4444-8444-444444444444";
const POST_ID = "0x" + "5".repeat(64);
const JOB_ID = `publication:${SUBMISSION_ID}`;
const TX_HASH = "0x" + "6".repeat(64);

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function tinyMp3Bytes() {
  const frames: Buffer[] = [];
  for (let i = 0; i < 64; i++) {
    const f = Buffer.alloc(417);
    f[0] = 0xff;
    f[1] = 0xfb;
    f[2] = 0x90;
    f[3] = 0x00;
    frames.push(f);
  }
  return Buffer.concat(frames);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function startJourney2Fixture(state: {
  signedIn: boolean;
  publicResults?: "on" | "off";
  verifyGate: Promise<void> | null;
  audioGate: Promise<void> | null;
  instrumentalGate: Promise<void> | null;
  vocalsGate: Promise<void> | null;
  dropCurrentInstrumental?: boolean;
  jobPhase: string;
  publishedInFeed: boolean;
  verifiedChallengeIds: string[];
  publicResultsOnCalls: number;
}) {
  let origin = "";
  let reserved = false;
  let masterUploaded = false;
  let sealed = false;
  let challengeCounter = 0;
  const stems = new Map<
    string,
    { slot: string; sha256: string; byteLength: number; state: string }
  >();
  const mp3 = tinyMp3Bytes();
  const mp3Sha = createHash("sha256").update(mp3).digest("hex");

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const m = req.method ?? "GET";

    if (p === "/.well-known/pirate-client.json") {
      return json(res, 200, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY_ID,
        name: "Harbor Lights",
        canonicalOrigin: origin,
        defaultLanguage: "en",
        postsContract: "0x" + "9".repeat(40),
        chainId: 6343,
      });
    }
    if (p === "/api/public/community") {
      return json(res, 200, {
        communityId: COMMUNITY_ID,
        name: "Harbor Lights",
        description: "Late-night recordings from the harbor.",
      });
    }
    if (p === "/api/capabilities") {
      return json(res, 200, {
        schema: "pirate.community-capabilities/1",
        signIn: true,
        creatorConnection: false,
        upload: true,
        publication: true,
        membership: false,
        study: false,
        rewards: false,
        policyVersion: "pirate-owner-catalog/2026-11-13/1",
      });
    }
    if (p === "/api/session") {
      if (!state.signedIn) return json(res, 401, { error: "session_required" });
      return json(res, 200, {
        authenticated: true,
        authorId: AUTHOR_ID,
        mossAddress: WALLET_ADDRESS,
        csrf: "fixture-csrf",
        publisher: true,
        creator: null,
        pendingConnection: null,
        publicResults: state.publicResults ?? "on",
      });
    }
    if (p === "/api/auth/challenge" && m === "POST") {
      await readBody(req);
      challengeCounter++;
      return json(res, 200, {
        id: `challenge-${challengeCounter}`,
        message: `Sign in to Harbor Lights (#${challengeCounter})`,
      });
    }
    if (p === "/api/auth/verify" && m === "POST") {
      const body = JSON.parse((await readBody(req)).toString("utf8")) as {
        id?: string;
      };
      if (state.verifyGate) await state.verifyGate;
      state.verifiedChallengeIds.push(body.id ?? "unknown");
      state.signedIn = true;
      return json(res, 200, { authenticated: true });
    }
    if (p === "/api/learning/public-results/on" && m === "POST") {
      await readBody(req);
      state.publicResultsOnCalls++;
      return json(res, 200, { ok: true });
    }
    if (p === "/api/profile/owner") {
      if (!state.signedIn) return json(res, 401, { error: "session_required" });
      return json(res, 200, {
        schema: "pirate.community-profile-owner/1",
        communityId: COMMUNITY_ID,
        accountId: ACCOUNT_ID,
        profile: {
          schema: "pirate.community-profile/1",
          communityId: COMMUNITY_ID,
          authorId: AUTHOR_ID,
          revision: 1,
          displayName: "Harbor Artist",
          bio: null,
          avatarRef: null,
          coverRef: null,
        },
        capabilities: { metadata: true, publicMedia: false, handles: false },
      });
    }
    if (p === "/api/public/authors") {
      return json(res, 200, {
        schema: "pirate.community-profile-list/1",
        communityId: COMMUNITY_ID,
        profiles: [],
      });
    }
    if (p === "/api/feed") {
      return json(res, 200, {
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY_ID,
        posts: state.publishedInFeed
          ? [
              {
                manifest: {
                  schema: "pirate.community-post/3",
                  postId: POST_ID,
                  authorId: AUTHOR_ID,
                  title: "Midnight Waves",
                  language: "en",
                  rating: "general",
                },
                transactionHash: TX_HASH,
                audioUrl: `/api/public/posts/${POST_ID}/audio`,
                postUrl: `/#song-${POST_ID}`,
              },
            ]
          : [],
      });
    }
    if (p === `/api/public/posts/${POST_ID}/proof`) {
      return json(res, 200, {
        schema: "pirate.community-publication-proof/1",
        post: {
          communityId: COMMUNITY_ID,
          postId: POST_ID,
          authorId: AUTHOR_ID,
        },
        transactionHash: TX_HASH,
      });
    }
    if (p === "/api/uploads" && m === "POST") {
      await readBody(req);
      reserved = true;
      return json(res, 200, {
        submissionId: SUBMISSION_ID,
        postId: POST_ID,
        state: "reserved",
      });
    }
    if (p === "/api/uploads" && m === "GET") {
      return json(res, 200, {
        uploads: reserved
          ? [
              {
                submissionId: SUBMISSION_ID,
                postId: POST_ID,
                title: "Midnight Waves",
                state: sealed
                  ? state.jobPhase
                  : masterUploaded
                    ? "uploaded"
                    : "reserved",
                jobId: sealed ? JOB_ID : null,
              },
            ]
          : [],
      });
    }
    if (p === `/api/uploads/${SUBMISSION_ID}/audio` && m === "PUT") {
      let aborted = false;
      res.on("close", () => {
        if (!res.writableEnded) aborted = true;
      });
      await readBody(req);
      if (state.audioGate) await state.audioGate;
      if (aborted || res.destroyed) return;
      masterUploaded = true;
      return json(res, 200, { uploaded: true });
    }
    if (p === `/api/uploads/${SUBMISSION_ID}/stems` && m === "GET") {
      return json(res, 200, { stems: [...stems.values()] });
    }
    const stemMatch = p.match(
      new RegExp(`^/api/uploads/${SUBMISSION_ID}/stems/(instrumental|vocals)$`),
    );
    if (stemMatch) {
      const slot = stemMatch[1];
      if (m === "POST") {
        const body = JSON.parse((await readBody(req)).toString("utf8")) as {
          sha256?: string;
          byteLength?: number;
        };
        const record = {
          slot,
          sha256: body.sha256 ?? mp3Sha,
          byteLength: body.byteLength ?? mp3.length,
          state: "reserved",
        };
        stems.set(slot, record);
        return json(res, 200, { stem: record });
      }
      if (m === "PUT") {
        let aborted = false;
        res.on("close", () => {
          if (!res.writableEnded) aborted = true;
        });
        await readBody(req);
        if (slot === "instrumental" && state.instrumentalGate) {
          await state.instrumentalGate;
          if (state.dropCurrentInstrumental) {
            state.dropCurrentInstrumental = false;
            if (!res.writableEnded) res.destroy();
            return;
          }
        }
        if (slot === "vocals" && state.vocalsGate) {
          await state.vocalsGate;
        }
        if (aborted || res.destroyed) return;
        const existing = stems.get(slot);
        if (existing) {
          stems.set(slot, { ...existing, state: "sealed" });
        }
        return json(res, 200, { sealed: true });
      }
    }
    if (p === `/api/uploads/${SUBMISSION_ID}/seal` && m === "POST") {
      await readBody(req);
      sealed = true;
      return json(res, 200, { jobId: JOB_ID, postId: POST_ID });
    }
    if (p === `/api/jobs/${encodeURIComponent(JOB_ID)}` && m === "GET") {
      return json(res, 200, {
        schema: "pirate.publication-job-view/1",
        jobId: JOB_ID,
        submissionId: SUBMISSION_ID,
        postId: POST_ID,
        phase: state.jobPhase,
        resumable: state.jobPhase === "uncertain",
        errorCode: null,
      });
    }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not_found" });

    const rel = p === "/" ? "/index.html" : p;
    try {
      const buf = await readFile(join(DIST_LIVE, rel));
      res.writeHead(200, {
        "content-type": MIME[extname(rel)] ?? "application/octet-stream",
        "referrer-policy": "strict-origin",
      });
      res.end(buf);
    } catch {
      const idx = await readFile(join(DIST_LIVE, "index.html"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "strict-origin",
      });
      res.end(idx);
    }
  });

  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object")
        origin = `http://127.0.0.1:${addr.port}`;
      resolvePromise();
    });
  });

  return {
    origin,
    mp3,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function walletIframeHtml() {
  return `<!doctype html><body><script type="module">
    import { connect, WindowMessenger } from '/penpal.mjs';
    const origin = document.referrer ? new URL(document.referrer).origin : '*';
    let signCall = 0;
    const connection = connect({
      messenger: new WindowMessenger({ remoteWindow: window.parent, allowedOrigins: [origin] }),
      methods: {
        status: () => ({ status: 'disconnected' }),
        connect: () => Promise.resolve({ status: 'connected', address: '${WALLET_ADDRESS}' }),
        signMessage: async () => {
          const n = ++signCall;
          await fetch('/__test/sign-gate/' + n);
          return { status: 'success', signature: '0x' + 'a'.repeat(130) };
        },
      },
    });
    const app = await connection.promise;
    await app.ready();
  </script></body>`;
}

for (const viewport of [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 900 },
]) {
  test(`Journey 2 (${viewport.name}): zero-shift Sign in, same-document cancel/retry with late signer, and honest Song composer upload/stop/recovery/publish flow`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    const state = {
      signedIn: false,
      publicResults: "on" as const,
      verifyGate: null as Promise<void> | null,
      audioGate: null as Promise<void> | null,
      instrumentalGate: null as Promise<void> | null,
      vocalsGate: null as Promise<void> | null,
      dropCurrentInstrumental: false,
      jobPhase: "admission",
      publishedInFeed: false,
      verifiedChallengeIds: [] as string[],
      publicResultsOnCalls: 0,
    };
    const srv = await startJourney2Fixture(state);
    const penpalSrc = await readFile(PENPAL_PATH, "utf8");
    const signGateResolvers = new Map<number, () => void>();
    const signGateSeen = new Map<number, Promise<void>>();
    const signGateSeenResolvers = new Map<number, () => void>();
    for (const n of [1, 2]) {
      signGateSeen.set(
        n,
        new Promise<void>((r) => signGateSeenResolvers.set(n, r)),
      );
    }
    let releaseVerify!: () => void;

    await page.route("https://account.megaeth.com/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/penpal.mjs") {
        return route.fulfill({
          contentType: "application/javascript",
          body: penpalSrc,
        });
      }
      const gateMatch = pathname.match(/^\/__test\/sign-gate\/(\d+)$/);
      if (gateMatch) {
        const n = Number(gateMatch[1]);
        signGateSeenResolvers.get(n)?.();
        await new Promise<void>((resolvePromise) => {
          signGateResolvers.set(n, resolvePromise);
        });
        return route.fulfill({ status: 200, body: "ok" });
      }
      return route.fulfill({
        contentType: "text/html",
        body: walletIframeHtml(),
      });
    });

    try {
      await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", { name: "Harbor Lights" }),
      ).toBeVisible();

      // 1. Signed-out visitor sees Sign in on the first screen (including phone).
      const signInButton = page
        .getByRole("button", { name: "Sign in", exact: true })
        .first();
      await expect(signInButton).toBeVisible();
      const headingBefore = await page.locator("h1").first().boundingBox();
      expect(headingBefore).not.toBeNull();

      // 2. Choose sheet opens first (Paper 115-0), Continue enters waiting state with zero layout shift and can be cancelled.
      await signInButton.click();
      await expect(page.locator('[data-sign-in-state="choose"]')).toBeVisible({
        timeout: 5000,
      });
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.locator('[data-sign-in-state="waiting"]')).toBeVisible({
        timeout: 5000,
      });
      await signGateSeen.get(1);
      await expect(page.locator(".live-status")).toHaveCount(0);
      const headingDuringWait = await page.locator("h1").first().boundingBox();
      expect(headingDuringWait?.y).toBe(headingBefore!.y);
      const waitText =
        (await page.locator('[data-sign-in-state="waiting"]').textContent()) ??
        "";
      expect(waitText.toLowerCase()).not.toContain("moss");
      expect(waitText.toLowerCase()).not.toContain("passkey");

      if (viewport.name === "phone") {
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
      } else {
        await page.keyboard.press("Escape");
      }
      await expect(page.locator('[data-sign-in-state="waiting"]')).toHaveCount(
        0,
      );

      // 3. Same-document retry (no reload!): settling must be cleared and a late
      // completion of the cancelled first signer promise must emit zero stale verify POSTs.
      state.verifyGate = new Promise<void>((resolvePromise) => {
        releaseVerify = resolvePromise;
      });
      await page
        .getByRole("button", { name: "Sign in", exact: true })
        .first()
        .click();
      await expect(page.locator('[data-sign-in-state="choose"]')).toBeVisible({
        timeout: 5000,
      });
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.locator('[data-sign-in-state="waiting"]')).toBeVisible({
        timeout: 5000,
      });
      await signGateSeen.get(2);

      // Resolve cancelled attempt #1's pending signer late while attempt #2 is waiting.
      signGateResolvers.get(1)?.();
      await page.waitForTimeout(150);
      expect(state.verifiedChallengeIds).toEqual([]);
      await expect(page.locator('[data-sign-in-state="waiting"]')).toBeVisible();
      await expect(page.locator('[data-sign-in-state="working"]')).toHaveCount(
        0,
      );

      // Now release attempt #2's signer -> enters locked working state with zero layout shift.
      signGateResolvers.get(2)?.();
      await expect(page.locator('[data-sign-in-state="working"]')).toBeVisible({
        timeout: 5000,
      });
      // Escape while working must not dismiss the modal.
      await page.keyboard.press("Escape");
      await expect(page.locator('[data-sign-in-state="working"]')).toBeVisible();
      const headingDuringWork = await page.locator("h1").first().boundingBox();
      expect(headingDuringWork?.y).toBe(headingBefore!.y);

      releaseVerify();
      state.verifyGate = null;
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: "Signed in. Choose a song to study or sing." }),
      ).toHaveText("Signed in. Choose a song to study or sing.");
      expect(state.verifiedChallengeIds).toEqual(["challenge-2"]);
      await expect(page.locator(".live-status")).toHaveCount(0);
      const headingAfterSignIn = await page.locator("h1").first().boundingBox();
      expect(headingAfterSignIn?.y).toBe(headingBefore!.y);

      // 4. Open Song composer, exercise removeAudio (stays on Song step), attach stems,
      // release policy, honest file-count upload progress + Stop + recovery, review, publish.
      await page.goto(`${srv.origin}/#/publish`, {
        waitUntil: "domcontentloaded",
      });
      const audioInput = page.locator('input[aria-label="Upload audio"]');
      await expect(audioInput).toBeAttached({ timeout: 5000 });
      const mp3File = {
        name: "midnight-waves.mp3",
        mimeType: "audio/mpeg",
        buffer: srv.mp3,
      };
      await audioInput.setInputFiles(mp3File);
      await page.getByRole("button", { name: "Remove audio" }).click();
      // Must stay on Song step cleanly with Add audio restored (no dead text tab call).
      await expect(
        page.getByRole("button", { name: "Add audio" }).first(),
      ).toBeVisible();
      await expect(page.locator("#song-track-title")).toBeVisible();

      await audioInput.setInputFiles(mp3File);
      await page.locator("#song-stem-instrumental").setInputFiles(mp3File);
      await page.locator("#song-stem-vocals").setInputFiles(mp3File);
      await page.locator("#song-track-title").fill("Midnight Waves");
      await page.getByRole("button", { name: "Next", exact: true }).click();

      // Step 2: Release policy — human copy, zero raw policy slug, zero checkboxes.
      await expect(
        page.getByRole("heading", { name: "Release policy" }),
      ).toBeVisible();
      const rightsText = (await page.locator("main").textContent()) ?? "";
      expect(rightsText).not.toContain("pirate-owner-catalog/2026-11-13/1");
      expect(rightsText.toLowerCase()).not.toContain("pirate");
      await expect(page.getByRole("checkbox")).toHaveCount(0);
      await page.getByText("Allow derivative use", { exact: true }).click();

      // Hold master audio first (0 of 3 files, zero fabricated percentage),
      // then release master and hold instrumental (1 of 3 files), Stop, and resume (still 1 of 3 files).
      let releaseAudio!: () => void;
      let releaseInstrumental1!: () => void;
      state.audioGate = new Promise<void>((resolvePromise) => {
        releaseAudio = resolvePromise;
      });
      state.instrumentalGate = new Promise<void>((resolvePromise) => {
        releaseInstrumental1 = resolvePromise;
      });
      await page.getByRole("button", { name: "Next", exact: true }).click();
      const uploadingEl = page.locator("[data-composer-uploading]");
      await expect(uploadingEl).toBeVisible({ timeout: 5000 });
      await expect(uploadingEl).toContainText("Uploading");
      await expect(uploadingEl).toContainText("0 of 3 files");
      await expect(uploadingEl).not.toContainText("%");

      releaseAudio();
      state.audioGate = null;
      await expect(uploadingEl).toContainText("1 of 3 files", { timeout: 5000 });
      await expect(uploadingEl).not.toContainText("%");

      const stopButton = page.getByRole("button", { name: "Stop", exact: true });
      await expect(stopButton).toBeVisible();
      await stopButton.click();

      // Stopping returns cleanly to Release policy; holding instrumental and vocals on
      // resume proves recovered progress starts from the 1 already-confirmed file and
      // advances to 2 of 3 files after instrumental completes.
      await expect(
        page.getByRole("heading", { name: "Release policy" }),
      ).toBeVisible({ timeout: 5000 });
      let releaseInstrumental2!: () => void;
      let releaseVocals!: () => void;
      state.dropCurrentInstrumental = true;
      state.instrumentalGate = new Promise<void>((resolvePromise) => {
        releaseInstrumental2 = resolvePromise;
      });
      state.vocalsGate = new Promise<void>((resolvePromise) => {
        releaseVocals = resolvePromise;
      });
      releaseInstrumental1();

      await page.getByRole("button", { name: "Next", exact: true }).click();
      await expect(uploadingEl).toBeVisible({ timeout: 5000 });
      await expect(uploadingEl).toContainText("1 of 3 files");
      await expect(uploadingEl).not.toContainText("%");
      releaseInstrumental2();
      state.instrumentalGate = null;

      await expect(uploadingEl).toContainText("2 of 3 files", { timeout: 5000 });
      await expect(uploadingEl).not.toContainText("%");
      releaseVocals();
      state.vocalsGate = null;

      // Step 3: Review — human labels ("Catalog release", "English", "Allowed"), zero raw IDs or disclaimers.
      await expect(page.getByRole("heading", { name: "Review" })).toBeVisible({
        timeout: 5000,
      });
      const reviewText = (await page.locator("main").textContent()) ?? "";
      expect(reviewText).toContain("Midnight Waves");
      expect(reviewText).toContain("Catalog release");
      expect(reviewText).toContain("English");
      expect(reviewText).toContain("Allowed");
      expect(reviewText).not.toContain("pirate-owner-catalog/2026-11-13/1");
      expect(reviewText.toLowerCase()).not.toContain("pirate");
      expect(reviewText).not.toContain("Nothing is published until");

      // Post -> Processing -> Published -> survives reload.
      await page.getByRole("button", { name: "Post", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Processing your song" }),
      ).toBeVisible({ timeout: 5000 });
      state.jobPhase = "published";
      state.publishedInFeed = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", { name: "Published" }),
      ).toBeVisible({ timeout: 8000 });
      await expect(
        page.getByRole("link", { name: "View song", exact: true }),
      ).toHaveAttribute("href", `/#song-${POST_ID}`);
    } finally {
      await srv.close();
    }
  });

  test(`Journey 2 (${viewport.name}): cancelling legacy second sign-in prompt does not reopen working or trap gated routes`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    const state = {
      signedIn: false,
      publicResults: "off" as const,
      verifyGate: null as Promise<void> | null,
      audioGate: null as Promise<void> | null,
      instrumentalGate: null as Promise<void> | null,
      vocalsGate: null as Promise<void> | null,
      dropCurrentInstrumental: false,
      jobPhase: "admission",
      publishedInFeed: false,
      verifiedChallengeIds: [] as string[],
      publicResultsOnCalls: 0,
    };
    const srv = await startJourney2Fixture(state);
    const penpalSrc = await readFile(PENPAL_PATH, "utf8");
    let releaseSecondSign!: () => void;
    let markSecondSignSeen!: () => void;
    const secondSignSeen = new Promise<void>((r) => {
      markSecondSignSeen = r;
    });

    await page.route("https://account.megaeth.com/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/penpal.mjs") {
        return route.fulfill({
          contentType: "application/javascript",
          body: penpalSrc,
        });
      }
      if (pathname === "/__test/sign-gate/1") {
        return route.fulfill({ status: 200, body: "ok" });
      }
      if (pathname === "/__test/sign-gate/2") {
        markSecondSignSeen();
        await new Promise<void>((r) => {
          releaseSecondSign = r;
        });
        return route.fulfill({ status: 200, body: "ok" });
      }
      return route.fulfill({
        contentType: "text/html",
        body: walletIframeHtml(),
      });
    });

    try {
      await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", { name: "Harbor Lights" }),
      ).toBeVisible();

      await page
        .getByRole("button", { name: "Sign in", exact: true })
        .first()
        .click();
      await expect(page.locator('[data-sign-in-state="choose"]')).toBeVisible();
      await page.getByRole("button", { name: "Continue", exact: true }).click();

      // First prompt verifies immediately, clears public-results, then opens second prompt.
      await secondSignSeen;
      expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
      expect(state.publicResultsOnCalls).toBe(1);
      await expect(page.locator('[data-sign-in-state="waiting"]')).toBeVisible({
        timeout: 5000,
      });

      if (viewport.name === "phone") {
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
      } else {
        await page.keyboard.press("Escape");
      }

      // Cancel must unwind cleanly without reopening "working", and late second-signer
      // resolution must not emit a second verify POST.
      await expect(page.locator('[data-sign-in-state="waiting"]')).toHaveCount(
        0,
      );
      releaseSecondSign();
      await page.waitForTimeout(200);
      await expect(page.locator('[data-sign-in-state="working"]')).toHaveCount(
        0,
      );
      await expect(page.locator('[data-sign-in-state="failed"]')).toHaveCount(
        0,
      );
      expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);

      // Verified first session stays intact and settling is cleared: composer unlocks.
      await page.goto(`${srv.origin}/#/publish`, {
        waitUntil: "domcontentloaded",
      });
      await expect(
        page.locator('input[aria-label="Upload audio"]'),
      ).toBeAttached({ timeout: 5000 });
    } finally {
      await srv.close();
    }
  });
}
