// How soon Study, Dance and the Wallet can be used when the server answers as
// slowly as it was measured on a real installation on 24 December 2026.
// Ways it can fail:
// 1. A page waits for the full answer about the community, which asks the chain.
// 2. Reads that need nothing from each other wait in a row.
// 3. New dance is offered before the server has allowed this member to post, or
//    stays when the full answer then says that nobody may.
// 4. The wallet shows an amount that its own read has not brought.
// 5. The two answers disagree: the later one takes an opened wallet away, also
//    in the middle of a Send, whose result then has no place.
// 6. New dance was refused before posting became possible, and stays away.
// 7. A read that left before the session was known shows a member's content to
//    somebody else, or to nobody signed in.
// 8. An early answer from before a sign-in is taken for the member who has just
//    signed in: they are signed out again at once, or see an error.
// 9. The code of the page waits until the application has run.
// 10. A window that comes to the front while the first answer about the session
//    is on its way starts a second one, and the page waits for that.
// 11. Notifications are asked for beside an open practice page, which does not
//    show them, or are never asked for once that page is closed.
// 12. A page counts on one early answer coming before another, and fails for good
//    when they come the other way round.
// Every run writes its request times to <page>-<run>.json. The bodies are
// fixtures, so this measures the page and not the server.
import { devices, expect, test, type Locator, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fixtureOwner } from "./account-fixture.ts";
import { holdFullAnswer, openingAnswer } from "./capabilities-fixture.ts";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../packages/protocol/records.ts";

const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
test.use(phone);

const origin = "https://speed-community.example";
const hex = (digit: string, length = 64) => "0x" + digit.repeat(length);
const communityId = hex("2"), postId = hex("3"), authorId = hex("8");
const accountId = "11111111-1111-4111-8111-111111111111", address = hex("7", 40);
const song = { chainId: 6343, postsContract: hex("1", 40), communityId, postId, lyricRevision: 1 };
const songKey = songKeyOf({ chainId: song.chainId, posts: song.postsContract as `0x${string}`,
  communityId: communityId as `0x${string}`, postId: postId as `0x${string}` });

/** Milliseconds, measured on the installation. Unnamed reads take 200. Four are
 * estimates: the measured time, less the share the server tests save on it (the
 * song, an open lesson, the list opened again, and the preflight, which was
 * never measured itself and counted as the capability read before). */
const TIMES: Record<string, number> = {
  "/.well-known/pirate-client.json": 480,
  "/api/public/community": 480,
  "/api/session": 640,
  "/api/capabilities": 2800,
  "/api/capabilities/opening": 500,
  "/api/study/song": 280,
  "GET /api/study/lessons": 300,
  "POST /api/study/lessons": 2000,
  "/api/profile/owner": 370,
  "/api/dance/catalogue": 1180,
  [`/api/media/songs/${postId}`]: 1160,
  "/api/media/capability": 2700,
  [`/api/media/songs/${postId}/preflight`]: 1100,
  "/api/rewards/wallet": 460,
};
/** Opened again within 90 s. */
const AGAIN: Record<string, number> = { "/api/dance/catalogue": 290 };
/** One file of the application over the measured line, in a new browser. */
const COLD_FILE = 250;

const full = {
  schema: "pirate.community-capabilities/1",
  membership: false, signIn: true, creatorConnection: false, upload: false, publication: false,
  policyVersion: "fixture", rewards: true, study: true, studyRuntime: "private-v5", learningServiceMode: "internal",
  publicVideo: true, publicVideoPublishing: true,
  dance: {
    version: "pirate.dance-capability/2", communityId, captureProfile: "private-v2",
    media: { version: "pirate.community-media/1", purpose: "private-review", policyVersion: "pirate.dance-private/1", maximumBytes: 50 * 1024 * 1024 },
  },
};
const samples = 20 * 48_000;
const lesson = () => ({
  schema: "pirate.study.lesson/1", kind: "say-it-back", lessonId: "22222222-2222-4222-8222-222222222222", song,
  startedAt: Date.now(), expiresAt: Date.now() + 3_600_000, completedAt: null, status: "active", completionReason: null, lastAttempt: null,
  current: {
    line: { ...song, lineId: hex("4"), lineVersion: 1, text: "Hold me close", language: "en", manifestDigest: hex("5") },
    presentationNumber: 1, takeNumber: 1, attempt: null,
  },
  progress: { total: 4, resolved: 0, mastered: 0, presentations: 0, presentationCap: 12, firstPassGraded: 0, firstPassCorrect: 0 },
  qualification: "not_evaluated",
});

async function serve(page: Page) {
  const state = { cold: true, began: 0, started: false, out: false, rows: [] as { path: string; from: number; to: number }[],
    files: [] as { path: string; from: number; to: number }[] };
  const bodies: Record<string, () => object | null> = {
    "/.well-known/pirate-client.json": () => ({
      schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin, apiBase: "/api",
      protocolVersions: [1], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [], publicVideo: true,
    }),
    "/api/public/community": () => ({ communityId, name: "Speed fixture", posts: [{
      manifest: { schema: "pirate.community-post/2", ...song, authorId, title: "Fixture song", rating: "general", language: "en" },
      audioUrl: "/fixture.mp3", postUrl: "/posts/fixture", lyricsText: "Hold me close",
      practice: { chainId: song.chainId, postsContract: song.postsContract, lyricRevision: song.lyricRevision },
    }] }),
    "/api/session": () => ({
      authenticated: true, authorId, mossAddress: address, csrf: "fixture-csrf", creator: null,
      pendingConnection: null, publicResults: "unavailable", publisher: false,
    }),
    "/api/capabilities": () => full,
    "/api/capabilities/opening": () => openingAnswer(full),
    "/api/study/song": () => song,
    "GET /api/study/lessons": () => (state.started ? lesson() : null),
    "POST /api/study/lessons": () => { state.started = true; return lesson(); },
    "/api/profile/owner": () => fixtureOwner(communityId, accountId, authorId),
    [`/api/dance/songs/${postId}`]: () => ({ version: "pirate.dance-song-key/1", communityId, accountId, postId, songKey, bindingOnly: true }),
    "/api/dance/catalogue": () => ({
      version: "pirate.dance-catalogue/1", communityId, accountId, owner: false, cursor: null,
      consent: { version: "fixture", text: "Fixture", termsHash: hex("a"), publicityPolicyHash: hex("b"), admission: "admitted" },
      choices: [{ communityId, songKey, songRevision: 1, audioSha256: hex("e"), reference: { id: "dance_1", revision: 1 }, offerId: null,
        title: "Fixture song", durationMs: 7000, playback: "ready", recordingAllowed: true }],
    }),
    [`/api/media/songs/${postId}`]: () => ({
      version: "pirate.community-video-song-facts/1", communityId, postId, postRevision: 1, songKey, songRevision: 1,
      audioRevision: 1, audioSha256: hex("e"), durationSamples: samples, title: "Fixture song", audioUrl: "/fixture.mp3",
    }),
    "/api/media/capability": () => ({ publicPosting: { allowed: true, reason: "" }, privateReview: { allowed: true, reason: "" } }),
    [`/api/media/songs/${postId}/preflight`]: () => ({
      state: "ready", song_post_id: postId, audio_revision: 1, canonical_duration_samples: samples,
      interval_policy: { min_clip_duration_samples: 6 * 48_000, max_clip_duration_samples: 30 * 48_000, policy_revision: 1, sample_rate_hz: 48_000 },
      interval: null,
    }),
    "/api/rewards/wallet": () => ({
      schema: "pirate.learner-wallet/1", accountId, address, chainId: 6343, token: hex("6", 40), decimals: 6,
      balanceAtomic: "180000", operator: false, practiceOnly: true, drawings: [],
    }),
    "/api/rewards/credits": () => ({ object: "reward_credit_list", accountId, items: [], next_cursor: null }),
    "/api/rewards/offers": () => ({ practiceOnly: true, offers: [] }),
    "/api/notifications": () => ({ items: [] }),
    "/api/media/feed": () => ({ version: MEDIA_VERSION, cursor: null, items: [{
      id: "00000000-0000-4000-8000-000000000001", songKey, songRevision: 1, title: "Fixture song",
      readyAt: Date.now(), playbackUrl: "/api/media/00000000-0000-4000-8000-000000000001/playback", durationMs: 4000,
    }] }),
  };
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname, named = `${request.method()} ${path}`;
    // The video itself is never there, and never fails either.
    if (path.endsWith("/playback")) return;
    if (path.startsWith("/api/") || path.startsWith("/.well-known/")) {
      // A read left over from the cold run stays with that run.
      const { began, rows, out } = state, from = Date.now() - began;
      await new Promise((done) => setTimeout(done, (state.cold ? undefined : AGAIN[path]) ?? TIMES[named] ?? TIMES[path] ?? 200));
      rows.push({ path: named, from, to: Date.now() - began });
      if (out && ["/api/session", "/api/profile/owner", "/api/rewards/wallet", "/api/rewards/credits"].includes(path))
        return route.fulfill({ status: 401, json: { error: "session_required" } }).catch(() => undefined);
      const body = bodies[named] ?? bodies[path];
      return route.fulfill(body ? { json: body() } : { status: 404, json: { error: "not_found" } }).catch(() => undefined);
    }
    const { began, files } = state, from = Date.now() - began;
    if (state.cold) await new Promise((done) => setTimeout(done, COLD_FILE));
    files.push({ path, from, to: Date.now() - began });
    const file = resolve("dist/live", path.startsWith("/app/assets/") ? path.slice(1) : "index.html");
    return route.fulfill({
      contentType: ({ ".js": "application/javascript", ".css": "text/css" } as Record<string, string>)[extname(file)] ?? "text/html",
      body: await readFile(file),
    }).catch(() => undefined);
  });
  return state;
}

/** Only the wallet's own window is stood in for. */
async function serveWallet(page: Page) {
  const manifest = JSON.parse(await readFile("dist/live/.vite/manifest.json", "utf8")) as Record<string, { file: string }>;
  const wallet = Object.entries(manifest).find(([name]) => name.includes("@megaeth-labs/wallet-sdk"))![1].file;
  await page.route(`${origin}/${wallet}`, (route) => route.fulfill({
    contentType: "application/javascript",
    body: `export const mega = { async initialise(){}, async status(){return {status:"disconnected"}},
      async connect(){return {address:"${address}"}}, async signMessage(){return {status:"success",signature:"fixture-sign-in"}} };`,
  }));
}

/** `waitFor` looks only every half second in the end, which is no measure. */
async function shown(what: Locator) {
  while (!(await what.isVisible())) await new Promise((done) => setTimeout(done, 20));
}

const PAGES = [
  { name: "study", path: `/?study=${postId}`, usable: (page: Page) => page.getByText("Hold me close").first() },
  { name: "dance", path: `/dance/${communityId}/posts/${postId}`, usable: (page: Page) => page.getByRole("button", { name: /^Open Dance 1/ }) },
  { name: "wallet", path: "/wallet", usable: (page: Page) => page.getByText("$0.18").first() },
  { name: "home", path: "/", usable: (page: Page) => page.locator("[data-media-post]").first() },
  { name: "song", path: `/#song-${postId}`, usable: (page: Page) => page.getByRole("link", { name: "Study", exact: true }).first() },
] as const;

/** What each page asks for beside the session. */
const EARLY: Record<string, string[] | undefined> = {
  wallet: ["/api/rewards/wallet", "/api/rewards/credits"], home: ["/api/media/feed"],
};

for (const { name, path, usable } of PAGES)
  test(name === "study" ? "study opens with a measured time" : `${name} can be used before the full answer about the community`, async ({ page }, info) => {
    const state = await serve(page), late: string[] = [];
    for (const run of ["cold", "warm"] as const) {
      await page.goto("about:blank");
      Object.assign(state, { cold: run === "cold", rows: [], files: [], began: Date.now() });
      await page.goto(origin + path, { waitUntil: "commit" });
      await shown(usable(page));
      const usableMs = Date.now() - state.began, before = state.rows.map((row) => row.path);
      let newDanceMs: number | undefined;
      if (name === "dance") {
        await shown(page.getByRole("button", { name: "New dance" }));
        newDanceMs = Date.now() - state.began;
        // Offering to post waits for the server's own check of this member and song.
        expect(state.rows.map((row) => row.path)).toContain(`POST /api/media/songs/${postId}/preflight`);
      }
      const measured = { page: name, run, usableMs, newDanceMs, requests: [...state.rows].sort((a, b) => a.from - b.from) };
      console.log("practice-speed " + JSON.stringify(measured));
      await writeFile(info.outputPath(`${name}-${run}.json`), JSON.stringify(measured, null, 2));
      if (name === "wallet") expect(before).toContain("GET /api/rewards/wallet");
      const reads = (read: string) => state.rows.filter((row) => row.path === `GET ${read}`);
      // Nothing of these waits for the session, and nothing is asked for twice.
      for (const read of EARLY[name] ?? []) {
        expect(reads(read), read).toHaveLength(1);
        expect(reads(read)[0]!.from, read).toBeLessThan(reads("/api/session")[0]?.to ?? Infinity);
      }
      // Study does not wait for that answer either, but its own reads take longer:
      // after a new lesson the session is asked for again.
      if (name !== "study" && before.includes("GET /api/capabilities")) late.push(run);
    }
    expect(late).toEqual([]);
  });

// Rewards are chosen but do not work now, so the full answer has no `rewards`. An
// older server does not even say that they are chosen.
for (const said of ["chosen", "nothing"] as const)
  for (const during of ["looking at it", "a Send"] as const)
    test(`an opened wallet stays when the full answer has no rewards and says ${said}, during ${during}`, async ({ page }) => {
      const state = await serve(page), hash = hex("a");
      state.cold = false;
      const { rewards: _none, ...without } = full;
      const answer = await holdFullAnswer(page, origin, () => ({ json: { ...without, ...(said === "chosen" ? { rewardsPage: true } : {}) } }));
      // The wallet takes the request and answers only when the test lets it.
      let confirm!: () => void, sends = 0;
      const confirmed = new Promise<void>((done) => { confirm = done; });
      await page.route("**/__fixture/send", async (route) => {
        sends++;
        await confirmed;
        await route.fulfill({ json: { status: "approved", receipt: { chainId: 6343, transactionHash: hash, status: "success" } } });
      });
      const manifest = JSON.parse(await readFile("dist/live/.vite/manifest.json", "utf8")) as Record<string, { file: string }>;
      const wallet = Object.entries(manifest).find(([name]) => name.includes("@megaeth-labs/wallet-sdk"))![1].file;
      await page.route(`${origin}/${wallet}`, (route) => route.fulfill({
        contentType: "application/javascript",
        body: `const account = { status: "connected", network: "testnet", address: "${address}" };
          export const mega = { async initialise(){}, async status(){ return account }, async connect(){ return account },
            async send(){ return (await fetch("/__fixture/send")).json() } };`,
      }));
      await page.goto(origin + "/wallet");
      const balance = page.getByText("$0.18").first(), send = page.getByRole("button", { name: "Send", exact: true }),
        dialog = page.getByRole("dialog", { name: /^Send/ });
      await expect(balance).toBeVisible();
      if (during === "a Send") {
        await send.click();
        await dialog.getByRole("button", { name: "Continue in wallet", exact: true }).click();
        await expect.poll(() => sends).toBe(1);
      }
      await answer();
      // Long enough for the page to have taken the answer in.
      await page.waitForTimeout(500);
      await expect(page.locator("[data-member-wallet]")).toHaveCount(0);
      if (during === "a Send") {
        await expect(dialog).toBeVisible();
        confirm();
        await expect(dialog.locator(`a[href*="${hash}"]`)).toBeVisible();
        expect(sends).toBe(1);
      } else {
        await expect(balance).toBeVisible();
        await expect(send).toBeEnabled();
      }
    });

test("New dance is asked about again when posting becomes possible after a refusal", async ({ page }) => {
  const state = await serve(page);
  state.cold = false;
  const answer = await holdFullAnswer(page, origin, () => ({ json: full }));
  let asked = 0, refusing = true;
  await page.route(`${origin}/api/media/songs/${postId}/preflight`, (route) => {
    asked++;
    return refusing
      ? route.fulfill({ status: 403, json: { error: "media_public_posting_not_permitted" } })
      : route.fulfill({ json: { state: "ready", song_post_id: postId, canonical_duration_samples: samples } });
  });
  await page.goto(`${origin}/dance/${communityId}/posts/${postId}`);
  await expect(page.getByRole("button", { name: /^Open Dance 1/ })).toBeVisible();
  await expect.poll(() => asked).toBe(1);
  const button = page.getByRole("button", { name: "New dance" });
  await expect(button).toHaveCount(0);
  refusing = false;
  await answer();
  await expect(button).toBeVisible();
  expect(asked).toBe(2);
});

test("New dance goes again when the full answer says that nobody may post", async ({ page }) => {
  const state = await serve(page);
  state.cold = false;
  const answer = await holdFullAnswer(page, origin, () => ({ json: { ...full, publicVideoPublishing: false } }));
  await page.goto(`${origin}/dance/${communityId}/posts/${postId}`);
  const button = page.getByRole("button", { name: "New dance" });
  await expect(button).toBeVisible();
  await answer();
  await expect(button).toHaveCount(0);
});

for (const who of ["nobody", "another account"] as const)
  test(`what a dance page asked early is not shown when the session is ${who}'s`, async ({ page }) => {
    const state = await serve(page);
    state.cold = false;
    let answer!: () => void, asked = false;
    const held = new Promise<void>((done) => { answer = done; });
    await page.route(`${origin}/api/session`, async (route) => {
      asked = true;
      await held;
      return who === "nobody"
        ? route.fulfill({ status: 401, json: { error: "session_required" } })
        : route.fulfill({ json: { authenticated: true, authorId: hex("9"), mossAddress: hex("4", 40), csrf: "other-csrf",
            creator: null, pendingConnection: null, publicResults: "unavailable", publisher: false } });
    });
    const owner = page.waitForResponse(`${origin}/api/profile/owner`);
    await page.goto(`${origin}/dance/${communityId}/posts/${postId}`);
    await owner;
    expect(asked).toBe(true);
    const dance = page.getByRole("button", { name: /^Open Dance 1/ });
    await page.waitForTimeout(500);
    await expect(dance).toHaveCount(0);
    answer();
    if (who === "nobody") await expect(page.getByRole("button", { name: /sign in/i }).first()).toBeVisible();
    await page.waitForTimeout(1000);
    await expect(dance).toHaveCount(0);
    expect(state.rows.map((row) => row.path)).not.toContain("GET /api/dance/catalogue");
  });

test("a member who opens a dance link signed out and signs in at once sees its dances", async ({ page }) => {
  const state = await serve(page);
  Object.assign(state, { cold: false, out: true });
  await serveWallet(page);
  await page.route(`${origin}/api/auth/challenge`, (route) =>
    route.fulfill({ json: { id: "fixture-challenge", message: "Fixture sign-in" } }));
  await page.route(`${origin}/api/auth/verify`, (route) => {
    state.out = false;
    return route.fulfill({ json: { authenticated: true, csrf: "fixture-csrf" } });
  });
  // The refusal that left before the page knew the visitor.
  const refused = page.waitForResponse(`${origin}/api/profile/owner`);
  await page.goto(`${origin}/dance/${communityId}/posts/${postId}`);
  expect((await refused).status()).toBe(401);
  await page.getByRole("button", { name: /sign in/i }).first().click();
  await expect(page.getByRole("button", { name: /^Open Dance 1/ })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByRole("button", { name: /^Open Dance 1/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /sign in/i })).toHaveCount(0);
  await expect(page.getByText("You were signed out")).toHaveCount(0);
});

for (const early of ["another account's", "refused"] as const)
  test(`an early owner answer that is ${early} is asked for again`, async ({ page }) => {
    const state = await serve(page);
    state.cold = false;
    let asked = 0;
    await page.route(`${origin}/api/profile/owner`, (route) => {
      if (++asked > 1) return route.fallback();
      return early === "refused"
        ? route.fulfill({ status: 401, json: { error: "session_required" } })
        : route.fulfill({ json: fixtureOwner(communityId, accountId, hex("9")) });
    });
    await page.goto(`${origin}/dance/${communityId}/posts/${postId}`);
    await expect(page.getByRole("button", { name: /^Open Dance 1/ })).toBeVisible();
    expect(asked).toBeGreaterThan(1);
  });

test("each opening read leaves once, although it left before the application was there", async ({ page }) => {
  const state = await serve(page);
  state.began = Date.now();
  await page.goto(`${origin}/dance/${communityId}/posts/${postId}`);
  await expect(page.getByRole("button", { name: /^Open Dance 1/ })).toBeVisible();
  for (const path of ["/api/session", "/.well-known/pirate-client.json", "/api/public/community", "/api/capabilities/opening"])
    expect(state.rows.filter((row) => row.path === `GET ${path}`), path).toHaveLength(1);
});

test("a window that comes to the front does not ask for the session again before its first answer", async ({ page }) => {
  const state = await serve(page);
  state.cold = false;
  let answer!: () => void, asked = 0;
  const held = new Promise<void>((done) => { answer = done; });
  await page.route(`${origin}/api/session`, async (route) => {
    asked++;
    await held;
    return route.fallback();
  });
  const community = page.waitForResponse(`${origin}/api/public/community`);
  await page.goto(`${origin}/dance/${communityId}/posts/${postId}`);
  await community;
  await page.waitForTimeout(500);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(200);
  expect(asked).toBe(1);
  answer();
  const dance = page.getByRole("button", { name: /^Open Dance 1/ });
  await expect(dance).toBeVisible();
  // Afterwards it does: somebody else may have signed in meanwhile.
  await page.route(`${origin}/api/session`, (route) => {
    asked++;
    return route.fulfill({ status: 401, json: { error: "session_required" } });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => asked).toBe(2);
  await expect(dance).toHaveCount(0);
});

// A real first visit: the page's code comes after the session's answer, and the
// browser then says that the page is shown.
for (const { name, path, usable } of PAGES) {
  const code = ({ dance: /\/dance-pages-[\w-]{8}\.js$/, wallet: /\/rewards-[\w-]{8}\.js$/ } as Record<string, RegExp>)[name];
  if (code) test(`${name} asks for the session once when its code comes after the answer`, async ({ page }) => {
    const state = await serve(page);
    state.cold = false;
    const session = page.waitForResponse(`${origin}/api/session`);
    await page.route(code, async (route) => {
      await (await session).finished();
      await new Promise((done) => setTimeout(done, 500));
      return route.fallback();
    });
    await page.goto(origin + path, { waitUntil: "commit" });
    await expect(usable(page)).toBeVisible();
    await page.waitForFunction(() => document.readyState === "complete");
    await page.waitForTimeout(500);
    expect(state.rows.filter((row) => row.path === "GET /api/session")).toHaveLength(1);
  });
}

test("notifications are asked for once a dance page is closed", async ({ page }) => {
  const state = await serve(page);
  state.cold = false;
  const reads = (path: string) => state.rows.filter((row) => row.path === `GET ${path}`).length;
  await page.goto(`${origin}/dance/${communityId}/posts/${postId}`);
  await expect(page.getByRole("button", { name: /^Open Dance 1/ })).toBeVisible();
  await expect.poll(() => reads("/api/capabilities")).toBe(1);
  await page.waitForTimeout(1000);
  expect(reads("/api/notifications")).toBe(0);
  await page.getByRole("button", { name: "Back", exact: true }).first().click();
  await expect.poll(() => reads("/api/notifications")).toBe(1);
});

const otherWallet = {
  schema: "pirate.learner-wallet/1", accountId: "33333333-3333-4333-8333-333333333333", address: hex("4", 40),
  chainId: 6343, token: hex("6", 40), decimals: 6, balanceAtomic: "990000", operator: false, practiceOnly: true, drawings: [],
};
for (const early of ["another account's", "refused"] as const)
  test(`an early wallet answer that is ${early} is not shown and is asked for again`, async ({ page }) => {
    const state = await serve(page);
    state.cold = false;
    const named: (string | undefined)[] = [];
    await page.addInitScript(() => {
      const seen = window as unknown as { sawOther: boolean };
      seen.sawOther = false;
      new MutationObserver(() => {
        if (document.body?.textContent?.includes("0.99")) seen.sawOther = true;
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    await page.route(`${origin}/api/rewards/wallet`, (route) => {
      named.push(route.request().headers()["x-csrf-token"]);
      if (named.length > 1) return route.fallback();
      return early === "refused"
        ? route.fulfill({ status: 401, json: { error: "session_required" } })
        : route.fulfill({ json: otherWallet });
    });
    await page.goto(`${origin}/wallet`);
    await expect(page.getByText("$0.18").first()).toBeVisible();
    // The second question names the session, so the server refuses a changed one.
    expect(named).toEqual([undefined, "fixture-csrf"]);
    expect(await page.evaluate(() => (window as unknown as { sawOther: boolean }).sawOther)).toBe(false);
    await expect(page.getByRole("link", { name: "Sign in again" })).toHaveCount(0);
  });

test("a visitor who opens the wallet signed out and signs in at once sees it", async ({ page }) => {
  const state = await serve(page);
  Object.assign(state, { cold: false, out: true });
  await serveWallet(page);
  await page.route(`${origin}/api/auth/challenge`, (route) =>
    route.fulfill({ json: { id: "fixture-challenge", message: "Fixture sign-in" } }));
  await page.route(`${origin}/api/auth/verify`, (route) => {
    state.out = false;
    return route.fulfill({ json: { authenticated: true, csrf: "fixture-csrf" } });
  });
  // The wallet is refused before the page knows that nobody is signed in.
  const refused = page.waitForResponse(`${origin}/api/rewards/wallet`);
  await page.route(`${origin}/api/session`, async (route) => {
    if (state.out) await refused;
    return route.fallback();
  });
  await page.goto(`${origin}/wallet`);
  expect((await refused).status()).toBe(401);
  await page.getByRole("main").getByRole("button", { name: /sign in/i }).first().click();
  await expect(page.getByText("$0.18").first()).toBeVisible();
  await expect(page.getByText("You were signed out")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Sign in again" })).toHaveCount(0);
});

for (const { name, path, usable } of PAGES) {
  const own = ({ dance: /\/dance-pages-[\w-]{8}\.js$/, wallet: /\/rewards-[\w-]{8}\.js$/, home: /\/home-feed-[\w-]{8}\.js$/ } as Record<string, RegExp>)[name];
  if (own) test(`${name} fetches its code before the application is there`, async ({ page }) => {
    await serve(page);
    // The application's main file comes only once the page's own was asked for.
    const asked = page.waitForRequest((request) => own.test(new URL(request.url()).pathname));
    await page.route(/\/app\/assets\/index-[^/]*\.js$/, async (route) => {
      await asked;
      return route.fallback();
    });
    await page.goto(origin + path, { waitUntil: "commit" });
    await expect(usable(page)).toBeVisible();
  });
}

test("a community without rewards is not asked for them by the wallet page", async ({ page }) => {
  const state = await serve(page);
  state.cold = false;
  const { rewards: _none, ...without } = full;
  await page.route(`${origin}/api/capabilities`, (route) => route.fulfill({ json: without }));
  await page.route(`${origin}/api/capabilities/opening`, (route) => route.fulfill({ json: openingAnswer(without) }));
  await page.goto(`${origin}/wallet`);
  await expect(page.locator("[data-member-wallet]")).toBeVisible();
  await page.waitForTimeout(500);
  expect(state.rows.filter((row) => row.path.includes("/api/rewards/"))).toEqual([]);
});

test("the wallet page never loads the code for posting", async ({ page }) => {
  const state = await serve(page);
  state.cold = false;
  await page.clock.install();
  await page.goto(`${origin}/wallet`);
  await expect(page.getByText("$0.18").first()).toBeVisible();
  await expect.poll(() => state.rows.some((row) => row.path === "GET /api/capabilities")).toBe(true);
  await page.clock.runFor(20_000);
  await page.waitForTimeout(500);
  expect(state.files.filter((file) => file.path.includes("/composer-feature-"))).toEqual([]);
});

// Both orders of every two answers a page brings together. The later one is held
// until the earlier one is in and the page has had time to act on it.
const SESSION = "/api/session", COMMUNITY = "/api/public/community";
const PAIRS: Record<string, [string, string][] | undefined> = {
  dance: [[SESSION, COMMUNITY], [SESSION, "/api/profile/owner"]],
  wallet: [[SESSION, COMMUNITY], [SESSION, "/api/capabilities/opening"], [SESSION, "/api/rewards/wallet"], [SESSION, "/api/rewards/credits"],
    ["/api/rewards/wallet", "/api/rewards/credits"]],
  home: [[SESSION, COMMUNITY], [SESSION, "/api/media/feed"], [COMMUNITY, "/api/media/feed"]],
};
for (const { name, path, usable } of PAGES)
  for (const pair of PAIRS[name] ?? [])
    for (const [first, second] of [pair, [pair[1], pair[0]]] as const)
      test(`${name} opens when ${first} is answered before ${second}`, async ({ page }) => {
        const state = await serve(page), errors: string[] = [];
        state.cold = false;
        page.on("pageerror", (error) => errors.push(error.message));
        // The account menu reads the profile's owner for itself.
        const reads = () => state.rows.filter((row) => row.path === `GET ${second}`).length,
          times = second === "/api/profile/owner" ? 2 : 1;
        let release!: () => void, asked = 0;
        const held = new Promise<void>((done) => { release = done; });
        await page.route((url) => url.origin === origin && url.pathname === second, async (route) => {
          asked++;
          await held;
          return route.fallback();
        });
        const earlier = page.waitForResponse((response) => new URL(response.url()).pathname === first);
        await page.goto(origin + path);
        await (await earlier).finished();
        await page.waitForTimeout(500);
        // Both had left: neither waited to be asked for until the other was in.
        expect(asked).toBeGreaterThan(0);
        await expect(page.getByRole("alert")).toHaveCount(0);
        release();
        await expect(usable(page)).toBeVisible();
        // Some pages do not wait for the later one: it must be in before the rest is judged.
        await expect.poll(reads).toBe(times);
        await page.waitForTimeout(500);
        await expect(usable(page)).toBeVisible();
        await expect(page.getByRole("alert")).toHaveCount(0);
        await expect(page.getByText("You were signed out")).toHaveCount(0);
        expect(reads()).toBe(times);
        expect(errors).toEqual([]);
      });

for (const { name, path, usable } of PAGES)
  for (const slow of [0, 1500])
    if (name === "dance" || name === "wallet") test(`DIAG ${name} files +${slow}`, async ({ page }) => {
      const state = await serve(page);
      await page.addInitScript(() => {
        const log: string[] = ((window as any).diag = []);
        const say = (what: string) => log.push(Math.round(performance.now()) + " " + what);
        for (const type of ["load", "pageshow", "pagehide", "focus", "blur"])
          window.addEventListener(type, (e) => { if (e.target === window || e.target === document) say(type + " persisted=" + (e as any).persisted); }, true);
        document.addEventListener("visibilitychange", () => say("visibility " + document.visibilityState), true);
        document.addEventListener("DOMContentLoaded", () => say("DOMContentLoaded"));
        const real = window.fetch;
        window.fetch = function (input: any, init: any) {
          const url = String(input?.url ?? input);
          if (url.includes("/api/session")) say("SESSION " + (new Error().stack ?? "").split("\n").slice(2, 9).map((l) => l.trim()).join(" < "));
          return real.call(window, input, init);
        } as typeof fetch;
      });
      // The page's own part and its pictures take longer, as on a real line.
      if (slow) await page.route(/\/app\/assets\/(?!index-|early-reads-|rolldown).*/, async (route) => {
        await new Promise((done) => setTimeout(done, slow));
        return route.fallback();
      });
      await page.goto(origin + path, { waitUntil: "commit" });
      await usable(page).waitFor();
      await page.waitForTimeout(2500);
      const log = await page.evaluate(() => (window as any).diag.concat(performance.getEntriesByType("resource").filter((r: any) => !r.name.includes("/api/"))
        .map((r: any) => Math.round(r.responseEnd) + " file from " + Math.round(r.startTime) + " " + r.initiatorType + " " + r.name.split("/").pop())));
      log.sort((a: string, b: string) => parseInt(a) - parseInt(b));
      console.log(`DIAG ${name} +${slow} reads=${state.rows.filter((r) => r.path === "GET /api/session").length}\n` + log.map((l: string) => "DIAG   " + l).join("\n"));
    });
