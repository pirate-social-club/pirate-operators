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
}) {
  let origin = "";
  let masterUploaded = false;
  let sealed = false;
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
    if (p === "/api/uploads" && m === "GET") {
      return json(res, 200, {
        uploads: [
          {
            submissionId: SUBMISSION_ID,
            postId: POST_ID,
            title: "Midnight Harbor",
            state: masterUploaded ? "uploaded" : "reserved",
            jobId: sealed ? JOB_ID : null,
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
      sealed = true;
      return json(res, 202, { jobId: JOB_ID, postId: POST_ID });
    }
    if (p.startsWith("/api/jobs/") && p.endsWith("/resume") && m === "POST") {
      state.resumePosts += 1;
      state.jobPhase = "catalog_reserve";
      state.jobErrorCode = null;
      return json(res, 200, { resuming: true });
    }
    if (p.startsWith("/api/jobs/") && m === "GET") {
      return json(res, 200, {
        schema: "pirate.publication-job-view/1",
        jobId: JOB_ID,
        submissionId: SUBMISSION_ID,
        postId: POST_ID,
        phase: state.jobPhase,
        resumable: state.jobPhase === "uncertain",
        errorCode: state.jobErrorCode,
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
  await page.locator("[data-composer-forward]").click();
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await page.locator("[data-posted-song]").waitFor({ timeout: 10000 });
}

test("uncertain catalog_pending and external_result_uncertain use neutral waiting copy and transition to published with zero manual resume", async ({
  page,
}) => {
  const state = {
    jobPhase: "uncertain",
    jobErrorCode: "catalog_pending" as string | null,
    publishedInFeed: false,
    resumePosts: 0,
  };
  const srv = await startSongStatusFixture(state);
  try {
    await submitSong(page, srv.origin);

    // 1. catalog_pending in PostedSong: neutral waiting copy, single optional Check and resume
    await expect(page.getByRole("heading", { name: "Waiting for confirmation" })).toBeVisible();
    await expect(page.getByText("Catalog confirmation is still pending.")).toBeVisible();
    await expect(page.getByText("Processing paused")).toHaveCount(0);
    await expect(page.getByText("Nothing was duplicated")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Check and resume" })).toHaveCount(1);

    // Close to feed -> PendingSongs shows neutral status and protects unresolved job from Dismiss
    await page.locator("[data-posted-song-close]").click();
    const card = page.locator("[data-pending-song]");
    await expect(card).toContainText("Catalog confirmation is still pending.");
    await expect(card.getByRole("button", { name: "Dismiss" })).toHaveCount(0);

    // 2. external_result_uncertain on feed and PostedSong
    state.jobErrorCode = "external_result_uncertain";
    await expect(card).toContainText("Waiting for publishing confirmation.", { timeout: 6000 });
    await expect(card.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
    await page.locator("[data-pending-song-open-status]").click();
    await expect(page.getByText("A publishing step has not confirmed yet.")).toBeVisible();
    await expect(page.getByText("Processing paused")).toHaveCount(0);

    // 3. Later catalog_confirm catalog_pending -> automatic transition to published with ZERO manual /resume POSTs
    state.jobErrorCode = "catalog_pending";
    await expect(page.getByText("Catalog confirmation is still pending.")).toBeVisible({ timeout: 6000 });
    state.jobPhase = "published";
    state.jobErrorCode = null;
    state.publishedInFeed = true;
    await expect(page.getByRole("heading", { name: "Published" })).toBeVisible({ timeout: 6000 });
    expect(state.resumePosts).toBe(0);
  } finally {
    await srv.close();
  }
});

test("optional Check and resume button invokes POST /resume once and returns to processing", async ({
  page,
}) => {
  const state = {
    jobPhase: "uncertain",
    jobErrorCode: "external_result_uncertain" as string | null,
    publishedInFeed: false,
    resumePosts: 0,
  };
  const srv = await startSongStatusFixture(state);
  try {
    await submitSong(page, srv.origin);
    const resumeBtn = page.locator('[data-posted-song] button:has-text("Check and resume")');
    await expect(resumeBtn).toHaveCount(1);
    await resumeBtn.click();
    await expect(page.getByRole("heading", { name: "Processing your song" })).toBeVisible({ timeout: 5000 });
    expect(state.resumePosts).toBe(1);
  } finally {
    await srv.close();
  }
});

for (const [name, code, reason] of [
  ["a music match", "recognition_music_match", "The audio matched an existing recording. Nothing was published."],
  ["an unresolved audio check", "recognition_original_unresolved", "We couldn't check this song's audio. Nothing was published."],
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
    await expect(posted).not.toContainText(/recognition_|waiting for confirmation/i);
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
