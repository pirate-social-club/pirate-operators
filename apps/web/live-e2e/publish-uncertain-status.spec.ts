import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

const DIST_LIVE = resolve(
  fileURLToPath(new URL("../dist/live", import.meta.url)),
);
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
};

const COMMUNITY_ID = "0x" + "1".repeat(64);
const AUTHOR_ID = "0x" + "2".repeat(64);
const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const MOSS_ADDRESS = "0x" + "3".repeat(40);
const SUBMISSION_ID = "11111111-1111-4111-8111-111111111111";
const POST_ID = "0x" + "4".repeat(64);
const JOB_ID = `publication:${SUBMISSION_ID}`;
const TX_HASH = "0x" + "5".repeat(64);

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

async function startSongStatusFixture(state: {
  jobPhase: string;
  jobErrorCode: string | null;
  publishedInFeed: boolean;
  resumePosts: number;
  completed?: number;
  receipt?: { postedAt: number; publishedAt: number; observedAt: number };
  failReads?: boolean;
  failedReads?: number;
  /** A failing job read is answered only once this settles. */
  held?: Promise<void>;
}) {
  let origin = "";
  let masterUploaded = false;
  let seals = 0;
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
    if (p === "/api/public/community")
      return json(res, 200, { communityId: COMMUNITY_ID, name: "Harbor Lights" });
    if (p === "/api/session") {
      return json(res, 200, {
        authenticated: true,
        authorId: AUTHOR_ID,
        mossAddress: MOSS_ADDRESS,
        csrf: "fixture-csrf",
        publisher: true,
        creator: null,
        pendingConnection: null,
        publicResults: "off",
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
    if (p === "/api/profile/owner") {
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
    if (p === "/api/live/posts")
      return json(res, 200, { schema: "pirate.community-live-posts/1", communityId: COMMUNITY_ID, livePosts: [] });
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
                  title: "Midnight Harbor",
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
    if (p === "/api/uploads" && m === "POST") {
      return json(res, 200, { submissionId: SUBMISSION_ID, postId: POST_ID, state: "reserved" });
    }
    if (state.failReads && m === "GET" && (p === "/api/uploads" || p.endsWith("/stems")))
      return json(res, 503, { error: "community_service_unavailable" });
    if (p === "/api/uploads" && m === "GET") {
      return json(res, 200, {
        uploads: [
          {
            submissionId: SUBMISSION_ID,
            postId: POST_ID,
            title: "Midnight Harbor",
            state: masterUploaded ? "uploaded" : "reserved",
            jobId: seals > 0 ? JOB_ID : null,
          },
        ],
      });
    }
    if (p.endsWith("/audio") && m === "PUT") {
      masterUploaded = true;
      return json(res, 200, { uploaded: true });
    }
    if (p.endsWith("/stems") && m === "GET") return json(res, 200, { stems: [] });
    if (p.includes("/stems/")) {
      const slot = p.split("/").at(-1);
      let body = "";
      for await (const chunk of req) body += chunk;
      if (m === "POST") return json(res, 200, { stem: { slot, ...JSON.parse(body || "{}"), state: "reserved" } });
      return json(res, 200, { sealed: true });
    }
    if (p.endsWith("/seal") && m === "POST") {
      seals += 1;
      return json(res, 202, { jobId: JOB_ID, postId: POST_ID });
    }
    if (p.startsWith("/api/jobs/") && p.endsWith("/resume") && m === "POST") {
      state.resumePosts += 1;
      state.jobPhase = "catalog_reserve";
      state.jobErrorCode = null;
      return json(res, 200, { resuming: true });
    }
    if (p.startsWith("/api/jobs/") && m === "GET") {
      if (state.failReads) {
        state.failedReads = (state.failedReads ?? 0) + 1;
        await state.held;
        return json(res, 503, { error: "community_service_unavailable" });
      }
      const receipt = state.receipt;
      return json(res, 200, {
        schema: "pirate.publication-job-view/1",
        jobId: JOB_ID,
        submissionId: SUBMISSION_ID,
        postId: POST_ID,
        phase: state.jobPhase,
        resumable: state.jobPhase === "uncertain",
        errorCode: state.jobErrorCode,
        ...(receipt && {
          posted: true,
          ...receipt,
          steps: ["checking", "saving", "registering", "publishing"].map((key) => ({
            key, state: "done", startedAt: receipt.postedAt - 1_000,
          })),
        }),
        ...(state.completed === undefined
          ? {}
          : { progress: { completed: state.completed, total: 6 } }),
      });
    }
    if (p.endsWith("/proof")) {
      return json(res, 200, {
        schema: "pirate.community-publication-proof/1",
        transactionHash: TX_HASH,
        post: { communityId: COMMUNITY_ID, postId: POST_ID, authorId: AUTHOR_ID },
      });
    }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not_found" });
    const rel = p === "/" ? "/index.html" : p;
    try {
      const buf = await readFile(join(DIST_LIVE, rel));
      res.writeHead(200, { "content-type": MIME[extname(rel)] ?? "application/octet-stream" });
      res.end(buf);
    } catch {
      const idx = await readFile(join(DIST_LIVE, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(idx);
    }
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") origin = `http://127.0.0.1:${addr.port}`;
      resolvePromise();
    });
  });
  return {
    origin,
    seals: () => seals,
    close: () =>
      new Promise<void>((resolve) => {
        // The page can still poll during teardown. Stop accepting connections
        // before closing requests that are still active.
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function submitSong(page: import("@playwright/test").Page, origin: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/#/publish`, { waitUntil: "domcontentloaded" });
  const mp3 = tinyMp3Bytes();
  const makeFile = (name: string) => ({ name, mimeType: "audio/mpeg", buffer: mp3 });
  await page.locator('input[type="file"][aria-label="Upload audio"]').setInputFiles(makeFile("midnight-harbor.mp3"));
  await page.locator("#song-stem-instrumental").setInputFiles(makeFile("midnight-harbor-inst.mp3"));
  await page.locator("#song-stem-vocals").setInputFiles(makeFile("midnight-harbor-vox.mp3"));
  await page.locator("#song-track-title").fill("Midnight Harbor");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await page.locator("[data-posted-song]").waitFor({ timeout: 10000 });
}

const JARGON = /catalog|confirm|resume|check/i;

test("a song reads as posting from Post to View song, through server pauses, with no button to press", async ({
  page,
}) => {
  const state = {
    jobPhase: "pin_audio",
    jobErrorCode: null as string | null,
    publishedInFeed: false,
    resumePosts: 0,
    completed: 1,
  };
  const srv = await startSongStatusFixture(state);
  try {
    await submitSong(page, srv.origin);
    const posted = page.locator("[data-posted-song]");
    const heading = posted.getByRole("heading", { name: "Posting your song", exact: true });
    const read = (path: RegExp) => page.waitForResponse((reply) => path.test(reply.url()), { timeout: 6000 });
    await expect(heading).toBeVisible();

    // The server pauses at an unconfirmed step, then at the last one.
    for (const code of ["external_result_uncertain", "catalog_pending"]) {
      state.jobPhase = "uncertain";
      state.jobErrorCode = code;
      await read(/\/api\/jobs\//);
      await expect(posted).toHaveAttribute("data-posted-song-status", "reconciling", { timeout: 6000 });
      await expect(heading).toBeVisible();
      await expect(posted).not.toContainText(JARGON);
      // Close is the only control.
      await expect(posted.getByRole("button")).toHaveCount(1);
    }

    // The feed card says the same and cannot be dismissed while unresolved.
    await page.locator("[data-posted-song-close]").click();
    const card = page.locator("[data-pending-song]");
    await expect(card).toContainText("Posting your song.");
    await expect(card).not.toContainText(JARGON);
    await expect(card.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
    await page.locator("[data-pending-song-open-status]").click();

    // Published, but not in the feed yet: there is no song to view.
    state.jobPhase = "published";
    state.jobErrorCode = null;
    await read(/\/api\/feed/);
    await expect(heading).toBeVisible();
    await expect(posted.getByRole("link", { name: "View song" })).toHaveCount(0);
    const another = page.getByRole("button", { name: "Post another song", exact: true });
    await expect(another).toHaveCount(0);
    state.publishedInFeed = true;
    await expect(posted.getByRole("link", { name: "View song", exact: true })).toHaveAttribute(
      "href",
      `/#song-${POST_ID}`,
      { timeout: 6000 },
    );
    await expect(another).toHaveCount(0);
    expect(state.resumePosts).toBe(0);
  } finally {
    await srv.close();
  }
});

async function readUnlistedSong(page: import("@playwright/test").Page, origin: string) {
  const job = await page.waitForResponse(`${origin}/api/jobs/${encodeURIComponent(JOB_ID)}`);
  // Ignore the feed loaded on navigation. This read follows the job.
  const feed = await page.waitForResponse(`${origin}/api/feed`);
  expect(job.status()).toBe(200);
  expect(feed.status()).toBe(200);
  expect(await feed.json()).toMatchObject({ communityId: COMMUNITY_ID, posts: [] });
  const answer = await job.json();
  expect(answer).toMatchObject({
    jobId: JOB_ID, submissionId: SUBMISSION_ID, postId: POST_ID,
    phase: "published", resumable: false, errorCode: null,
  });
  return answer;
}

async function expectStillPosting(page: import("@playwright/test").Page) {
  const posted = page.locator("[data-posted-song]");
  await expect(posted).toHaveAttribute("data-posted-song-status", "reconciling");
  await expect(posted.getByRole("heading", { name: "Posting your song", exact: true })).toBeVisible();
  await expect(posted.getByRole("heading", { name: "Posted", exact: true })).toHaveCount(0);
  await expect(posted.getByText("It doesn’t show here yet.", { exact: true })).toHaveCount(0);
  await expect(posted.getByRole("link")).toHaveCount(0);
}

test("a published song the feed never shows stops blocking another post after a minute", async ({
  page,
}) => {
  const state = {
    jobPhase: "published",
    jobErrorCode: null as string | null,
    publishedInFeed: false,
    resumePosts: 0,
    completed: 6,
  };
  const srv = await startSongStatusFixture(state);
  try {
    await page.clock.install();
    const [job] = await Promise.all([readUnlistedSong(page, srv.origin), submitSong(page, srv.origin)]);
    expect(job.progress).toEqual({ completed: 6, total: 6 });
    expect(job).not.toHaveProperty("posted");
    const another = page.getByRole("button", { name: "Post another song", exact: true });
    await expectStillPosting(page);
    // Later reads of the same state must not start the minute again.
    await page.clock.runFor(45_000);
    await expectStillPosting(page);
    await expect(another).toHaveCount(0);
    await page.clock.runFor(16_000);
    await expect(another).toBeVisible();
    await expect(another).toBeEnabled();
    await expectStillPosting(page);
    await another.click();
    await expect(page.locator("#song-track-title")).toBeEditable();
    await expect(page.locator("#song-track-title")).toHaveValue("");
    expect(srv.seals()).toBe(1);
    expect(state.resumePosts).toBe(0);
  } finally {
    await srv.close();
  }
});

test("a published song the feed never shows says Posted a minute after its receipt", async ({
  page,
}) => {
  const postedAt = 100_000;
  const receipt = { postedAt, publishedAt: 101_000, observedAt: postedAt + 59_999 };
  const state = {
    jobPhase: "published",
    jobErrorCode: null,
    publishedInFeed: false,
    resumePosts: 0,
    receipt,
  };
  const srv = await startSongStatusFixture(state);
  try {
    const [first] = await Promise.all([readUnlistedSong(page, srv.origin), submitSong(page, srv.origin)]);
    expect(first).toMatchObject({ posted: true, ...receipt });
    const another = page.getByRole("button", { name: "Post another song", exact: true });
    await expectStillPosting(page);
    await expect(another).toBeVisible();
    await expect(another).toBeEnabled();

    receipt.observedAt = postedAt + 60_000;
    const [next] = await Promise.all([
      readUnlistedSong(page, srv.origin),
      page.evaluate(() => window.dispatchEvent(new Event("online"))),
    ]);
    expect(next).toMatchObject({ posted: true, ...receipt });
    await expect(page.getByRole("heading", { name: "Posted", exact: true })).toBeVisible();
    await expect(page.getByText("It doesn’t show here yet.", { exact: true })).toBeVisible();
    await expect(page.locator("[data-posted-song]").getByRole("link")).toHaveCount(0);
    await expect(another).toBeVisible();
    await expect(another).toBeEnabled();
    await another.click();
    await expect(page.locator("#song-track-title")).toBeEditable();
    await expect(page.locator("#song-track-title")).toHaveValue("");
    expect(srv.seals()).toBe(1);
    expect(state.resumePosts).toBe(0);
  } finally {
    await srv.close();
  }
});

test("unanswered status reads say so and recover by themselves when the connection returns", async ({
  page,
}) => {
  const state = {
    jobPhase: "publication",
    jobErrorCode: null as string | null,
    publishedInFeed: false,
    resumePosts: 0,
    completed: 4,
    failReads: false,
    failedReads: 0,
    held: undefined as Promise<void> | undefined,
  };
  const srv = await startSongStatusFixture(state);
  const online = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
  try {
    await submitSong(page, srv.origin);
    const posted = page.locator("[data-posted-song]");
    const heading = posted.getByRole("heading", { name: "Posting your song", exact: true });
    await expect(heading).toBeVisible();
    state.failReads = true;
    // Each return to online reads at once instead of waiting out the slower timer.
    for (let reads = 1; reads <= 3; reads++) {
      await expect
        .poll(async () => {
          await online();
          return state.failedReads;
        })
        .toBeGreaterThanOrEqual(reads);
    }
    await expect(posted).toContainText("Can’t reach the server. Still trying.");
    await expect(heading).toBeVisible();
    await expect(posted.getByRole("button")).toHaveCount(1);

    // After three failures the next timed read is over twenty seconds away. The
    // connection returns while one more read is running, and that one still fails.
    let release = () => {};
    state.held = new Promise((resolve) => { release = resolve; });
    const before = state.failedReads;
    await expect
      .poll(async () => {
        await online();
        return state.failedReads;
      })
      .toBeGreaterThan(before);
    state.failReads = false;
    state.jobPhase = "published";
    state.publishedInFeed = true;
    await online();
    release();
    await expect(posted.getByRole("link", { name: "View song", exact: true })).toBeVisible({
      timeout: 5000,
    });
    await expect(posted).not.toContainText("Can’t reach the server");
    expect(state.resumePosts).toBe(0);
  } finally {
    await srv.close();
  }
});

test("reopening the page while its first status read fails still ends at View song", async ({
  page,
}) => {
  const state = {
    jobPhase: "uncertain",
    jobErrorCode: "external_result_uncertain" as string | null,
    publishedInFeed: false,
    resumePosts: 0,
    completed: 4,
    failReads: false,
    failedReads: 0,
  };
  const srv = await startSongStatusFixture(state);
  try {
    await submitSong(page, srv.origin);
    state.failReads = true;
    await page.reload({ waitUntil: "domcontentloaded" });
    const posted = page.locator("[data-posted-song]");
    await expect(
      posted.getByRole("heading", { name: "Posting your song", exact: true }),
    ).toBeVisible({ timeout: 10000 });
    expect(state.failedReads).toBeGreaterThan(0);
    state.failReads = false;
    state.jobPhase = "published";
    state.jobErrorCode = null;
    state.publishedInFeed = true;
    await expect(posted.getByRole("link", { name: "View song", exact: true })).toBeVisible({
      timeout: 10000,
    });
    expect(state.resumePosts).toBe(0);
  } finally {
    await srv.close();
  }
});

for (const [name, code, reason] of [
  ["a music match", "recognition_music_match", "It matches an existing recording."],
  ["an unresolved audio check", "recognition_original_unresolved", "The audio check didn’t finish."],
] as const) test(`${name} ends the wait without retrying or showing provider details`, async ({ page }) => {
  const state = {
    jobPhase: "catalog_reserve",
    jobErrorCode: null as string | null,
    publishedInFeed: false,
    resumePosts: 0,
  };
  const srv = await startSongStatusFixture(state);
  try {
    await submitSong(page, srv.origin);
    const posted = page.locator("[data-posted-song]");
    await expect(posted).toBeVisible();
    state.jobErrorCode = code;
    state.jobPhase = "failed";
    await expect(posted).toContainText(reason, { timeout: 6000 });
    await expect(posted).not.toContainText(/recognition_|confirm|catalog/i);
    await expect(posted.getByRole("button", { name: /resume|retry|view song/i })).toHaveCount(0);
    await page.locator("[data-posted-song-close]").click();
    const card = page.locator("[data-pending-song]");
    await expect(card).toContainText(reason);
    await expect(card.getByRole("button", { name: "Dismiss" })).toBeVisible();
    await page.locator("[data-pending-song-open-status]").click();
    await expect(posted).toContainText(reason);
    expect(state.resumePosts).toBe(0);
  } finally {
    await srv.close();
  }
});
