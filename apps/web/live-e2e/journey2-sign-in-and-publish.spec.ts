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
  if (res.writableEnded || res.destroyed) return;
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

async function readBodyOrAbort(
  req: http.IncomingMessage,
): Promise<Buffer | null> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.aborted || !req.complete) return null;
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

async function awaitGateWithDiagnostics(
  gate: Promise<void>,
  step: string,
  diagnostics: () => {
    media: string[];
    signGateHits: number[];
    verifiedChallengeIds: string[];
  },
  timeoutMs = 5000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gate,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const snapshot = diagnostics();
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for ${step}; media=${JSON.stringify(snapshot.media)}, signGateHits=${JSON.stringify(snapshot.signGateHits)}, verifiedChallengeIds=${JSON.stringify(snapshot.verifiedChallengeIds)}`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runWithSafeCleanup(
  body: () => Promise<void>,
  cleanup: () => Promise<void>,
): Promise<void> {
  let hasTestError = false;
  try {
    await body();
  } catch (err) {
    hasTestError = true;
    throw err;
  } finally {
    try {
      await cleanup();
    } catch (cleanupError) {
      if (!hasTestError) {
        throw cleanupError;
      }
    }
  }
}

async function startJourney2Fixture(state: {
  signedIn: boolean;
  publicResults?: "on" | "off";
  verifyGate: Promise<void> | null;
  audioGate: Promise<void> | null;
  instrumentalGate: Promise<void> | null;
  vocalsGate: Promise<void> | null;
  jobPhase: string;
  publishedInFeed: boolean;
  verifiedChallengeIds: string[];
  publicResultsOnCalls: number;
}) {
  let origin = "";
  let reserved = false;
  const media: string[] = [];
  let masterUploaded = false;
  let sealed = false;
  let challengeCounter = 0;
  const stems = new Map<
    string,
    { slot: string; sha256: string; byteLength: number; state: string }
  >();
  const mp3 = tinyMp3Bytes();

  const server = http.createServer(async (req, res) => {
    try {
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
      media.push("reserve");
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
      const markAborted = () => {
        if (!res.writableEnded) aborted = true;
      };
      req.on("aborted", markAborted);
      res.on("close", markAborted);
      const body = await readBodyOrAbort(req);
      if (body === null || aborted || res.destroyed) return;
      media.push("PUT audio");
      if (state.audioGate) await state.audioGate;
      if (aborted || res.destroyed) return;
      masterUploaded = true;
      media.push("uploaded audio");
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
        if (!body.sha256 || !body.byteLength)
          return json(res, 400, { error: "invalid_request" });
        const existing = stems.get(slot);
        if (existing) {
          if (
            existing.sha256 !== body.sha256 ||
            existing.byteLength !== body.byteLength
          )
            return json(res, 409, { error: "stem_slot_conflict" });
          return json(res, 200, { stem: existing });
        }
        const record = {
          slot,
          sha256: body.sha256,
          byteLength: body.byteLength,
          state: "reserved",
        };
        stems.set(slot, record);
        return json(res, 200, { stem: record });
      }
      if (m === "PUT") {
        let aborted = false;
        let cancelRecorded = false;
        const recordCancel = () => {
          if (res.writableEnded) return;
          aborted = true;
          if (!cancelRecorded) {
            cancelRecorded = true;
            media.push(`cancel ${slot}`);
          }
        };
        req.on("aborted", recordCancel);
        res.on("close", recordCancel);
        const body = await readBodyOrAbort(req);
        if (body === null || aborted || res.destroyed) {
          recordCancel();
          return;
        }
        media.push(`PUT ${slot}`);
        if (slot === "instrumental" && state.instrumentalGate) {
          await state.instrumentalGate;
        }
        if (slot === "vocals" && state.vocalsGate) {
          await state.vocalsGate;
        }
        if (aborted || res.destroyed) return;
        const existing = stems.get(slot);
        if (existing) {
          stems.set(slot, { ...existing, state: "sealed" });
          media.push(`sealed ${slot}`);
        }
        return json(res, 200, { sealed: true });
      }
    }
    if (p === `/api/uploads/${SUBMISSION_ID}/seal` && m === "POST") {
      await readBody(req);
      media.push("seal");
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
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, {
          "content-type": MIME[extname(rel)] ?? "application/octet-stream",
          "referrer-policy": "strict-origin",
        });
        res.end(buf);
      } catch {
        const idx = await readFile(join(DIST_LIVE, "index.html"));
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "referrer-policy": "strict-origin",
        });
        res.end(idx);
      }
    } catch {
      if (!res.writableEnded && !res.destroyed) res.destroy();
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

  let closePromise: Promise<void> | null = null;
  const close = () => {
    if (closePromise) return closePromise;
    if (!server.listening) {
      closePromise = Promise.resolve();
      return closePromise;
    }
    closePromise = new Promise<void>((r) => {
      server.close(() => r());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
    return closePromise;
  };

  return {
    origin,
    media,
    stems,
    mp3,
    close,
  };
}

function walletIframeHtml() {
  return `<!doctype html><body><script type="module">
    import { connect, WindowMessenger } from '/penpal.mjs';
    const origin = document.referrer ? new URL(document.referrer).origin : '*';
    const connection = connect({
      messenger: new WindowMessenger({ remoteWindow: window.parent, allowedOrigins: [origin] }),
      methods: {
        status: () => ({ status: 'disconnected' }),
        connect: () => Promise.resolve({ status: 'connected', address: '${WALLET_ADDRESS}' }),
        signMessage: async () => {
          const res = await fetch('/__test/sign-gate');
          const mode = (await res.text()).trim();
          if (mode === 'cancelled') return { status: 'cancelled' };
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
      jobPhase: "admission",
      publishedInFeed: false,
      verifiedChallengeIds: [] as string[],
      publicResultsOnCalls: 0,
    };
    const srv = await startJourney2Fixture(state);
    const penpalSrc = await readFile(PENPAL_PATH, "utf8");
    const signGateResolvers = new Map<number, (mode: string) => void>();
    const signGateSeen = new Map<number, Promise<void>>();
    const signGateSeenResolvers = new Map<number, () => void>();
    for (const n of [1, 2]) {
      signGateSeen.set(
        n,
        new Promise<void>((r) => signGateSeenResolvers.set(n, r)),
      );
    }
    let signGateCalls = 0;
    const signGateHits: number[] = [];
    let releaseVerify: (() => void) | null = null;
    let releaseAudio: (() => void) | null = null;
    let releaseInstrumental1: (() => void) | null = null;
    let releaseInstrumental2: (() => void) | null = null;
    let releaseVocals: (() => void) | null = null;
    const diagnostics = () => ({
      media: srv.media,
      signGateHits,
      verifiedChallengeIds: state.verifiedChallengeIds,
    });

    await page.route("https://account.megaeth.com/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/penpal.mjs") {
        return route.fulfill({
          contentType: "application/javascript",
          body: penpalSrc,
        });
      }
      if (pathname === "/__test/sign-gate") {
        const n = ++signGateCalls;
        signGateHits.push(n);
        signGateSeenResolvers.get(n)?.();
        const mode = await new Promise<string>((resolvePromise) => {
          signGateResolvers.set(n, resolvePromise);
        });
        try {
          return await route.fulfill({ status: 200, body: mode });
        } catch {
          return;
        }
      }
      return route.fulfill({
        contentType: "text/html",
        body: walletIframeHtml(),
      });
    });

    await runWithSafeCleanup(
      async () => {
        const signInButton = page
          .getByRole("button", { name: "Sign in", exact: true })
          .first();
        let headingBefore: { x: number; y: number; width: number; height: number } | null =
          null;

        await test.step("Load home and verify signed-out Sign in CTA", async () => {
          await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
          await expect(
            page.getByRole("heading", { name: "Harbor Lights" }),
          ).toBeVisible();

          // 1. Signed-out visitor sees Sign in on the first screen (including phone).
          await expect(signInButton).toBeVisible();
          headingBefore = await page.locator("h1").first().boundingBox();
          expect(headingBefore).not.toBeNull();
        });

        await test.step("Cancel Sign in inside MOSS without layout shift or verify POST", async () => {
          // 2. While MOSS is in charge, no waiting sheet opens, Sign in is busy with zero layout shift,
          // and cancelling inside MOSS frees the button cleanly with zero verify POSTs.
          await signInButton.click();
          await awaitGateWithDiagnostics(
            signGateSeen.get(1)!,
            "sign-gate #1 (initial Sign in)",
            diagnostics,
          );
          await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
          await expect(signInButton).toBeDisabled();
          await expect(signInButton).toHaveAttribute("aria-busy", "true");
          await expect(page.locator("[data-refresh-notice]")).toHaveCount(0);
          const headingDuringWait = await page.locator("h1").first().boundingBox();
          expect(headingDuringWait?.y).toBe(headingBefore!.y);

          signGateResolvers.get(1)?.("cancelled");
          signGateResolvers.delete(1);
          await expect(signInButton).toBeEnabled({ timeout: 5000 });
          await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
          expect(state.verifiedChallengeIds).toEqual([]);
        });

        await test.step("Retry Sign in in same document and verify locked working state", async () => {
          // 3. Same-document retry (no reload!): settling must be cleared and approving inside MOSS
          // enters locked working state and verifies only the active attempt's challenge.
          state.verifyGate = new Promise<void>((resolvePromise) => {
            releaseVerify = resolvePromise;
          });
          await signInButton.click();
          await awaitGateWithDiagnostics(
            signGateSeen.get(2)!,
            "sign-gate #2 (same-document retry)",
            diagnostics,
          );
          await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
          await expect(signInButton).toBeDisabled();

          // Release attempt #2's signer -> enters locked working state with zero layout shift.
          signGateResolvers.get(2)?.("ok");
          signGateResolvers.delete(2);
          await expect(page.locator('[data-sign-in-state="working"]')).toBeVisible({
            timeout: 5000,
          });
          // Escape while working must not dismiss the modal.
          await page.keyboard.press("Escape");
          await expect(page.locator('[data-sign-in-state="working"]')).toBeVisible();
          const headingDuringWork = await page.locator("h1").first().boundingBox();
          expect(headingDuringWork?.y).toBe(headingBefore!.y);

          releaseVerify?.();
          releaseVerify = null;
          state.verifyGate = null;
          await expect(
            page
              .getByRole("status")
              .filter({ hasText: "Signed in. Choose a song to study or sing." }),
          ).toHaveText("Signed in. Choose a song to study or sing.");
          expect(state.verifiedChallengeIds).toEqual(["challenge-2"]);
          await expect(page.locator("[data-refresh-notice]")).toHaveCount(0);
          const headingAfterSignIn = await page.locator("h1").first().boundingBox();
          expect(headingAfterSignIn?.y).toBe(headingBefore!.y);
        });

        await test.step("Open Song composer, exercise removeAudio, and attach master and stems", async () => {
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
          // Song has no release-settings or videos choice: Next uploads at once.
          const songText = (await page.locator("main").textContent()) ?? "";
          expect(songText).not.toContain("pirate-owner-catalog/2026-11-13/1");
          expect(songText).not.toContain("Release policy");
          expect(songText).not.toMatch(/derivative|post videos/i);
          await expect(page.getByRole("checkbox")).toHaveCount(0);
          await expect(page.getByRole("radio")).toHaveCount(0);
        });

        let finalUpload: string[] = [];
        await test.step("Upload master audio, hold instrumental, Stop, and resume upload", async () => {
          // Hold master audio first (0 of 3 files, zero fabricated percentage),
          // then release master and hold instrumental (1 of 3 files), Stop, and resume (still 1 of 3 files).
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

          releaseAudio?.();
          releaseAudio = null;
          state.audioGate = null;
          await expect(uploadingEl).toContainText("1 of 3 files", { timeout: 5000 });
          await expect(uploadingEl).not.toContainText("%");

          const stopButton = page.getByRole("button", { name: "Stop", exact: true });
          await expect(stopButton).toBeVisible();
          // Progress precedes stem reservation. Stop only once the PUT body is
          // complete and its response is held, then require a client disconnect.
          const held = ["reserve", "PUT audio", "uploaded audio", "PUT instrumental"];
          const instrumental = {
            slot: "instrumental",
            sha256: "0x" + createHash("sha256").update(srv.mp3).digest("hex"),
            byteLength: srv.mp3.length,
            state: "reserved",
          };
          await expect.poll(() => srv.media).toEqual(held);
          expect(srv.stems.get("instrumental")).toEqual(instrumental);
          await stopButton.click();
          const stopped = [...held, "cancel instrumental"];
          await Promise.all([
            expect(page.locator("#song-track-title")).toBeVisible({ timeout: 5000 }),
            expect.poll(() => srv.media).toEqual(stopped),
          ]);
          releaseInstrumental1?.();
          releaseInstrumental1 = null;

          // Resume with the same unsealed reservation and one confirmed file.
          expect(srv.stems.get("instrumental")).toEqual(instrumental);
          state.instrumentalGate = new Promise<void>((resolvePromise) => {
            releaseInstrumental2 = resolvePromise;
          });
          state.vocalsGate = new Promise<void>((resolvePromise) => {
            releaseVocals = resolvePromise;
          });

          await page.getByRole("button", { name: "Next", exact: true }).click();
          const resumed = [...stopped, "PUT instrumental"];
          await expect(uploadingEl).toBeVisible({ timeout: 5000 });
          await expect(uploadingEl).toContainText("1 of 3 files");
          await expect.poll(() => srv.media).toEqual(resumed);
          expect(srv.stems.get("instrumental")).toEqual(instrumental);
          await expect(uploadingEl).not.toContainText("%");
          releaseInstrumental2?.();
          releaseInstrumental2 = null;
          state.instrumentalGate = null;

          finalUpload = [...resumed, "sealed instrumental", "PUT vocals"];
          await expect(uploadingEl).toContainText("2 of 3 files", { timeout: 5000 });
          await expect.poll(() => srv.media).toEqual(finalUpload);
          expect(srv.stems.get("instrumental")).toEqual({
            ...instrumental,
            state: "sealed",
          });
          await expect(uploadingEl).not.toContainText("%");
          releaseVocals?.();
          releaseVocals = null;
          state.vocalsGate = null;
        });

        let uploaded: string[] = [];
        await test.step("Verify Review step content and uploaded media sequence", async () => {
          // Step 2: Review — Song, Lyrics and a human language label; no release
          // policy or videos row, zero raw IDs or disclaimers.
          await expect(page.getByRole("heading", { name: "Review" })).toBeVisible({
            timeout: 5000,
          });
          const reviewText = (await page.locator("main").textContent()) ?? "";
          expect(reviewText).toContain("Midnight Waves");
          expect(reviewText).toContain("English");
          expect(reviewText).not.toContain("Release policy");
          expect(reviewText).not.toContain("Catalog release");
          expect(reviewText).not.toMatch(/derivative|post videos/i);
          expect(reviewText).not.toContain("pirate-owner-catalog/2026-11-13/1");
          expect(reviewText.toLowerCase()).not.toContain("pirate");
          expect(reviewText).not.toContain("Nothing is published until");

          uploaded = [...finalUpload, "sealed vocals"];
          expect(srv.media).toEqual(uploaded);
        });

        await test.step("Post song, reload into Published state, and verify View song link", async () => {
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
          expect(srv.media).toEqual([...uploaded, "seal"]);
        });
      },
      async () => {
        releaseVerify?.();
        releaseVerify = null;
        state.verifyGate = null;
        releaseAudio?.();
        releaseAudio = null;
        state.audioGate = null;
        releaseInstrumental1?.();
        releaseInstrumental1 = null;
        releaseInstrumental2?.();
        releaseInstrumental2 = null;
        state.instrumentalGate = null;
        releaseVocals?.();
        releaseVocals = null;
        state.vocalsGate = null;
        for (const resolveSign of signGateResolvers.values()) {
          resolveSign("cancelled");
        }
        signGateResolvers.clear();
        let cleanupErr: unknown = null;
        let hasCleanupErr = false;
        try {
          await page.unrouteAll({ behavior: "ignoreErrors" });
        } catch (err) {
          cleanupErr = err;
          hasCleanupErr = true;
        }
        try {
          await srv.close();
        } catch (err) {
          if (!hasCleanupErr) {
            cleanupErr = err;
            hasCleanupErr = true;
          }
        }
        if (hasCleanupErr) throw cleanupErr;
      },
    );
  });

  test(`Journey 2 (${viewport.name}): declining legacy second sign-in prompt finishes the first sign-in without reopening working or trapping gated routes`, async ({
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
      jobPhase: "admission",
      publishedInFeed: false,
      verifiedChallengeIds: [] as string[],
      publicResultsOnCalls: 0,
    };
    const srv = await startJourney2Fixture(state);
    const penpalSrc = await readFile(PENPAL_PATH, "utf8");
    let signGateCalls = 0;
    const signGateHits: number[] = [];
    let releaseSecondSign: ((mode: string) => void) | null = null;
    let markSecondSignSeen!: () => void;
    const secondSignSeen = new Promise<void>((r) => {
      markSecondSignSeen = r;
    });
    const diagnostics = () => ({
      media: srv.media,
      signGateHits,
      verifiedChallengeIds: state.verifiedChallengeIds,
    });

    await page.route("https://account.megaeth.com/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/penpal.mjs") {
        return route.fulfill({
          contentType: "application/javascript",
          body: penpalSrc,
        });
      }
      if (pathname === "/__test/sign-gate") {
        const n = ++signGateCalls;
        signGateHits.push(n);
        if (n === 1) {
          return route.fulfill({ status: 200, body: "ok" });
        }
        if (n === 2) {
          markSecondSignSeen();
          const mode = await new Promise<string>((r) => {
            releaseSecondSign = r;
          });
          try {
            return await route.fulfill({ status: 200, body: mode });
          } catch {
            return;
          }
        }
        return route.fulfill({ status: 200, body: "cancelled" });
      }
      return route.fulfill({
        contentType: "text/html",
        body: walletIframeHtml(),
      });
    });

    await runWithSafeCleanup(
      async () => {
        await test.step("Load home and start Sign in with publicResults off", async () => {
          await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
          await expect(
            page.getByRole("heading", { name: "Harbor Lights" }),
          ).toBeVisible();

          await page
            .getByRole("button", { name: "Sign in", exact: true })
            .first()
            .click();
        });

        await test.step("Verify first prompt completes and second MOSS prompt opens", async () => {
          // First prompt verifies immediately, clears public-results, closes working sheet,
          // then opens second MOSS prompt.
          await awaitGateWithDiagnostics(
            secondSignSeen,
            "sign-gate #2 (legacy second sign-in prompt)",
            diagnostics,
          );
          expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
          expect(state.publicResultsOnCalls).toBe(1);
          await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
        });

        await test.step("Decline second MOSS prompt and confirm first sign-in remains active", async () => {
          // Declining the second prompt inside MOSS leaves the first sign-in in place: the
          // page refreshes and says so, without reopening "working" or "failed" and without
          // emitting a second verify POST.
          releaseSecondSign?.("cancelled");
          releaseSecondSign = null;
          await expect(
            page
              .getByRole("status")
              .filter({ hasText: "Signed in. Choose a song to study or sing." }),
          ).toBeVisible({ timeout: 5000 });
          await expect(
            page.getByRole("button", { name: "Sign in", exact: true }),
          ).toHaveCount(0);
          await expect(page.locator('[data-sign-in-state="working"]')).toHaveCount(
            0,
          );
          await expect(page.locator('[data-sign-in-state="failed"]')).toHaveCount(
            0,
          );
          expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
        });

        await test.step("Verify composer route unlocks with intact session", async () => {
          // Verified first session stays intact and settling is cleared: composer unlocks.
          await page.goto(`${srv.origin}/#/publish`, {
            waitUntil: "domcontentloaded",
          });
          await expect(
            page.locator('input[aria-label="Upload audio"]'),
          ).toBeAttached({ timeout: 5000 });
        });
      },
      async () => {
        state.verifyGate = null;
        state.audioGate = null;
        state.instrumentalGate = null;
        state.vocalsGate = null;
        releaseSecondSign?.("cancelled");
        releaseSecondSign = null;
        let cleanupErr: unknown = null;
        let hasCleanupErr = false;
        try {
          await page.unrouteAll({ behavior: "ignoreErrors" });
        } catch (err) {
          cleanupErr = err;
          hasCleanupErr = true;
        }
        try {
          await srv.close();
        } catch (err) {
          if (!hasCleanupErr) {
            cleanupErr = err;
            hasCleanupErr = true;
          }
        }
        if (hasCleanupErr) throw cleanupErr;
      },
    );
  });
}

test("Journey 2 fixture close resolves promptly with keep-alive socket and held PUT gate, and teardown preserves original test failure", async () => {
  let releaseAudio!: () => void;
  const state = {
    signedIn: true,
    publicResults: "on" as const,
    verifyGate: null as Promise<void> | null,
    audioGate: new Promise<void>((resolvePromise) => {
      releaseAudio = resolvePromise;
    }) as Promise<void> | null,
    instrumentalGate: null as Promise<void> | null,
    vocalsGate: null as Promise<void> | null,
    jobPhase: "admission",
    publishedInFeed: false,
    verifiedChallengeIds: [] as string[],
    publicResultsOnCalls: 0,
  };
  const srv = await startJourney2Fixture(state);
  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  let putReq: http.ClientRequest | null = null;

  try {
    // Establish an idle HTTP/1.1 keep-alive socket against the fixture server.
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const req = http.request(
        `${srv.origin}/api/capabilities`,
        { method: "GET", agent: keepAliveAgent },
        (res) => {
          res.resume();
          res.on("end", () => resolvePromise());
        },
      );
      req.on("error", rejectPromise);
      req.end();
    });

    // Open a PUT request whose server handler remains parked on state.audioGate.
    putReq = http.request(`${srv.origin}/api/uploads/${SUBMISSION_ID}/audio`, {
      method: "PUT",
      headers: {
        "content-length": String(srv.mp3.length),
        connection: "keep-alive",
      },
    });
    putReq.on("error", () => {});
    putReq.end(srv.mp3);

    await expect.poll(() => srv.media, { timeout: 5000 }).toContain("PUT audio");

    const startedAt = Date.now();
    await srv.close();
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1000);

    // Calling close() again after the server is already closed resolves immediately.
    await srv.close();
  } finally {
    releaseAudio();
    state.audioGate = null;
    putReq?.destroy();
    keepAliveAgent.destroy();
    await srv.close();
  }

  // Verify teardown error handling preserves the original test failure rather than masking it.
  const originalError = new Error("original test assertion failure");
  const cleanupError = new Error("teardown failure");
  await expect(
    runWithSafeCleanup(
      async () => {
        throw originalError;
      },
      async () => {
        throw cleanupError;
      },
    ),
  ).rejects.toBe(originalError);

  await expect(
    runWithSafeCleanup(
      async () => {},
      async () => {
        throw cleanupError;
      },
    ),
  ).rejects.toBe(cleanupError);
});
