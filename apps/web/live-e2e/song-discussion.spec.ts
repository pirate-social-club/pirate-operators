import { expect, test, type Page } from "@playwright/test";
import { origin as accountsOrigin, serveAccounts } from "./account-fixture.ts";
import { catalogAudioPath, catalogPostId, communityId, origin, ownerAuthorId, serveCommunity } from "./community-fixture.ts";

const songUrl = origin + "/#song-" + catalogPostId;

test("a cold song link plays on the first tap and opens activities with zero rewards", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await serveCommunity(page, false, false, false, "strict-origin", { songs: true });
  let audioReads = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === catalogAudioPath) audioReads++;
  });
  await page.goto(songUrl);
  const play = page.getByRole("button", { name: "Play Published fixture song", exact: true });
  await expect(play).toBeVisible();
  expect(audioReads).toBe(0);
  await play.click();
  await expect(page.locator("[data-song-time]")).toBeVisible();
  await expect.poll(() => audioReads).toBe(1);
  await expect.poll(() => page.locator("[data-song-player] audio")
    .evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeGreaterThan(0);
  expect(audioReads).toBe(1);
  await page.getByRole("button", { name: "Rewards, 0 activities" }).click({ timeout: 5000 });
  const sheet = page.getByRole("dialog", { name: "Rewards" });
  await expect(sheet.getByRole("link", { name: "Karaoke" })).toHaveAttribute("href", "/?sing=" + catalogPostId);
  await expect(sheet.getByRole("button", { name: "Lottery terms" })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("visitor-activities.png") });
});

// Explicit HTTP examples for the built page. No storage, verifier or provider is exercised.
const post = "/api/posts/" + catalogPostId + "/engagement";
const anonymous = "/api/public/posts/" + catalogPostId + "/engagement";
const first = {
  id: "root", parentId: null, authorId: ownerAuthorId, handle: "member", body: "First verse",
  createdAt: 1800000000000, score: 4, viewerVote: null, voteVersion: 0, moderation: null,
};
const second = { ...first, id: "reply", parentId: first.id, body: "Second verse" };
const thread = {
  communityId, postId: catalogPostId, viewer: null, score: 8, viewerVote: null,
  voteVersion: 0, commentCount: 2, comments: [first, second], nextCursor: null,
};
const member = { ...thread, viewer: { authorId: ownerAuthorId, access: "verified" } };
const votes = (page: Page, label: string) => page.getByRole("group", { name: "Votes on " + label, exact: true });

async function checkLayout(page: Page) {
  const actions = page.getByRole("group", { name: "Post actions", exact: true });
  const row = await actions.boundingBox();
  expect(row!.height).toBeLessThanOrEqual(52);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const last = page.getByText("Second verse");
  await last.scrollIntoViewIfNeeded();
  const reply = await last.boundingBox();
  expect(reply!.width).toBeGreaterThan(0);
  expect(await last.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.left + 5, rect.top + rect.height / 2));
  })).toBe(true);
}

test("visitor reads replies, signs in from a vote and waits for verified readback", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveAccounts(page);
  const viewer = { authorId: "0x" + "c".repeat(64), access: "verified" };
  const writes: unknown[] = [];
  let allow!: () => void;
  const held = new Promise<void>(resolve => { allow = resolve; });
  await page.route(accountsOrigin + anonymous, route => route.fulfill({ json: thread }));
  await page.route(accountsOrigin + post, async route => {
    if (route.request().method() === "GET") {
      await held;
      return route.fulfill({ json: writes.length ? { ...thread, viewer, score: 9, viewerVote: "up", voteVersion: 1 } : { ...thread, viewer } });
    }
    const command = route.request().postDataJSON();
    writes.push(command);
    return route.fulfill({ json: { requestId: command.requestId, targetId: catalogPostId } });
  });
  await page.goto(accountsOrigin + "/#song-" + catalogPostId);
  await expect(page.getByText("Second verse")).toBeVisible();
  await expect(page.getByRole("button", { name: "Join to comment" })).toBeEnabled();
  await checkLayout(page);
  await page.screenshot({ path: test.info().outputPath("visitor-thread.png") });
  const up = votes(page, "Fixture song").getByRole("button", { name: "Upvote" });
  const read = page.waitForRequest(accountsOrigin + post);
  await up.click();
  expect((await read).method()).toBe("GET");
  expect(writes).toEqual([]);
  allow();
  await expect(up).toHaveAttribute("aria-pressed", "true");
  expect(writes).toEqual([{ communityId, authorId: viewer.authorId, kind: "vote", commentId: null,
    vote: "up", version: 0, requestId: expect.any(String) }]);
});

test("member switches and clears post and comment votes from authoritative scores", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const steps = [
    { vote: "up", button: "Upvote", delta: 1 },
    { vote: "down", button: "Downvote", delta: -1 },
    { vote: null, button: "Downvote", delta: 0 },
  ];
  let response: unknown = member;
  const writes: unknown[] = [];
  await page.route(origin + post, route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: response });
    const command = request.postDataJSON();
    expect(request.headers()["x-csrf-token"]).toBe("fixture-csrf");
    writes.push(command);
    return route.fulfill({ json: { requestId: command.requestId, targetId: command.commentId ?? catalogPostId } });
  });
  await page.goto(songUrl);
  for (const comment of [false, true]) {
    const group = votes(page, comment ? "comment by member" : "Published fixture song");
    const base = comment ? 4 : 8;
    for (const [version, step] of steps.entries()) {
      await expect(group.getByRole("button", { name: step.button })).toBeEnabled();
      const state = { score: base + step.delta, voteVersion: version + 1, viewerVote: step.vote };
      response = comment
        ? { ...member, voteVersion: 3, comments: [{ ...first, ...state }, second] }
        : { ...member, ...state };
      await group.getByRole("button", { name: step.button }).click();
      await expect(group).toHaveText(String(base + step.delta));
      await expect(group.getByRole("button", { name: step.button })).toHaveAttribute("aria-pressed", String(step.vote !== null));
      expect(writes.at(-1)).toEqual({ requestId: expect.any(String), authorId: ownerAuthorId, communityId,
        kind: "vote", commentId: comment ? first.id : null, vote: step.vote, version });
    }
  }
  expect(writes).toHaveLength(6);
});

test("paged replies, Back, refusal and an uncertain send keep the right draft and request", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const writes: Record<string, unknown>[] = [];
  await page.route(origin + post + "**", route => {
    const request = route.request();
    if (request.method() === "GET") {
      if (writes.length >= 3) return route.fulfill({ json: { ...member, commentCount: 3,
        comments: [first, second, { ...second, id: "new", body: "Last verse" }] } });
      if (new URL(request.url()).searchParams.get("cursor") === "next")
        return route.fulfill({ json: { ...member, comments: [second] } });
      return route.fulfill({ json: { ...member, comments: [first], nextCursor: "next" } });
    }
    const command = request.postDataJSON();
    writes.push(command);
    if (writes.length === 1) return route.fulfill({ status: 403, json: { error: "refused" } });
    if (writes.length === 2) return route.abort("failed");
    return route.fulfill({ json: { requestId: command.requestId, targetId: "new" } });
  });
  await page.goto(songUrl);
  await page.getByRole("button", { name: "More comments" }).click();
  await expect(page.getByText("Second verse")).toBeVisible();
  await checkLayout(page);
  const draft = page.getByRole("textbox", { name: "Add a comment" });
  await draft.fill("Keep this");
  await page.evaluate(() => { location.hash = "/songs"; });
  await expect(page.getByRole("heading", { name: "Your songs" })).toBeVisible();
  await page.goBack();
  await expect(draft).toHaveValue("Keep this");
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  const reply = page.getByRole("textbox", { name: "Add a reply" });
  await reply.fill("🌊".repeat(1001));
  const send = page.getByRole("button", { name: "Send reply" });
  await expect(send).toBeDisabled();
  await reply.fill("  Last verse ");
  await page.screenshot({ path: test.info().outputPath("member-reply.png") });
  await send.click();
  await expect(page.getByText("Couldn’t save this change.")).toBeVisible();
  await expect(reply).toHaveValue("  Last verse ");
  await send.click();
  await page.getByRole("button", { name: "Retry change" }).click();
  await expect(page.getByText("Last verse", { exact: true })).toBeVisible();
  await expect(draft).toHaveValue("Keep this");
  expect(writes).toHaveLength(3);
  expect(writes[1]).toEqual({ requestId: expect.any(String), authorId: ownerAuthorId, communityId,
    kind: "comment", body: "Last verse", parentId: first.id });
  expect(writes[2]).toEqual(writes[1]);
});

test("only permitted moderation is shown and deletion waits for the server", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true, operator: true });
  const rows = [{ ...first, moderation: "delete" },
    { ...second, authorId: "0x" + "b".repeat(64), handle: "visitor", moderation: "remove" }];
  const writes: unknown[] = [];
  await page.route(origin + post, route => {
    const request = route.request();
    if (request.method() === "GET")
      return route.fulfill({ json: { ...member, commentCount: rows.length, comments: rows } });
    const command = request.postDataJSON();
    writes.push(command);
    const targetId = rows.pop()!.id;
    return route.fulfill({ json: { requestId: command.requestId, targetId } });
  });
  await page.goto(songUrl);
  await expect(page.getByText("Second verse")).toBeVisible();
  await checkLayout(page);
  for (const [label, commentId] of [["Remove", second.id], ["Delete", first.id]]) {
    await page.getByRole("button", { name: "Comment options" }).last().click();
    await expect(page.getByRole("menuitem")).toHaveText([label]);
    await page.screenshot({ path: test.info().outputPath(label + ".png") });
    await page.getByRole("menuitem", { name: label }).click();
    await expect(page.getByText(commentId === first.id ? first.body : second.body)).toHaveCount(0);
    expect(writes.at(-1)).toMatchObject({ kind: label.toLowerCase(), commentId });
  }
  await expect(page.getByRole("button", { name: "Comments, 0" })).toBeVisible();
});

test("a foreign thread cannot enable posting and a stale vote refreshes without replay", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const writes: unknown[] = [];
  let view: unknown = { ...member, communityId: "0x" + "9".repeat(64) };
  await page.route(origin + post, route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: view });
    const command = request.postDataJSON();
    writes.push(command);
    if (writes.length === 1) {
      view = { ...member, viewerVote: "down", voteVersion: 7, score: 6 };
      return route.fulfill({ status: 409, json: { error: "stale" } });
    }
    view = { ...member, viewerVote: "down", voteVersion: 7, score: 6, commentCount: 3,
      comments: [{ ...first, id: "new", body: "Opening line" }, first, second] };
    return route.fulfill({ json: { requestId: command.requestId, targetId: "new" } });
  });
  await page.goto(songUrl);
  const retry = page.getByRole("button", { name: "Retry comments" });
  await expect(retry).toBeEnabled();
  await expect(page.getByText("First verse")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Add a comment" })).toHaveCount(0);
  view = member;
  await retry.click();
  const group = votes(page, "Published fixture song");
  await group.getByRole("button", { name: "Upvote" }).click();
  await expect(group.getByRole("button", { name: "Downvote" })).toHaveAttribute("aria-pressed", "true");
  await expect(group).toHaveText("6");
  await expect(page.getByText("Couldn’t save this change.")).toBeVisible();
  expect(writes).toHaveLength(1);
  const input = page.getByRole("textbox", { name: "Add a comment" });
  await input.fill("  Opening line  ");
  await page.getByRole("button", { name: "Send comment" }).click();
  await expect(input).toHaveValue("");
  await expect(page.getByText("Opening line")).toBeVisible();
  await expect(page.getByRole("button", { name: "Comments, 3" })).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual({ communityId, authorId: ownerAuthorId, requestId: expect.any(String),
    kind: "comment", parentId: null, body: "Opening line" });
});

test("an unverified member can read but no claim or write starts without a verifier", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const writes: string[] = [];
  page.on("request", request => {
    if (request.method() !== "GET") writes.push(new URL(request.url()).pathname);
  });
  await page.route(origin + post, route => route.fulfill({
    json: { ...member, viewer: { authorId: ownerAuthorId, access: "verify" } },
  }));
  await page.goto(songUrl);
  await expect(page.getByText(/Human verification is unavailable/)).toBeVisible();
  await expect(page.getByText("Second verse")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reply", exact: true })).toBeDisabled();
  await expect(votes(page, "Published fixture song").getByRole("button", { name: "Upvote" })).toBeDisabled();
  await expect(page.getByRole("textbox", { name: "Add a comment" })).toHaveCount(0);
  expect(writes).toEqual([]);
});
