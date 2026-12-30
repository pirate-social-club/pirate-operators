import { expect, test, type Page } from "@playwright/test";
import { accounts, openSettings, origin as accountsOrigin, serveAccounts } from "./account-fixture.ts";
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

test("the first place above the comments leads to the song's leaderboard and back", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await serveCommunity(page, true, false, false, "strict-origin",
    { songs: true, boundedSession: true, songContract: "0x" + "4".repeat(40) });
  await page.route(origin + post + "**", route => route.fulfill({ json: member }));
  const own = { rank: 2, current: 1, handle: "port.pirate" };
  await page.route(origin + "/api/posts/" + catalogPostId + "/leaderboard", route => route.fulfill({ json: {
    kind: "ready", rows: [{ rank: 1, current: 3, handle: "crew.pirate" }, own],
    viewer: { ...own, best: 2, days: 4, week: [true, false, false, false, false, false, false] },
  } }));
  await page.goto(songUrl);
  const row = page.getByRole("button", { name: "Leaderboard, number 1 is crew.pirate, 3 day streak" });
  await row.click();
  const board = page.getByRole("dialog", { name: "Song leaderboard" });
  await expect(board).toContainText("port.pirate");
  await page.screenshot({ path: test.info().outputPath("song-leaderboard.png") });
  await board.getByRole("button", { name: "Back" }).click();
  await expect(board).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(page).toHaveURL(songUrl);
  await expect(page.getByText("First verse")).toBeVisible();
});

for (const action of ["Delete", "Remove", "Block"]) {
  test(`an answer still identifies the earlier survivor after ${action} hides the root`, async ({ page }) => {
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true, operator: true });
    const root = { ...first, authorId: action === "Delete" ? ownerAuthorId : "0x" + "b".repeat(64),
      handle: action === "Delete" ? first.handle : "original poster",
      moderation: action === "Block" ? null : action.toLowerCase() };
    const other = { ...first, id: "other", body: "Intro" };
    const earlier = { ...second, parentId: null, authorId: "0x" + "c".repeat(64) };
    const later = { ...earlier, id: "sibling", body: "Third verse" };
    const answer = { ...first, id: "answer", parentId: earlier.id, body: "Encore" };
    const before = [other, root, { ...earlier, parentId: root.id }, { ...later, parentId: root.id }];
    const paged = action !== "Delete";
    let hidden = false, answered = false;
    const writes: unknown[] = [];
    await page.route(origin + post + "**", route => {
      const request = route.request();
      if (request.method() === "POST") {
        const command = request.postDataJSON();
        writes.push(command);
        if (command.kind === "comment") answered = true;
        else hidden = true;
        return route.fulfill({ json: { requestId: command.requestId, targetId: answered ? answer.id : root.id } });
      }
      const cursor = new URL(request.url()).searchParams.get("cursor");
      if (cursor) expect(cursor).toBe(later.id);
      const rows = !hidden ? before : answered ? [other, earlier, later, answer] : [other, earlier, later];
      const more = paged && answered && !cursor;
      const comments = more ? rows.slice(0, 3) : cursor ? [answer] : rows;
      return route.fulfill({ json: { ...member, canRemoveOthers: action === "Remove",
        comments, commentCount: rows.length, nextCursor: more ? later.id : null } });
    });
    await page.goto(songUrl);
    const region = page.getByRole("region", { name: "Comments", exact: true });
    const reply = region.getByRole("button", { name: "Reply", exact: true });
    await expect(reply).toHaveCount(2);
    if (action === "Block") {
      hidden = true; // The author was blocked elsewhere.
      await page.reload();
    } else {
      await region.getByRole("button", { name: "Comment options" }).click();
      await page.getByRole("menuitem", { name: action }).click();
    }
    await expect(reply).toHaveCount(3);
    if (action !== "Block") expect(writes[0]).toMatchObject({ kind: action.toLowerCase(), commentId: root.id });
    await reply.nth(1).click();
    await region.getByRole("textbox", { name: "Add a reply" }).fill(answer.body);
    await region.getByRole("button", { name: "Send reply" }).click();
    if (paged) await region.getByRole("button", { name: "More comments" }).click();
    await expect(region.getByRole("heading")).toHaveText([
      "Comment 1", "Comment 2", "Comment 3", "Comment 4 in reply to comment 2",
    ], { useInnerText: true });
    await expect(region.getByRole("heading", { name: "Comment 4 in reply to comment 2" })).toBeVisible();
    await expect(region).toMatchAriaSnapshot(`
      - article:
        - heading "Comment 1"
        - paragraph: Intro
      - article:
        - heading "Comment 2"
        - paragraph: Second verse
      - article:
        - heading "Comment 3"
        - paragraph: Third verse
      - article:
        - heading "Comment 4 in reply to comment 2"
        - paragraph: Encore
    `);
    await expect(region).not.toContainText(root.body);
    if (action !== "Delete") await expect(region).not.toContainText(root.handle);
    await expect(reply).toHaveCount(3);
    expect(writes.at(-1)).toMatchObject({ kind: "comment", parentId: earlier.id, body: answer.body });
  });
}

test("visitor reads replies, signs in from a vote and waits for verified readback", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveAccounts(page);
  const viewer = { authorId: "0x" + "c".repeat(64), access: "verified" };
  const writes: unknown[] = [];
  let allow!: () => void;
  const held = new Promise<void>(resolve => { allow = resolve; });
  await page.route(accountsOrigin + anonymous, route => route.fulfill({ json: { ...thread, participation: true } }));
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

async function failNextCommentRemoval(page: Page, failure: string) {
  await page.evaluate(mode => {
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (this: Storage, key: string) {
      if (this !== sessionStorage || !key.startsWith("pirate.comment.")) return remove.call(this, key);
      Storage.prototype.removeItem = remove;
      if (mode === "ignore") return;
      if (mode === "read-only") {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (this: Storage, name: string, value: string) {
          if (this === sessionStorage && name === key) throw new DOMException("Read only");
          return set.call(this, name, value);
        };
      }
      throw new DOMException("Removal denied");
    };
  }, failure);
}

for (const kind of ["comment", "reply"]) for (const { mobile, failedRemoval } of [
  { mobile: false, failedRemoval: false },
  { mobile: true, failedRemoval: false },
  { mobile: true, failedRemoval: true },
]) {
  const screen = failedRemoval ? "phone with failed removal" : mobile ? "phone" : "desktop";
  test(`an acknowledged ${kind} on page two is confirmed without fetching it on ${screen}`, async ({ page }) => {
    if (mobile) await page.setViewportSize({ width: 360, height: 800 });
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
    const roots = Array.from({ length: 25 }, (_, i) => ({ ...first, id: (i + 1).toString(16).padStart(64, "0"),
      body: "Verse " + (i + 1) }));
    const last = roots[24]!;
    // Identical text by the same member is not the acknowledged row.
    const saved = { ...last, id: "f".repeat(64), parentId: kind === "reply" ? last.id : null };
    const writes: unknown[] = [], cursors: string[] = [];
    await page.route(origin + post + "**", route => {
      const request = route.request();
      if (request.method() === "POST") {
        const command = request.postDataJSON();
        writes.push(command);
        return route.fulfill({ json: { requestId: command.requestId, targetId: saved.id } });
      }
      const cursor = new URL(request.url()).searchParams.get("cursor");
      if (cursor) cursors.push(cursor);
      return route.fulfill({ json: { ...member, comments: cursor ? [saved] : roots,
        commentCount: writes.length ? 26 : 25, nextCursor: writes.length && !cursor ? last.id : null } });
    });
    await page.goto(songUrl);
    const root = page.getByRole("textbox", { name: "Add a comment" });
    const reply = page.getByRole("button", { name: "Reply", exact: true });
    await expect(reply).toHaveCount(25);
    if (mobile) await reply.last().scrollIntoViewIfNeeded();
    if (kind === "reply") {
      await root.fill("Keep this draft");
      await reply.last().click();
    }
    await page.getByRole("textbox", { name: "Add a " + kind }).fill(saved.body);
    if (mobile) await expect(reply.last()).toBeInViewport({ ratio: 1 });
    if (failedRemoval) await failNextCommentRemoval(page, kind === "reply" ? "ignore" : "throw");
    await page.getByRole("button", { name: "Send " + kind, exact: true }).click();
    const message = failedRemoval ? "Change saved. Couldn’t clear the request in this tab." : "Change saved.";
    const notice = page.getByText(message, { exact: true });
    const copies = page.getByText(saved.body, { exact: true });
    await expect(notice).toHaveCount(1);
    await expect(page.getByRole("region", { name: "Comments", exact: true }).getByRole("alert")).toHaveCount(1);
    await expect(notice).toBeVisible();
    if (mobile) {
      await expect(notice).toBeInViewport({ ratio: 1 });
      await expect(reply.last()).toBeInViewport({ ratio: 1 });
    }
    await expect(root).toHaveValue(kind === "reply" ? "Keep this draft" : "");
    await expect(copies).toHaveCount(1);
    expect(cursors).toEqual([]);
    await page.getByRole("button", { name: "More comments" }).click();
    await expect(copies).toHaveCount(2);
    await expect(notice).toHaveCount(0);
    expect(cursors).toEqual([last.id]);
    expect(writes).toEqual([{ kind: "comment", parentId: saved.parentId, body: saved.body,
      authorId: ownerAuthorId, communityId, requestId: expect.any(String) }]);
  });
}

for (const { kind, label, removed, failedRemoval } of [
  { kind: "reply", label: "removed while its parent stays visible", removed: true, failedRemoval: false },
  { kind: "reply", label: "removed with failed cleanup while its parent stays visible", removed: true, failedRemoval: true },
  { kind: "reply", label: "outside page one", removed: false, failedRemoval: false },
  { kind: "comment", label: "removed with failed cleanup", removed: true, failedRemoval: true },
]) {
  test(`a recovered ${kind} after a lost receipt stays neutral when ${label} on phone`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
    const roots = Array.from({ length: 25 }, (_, i) => ({ ...first, id: (i + 1).toString(16).padStart(64, "0"),
      body: "Verse " + (i + 1) }));
    const last = roots[24]!;
    // For the intact page-two case, reuse the last root's text so text matching cannot replace row IDs.
    const saved = { ...last, id: "f".repeat(64), parentId: kind === "reply" ? last.id : null,
      body: removed ? "Removed after receipt" : last.body };
    const writes: unknown[] = [], cursors: string[] = [];
    await page.route(origin + post + "**", route => {
      const request = route.request();
      if (request.method() === "POST") {
        const command = request.postDataJSON();
        writes.push(command);
        if (writes.length === 1) return route.abort("failed");
        return route.fulfill({ json: { requestId: command.requestId, targetId: saved.id } });
      }
      const cursor = new URL(request.url()).searchParams.get("cursor");
      if (cursor) cursors.push(cursor);
      const visiblePageTwo = !removed && writes.length > 0;
      return route.fulfill({ json: { ...member, comments: cursor ? [saved] : roots,
        commentCount: visiblePageTwo ? 26 : 25, nextCursor: visiblePageTwo && !cursor ? last.id : null } });
    });
    await page.goto(songUrl);
    const root = page.getByRole("textbox", { name: "Add a comment" });
    const reply = page.getByRole("button", { name: "Reply", exact: true });
    await expect(reply).toHaveCount(25);
    await reply.last().scrollIntoViewIfNeeded();
    if (kind === "reply") {
      await root.fill("Keep this draft");
      await reply.last().click();
    }
    const input = page.getByRole("textbox", { name: "Add a " + kind });
    await input.fill(saved.body);
    await expect(reply.last()).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "Send " + kind, exact: true }).click();
    const retry = page.getByRole("button", { name: "Send " + kind + " again", exact: true });
    await expect(retry).toBeEnabled();
    await expect(page.getByText("Couldn’t confirm your change.", { exact: true })).toBeVisible();
    await expect(input).not.toBeEditable();
    expect(writes).toHaveLength(1);
    expect(cursors).toEqual([]);
    if (failedRemoval) await failNextCommentRemoval(page, kind === "reply" ? "ignore" : "throw");
    await retry.click();
    const message = failedRemoval
      ? "Original request received. Couldn’t clear the request in this tab."
      : "Original request received.";
    const notice = page.getByText(message, { exact: true });
    const copies = page.getByText(saved.body, { exact: true });
    await expect(notice).toHaveCount(1);
    await expect(page.getByText("Change saved.")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Comments", exact: true }).getByRole("alert")).toHaveCount(1);
    await expect(notice).toBeVisible();
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(reply.last()).toBeInViewport({ ratio: 1 });
    await expect(root).toHaveValue(kind === "reply" ? "Keep this draft" : "");
    await expect(root).toBeEditable();
    await expect(retry).toHaveCount(0);
    expect(cursors).toEqual([]);
    if (removed) {
      await expect(copies).toHaveCount(0);
      await expect(page.getByRole("button", { name: "More comments" })).toHaveCount(0);
    } else {
      await expect(copies).toHaveCount(1);
      await page.getByRole("button", { name: "More comments" }).click();
      await expect(copies).toHaveCount(2);
      await expect(notice).toHaveCount(0);
      expect(cursors).toEqual([last.id]);
    }
    if (!failedRemoval) {
      expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith("pirate.comment."))))
        .toEqual([]);
    }
    expect(writes).toEqual([writes[0], writes[0]]);
    expect(writes[0]).toEqual({ kind: "comment", parentId: saved.parentId, body: saved.body,
      authorId: ownerAuthorId, communityId, requestId: expect.any(String) });
  });
}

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
  await expect(page.getByText("Change saved.")).toHaveCount(0);
  await expect(reply).toHaveValue("  Last verse ");
  await send.click();
  await page.getByRole("button", { name: "Send reply again" }).click();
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
      return route.fulfill({ json: { ...member, canRemoveOthers: true, commentCount: rows.length, comments: rows } });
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

for (const scenario of ["vote", "delete", "revoked", "version", "author", "hold", "later", "later without verification"]) {
  test(`acting before More after a lost deletion checks the tapped row (${scenario})`, async ({ page }) => {
    const hook = scenario !== "later without verification";
    const later = scenario.startsWith("later");
    const moderator = scenario === "revoked";
    await serveCommunity(page, true, false, false, "strict-origin", {
      songs: true, operator: moderator, boundedSession: hook,
    });
    const other = "0x" + "b".repeat(64);
    const rows = Array.from({ length: 75 }, (_, i) => ({
      ...first, id: (i + 1).toString(16).padStart(64, "0"), body: "Row " + (i + 1),
      handle: "member " + (i + 1), voteVersion: 2,
      authorId: i === 51 && moderator ? other : ownerAuthorId,
    }));
    const replies = ["d", "e"].map(digit => ({
      ...rows[25]!, id: digit.repeat(64), parentId: rows[25]!.id, body: "New reply " + digit,
    }));
    const target = rows[later ? 74 : 51]!;
    const kind = moderator ? "remove" : scenario === "delete" ? "delete" : "vote";
    const events: string[] = [], opens: Record<string, unknown>[] = [], writes: Record<string, unknown>[] = [];
    let held = scenario === "hold";
    await page.route(origin + post + "**", route => {
      const request = route.request();
      if (request.method() === "POST") {
        const command = request.postDataJSON();
        if (command.verification) {
          events.push(command.verification);
          opens.push(command);
          return route.fulfill({ json: { state: "complete" } });
        }
        events.push("write");
        writes.push(command);
        if (writes.length === 1) return route.abort("failed");
        return route.fulfill({ json: { requestId: command.requestId, targetId: target.id } });
      }
      const url = new URL(request.url());
      if (url.searchParams.has("receipt")) {
        events.push("receipt");
        return route.fulfill({ json: { communityId, postId: catalogPostId, authorId: ownerAuthorId,
          kind: "delete", targetId: rows[26]!.id, requestId: writes[0]!.requestId } });
      }
      const cursor = url.searchParams.get("cursor");
      events.push(url.search);
      if (url.search === "?view=vote") return route.fulfill({ json: {
        communityId, postId: catalogPostId, viewer: member.viewer, score: 8, viewerVote: null, voteVersion: 0,
      } });
      const checking = cursor === rows[48]!.id && writes.length === 1;
      if (checking && held)
        return route.fulfill({ status: 503, json: { error: "song_discussion_temporarily_unavailable" } });
      const visible = writes.length ? [...rows.slice(0, 26), ...replies, ...rows.slice(27)]
        .filter(row => !(writes.length === 2 && kind === "delete" && row === target)) : rows;
      const start = cursor ? visible.findIndex(row => row.id === cursor) + 1 : 0;
      const canRemoveOthers = moderator && !checking;
      const comments = visible.slice(start, start + 25).map(row => {
        const voted = row === target && writes.length === 2 && kind === "vote";
        const authorId = checking && row === target && scenario === "author" ? other : row.authorId;
        return { ...row, authorId, moderation: authorId === ownerAuthorId ? "delete" : canRemoveOthers ? "remove" : null,
          viewerVote: voted ? "up" : null,
          voteVersion: voted || (checking && row === target && scenario === "version") ? 3 : 2 };
      });
      return route.fulfill({ json: { ...member, canRemoveOthers, comments, commentCount: visible.length,
        nextCursor: start + 25 < visible.length ? comments.at(-1)!.id : null } });
    });
    await page.goto(songUrl);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const row = (n: number) => page.getByText("Row " + n, { exact: true });
    const options = (n: number) => page.getByRole("article").filter({ has: row(n) })
      .getByRole("button", { name: "Comment options" });
    const remove = async (n: number, name: string) => {
      await options(n).click();
      await page.getByRole("menuitem", { name }).click();
    };
    const root = page.getByRole("textbox", { name: "Add a comment" });
    const reply = page.getByRole("textbox", { name: "Add a reply" });
    const more = button("More comments");
    const up = votes(page, "comment by " + target.handle).getByRole("button", { name: "Upvote" });
    const after = (n: number) => "?cursor=" + rows[n - 1]!.id;
    await root.fill("Root draft");
    await more.click();
    await more.click();
    await expect(row(75)).toBeVisible();
    await button("Reply").nth(25).click();
    await reply.fill("  Keep this reply  ");
    await remove(27, "Delete");
    await expect(row(27)).toHaveCount(0);
    await expect(button("Send reply")).toBeEnabled();
    expect(writes).toEqual([{ communityId, authorId: ownerAuthorId, kind: "delete",
      commentId: rows[26]!.id, requestId: expect.any(String) }]);
    expect(opens).toEqual(hook ? [{ ...writes[0], verification: "open" }] : []);
    expect(events.slice(-3)).toEqual(["write", "receipt", after(25)]);
    events.length = 0;
    if (kind === "vote") await up.click();
    else await remove(52, moderator ? "Remove" : "Delete");
    const command = { communityId, authorId: ownerAuthorId, kind, commentId: target.id,
      requestId: expect.any(String), ...(kind === "vote" ? { vote: "up", version: 2 } : {}) };
    const checked = [...(hook ? ["open"] : []), after(49)];
    if (scenario === "hold") {
      await expect(page.getByText("Comments are temporarily unavailable.")).toBeVisible();
      await expect(row(26)).toHaveCount(0);
      expect(events).toEqual([...checked, "?view=vote"]);
      held = false;
      await button("Retry comments").click();
    } else if (later) {
      await expect(page.getByText("Choose More comments, then try again.")).toBeVisible();
      await expect(row(75)).toHaveCount(1);
      await expect(reply).toHaveValue("  Keep this reply  ");
      expect(events).toEqual(checked);
      await more.click();
      await expect(more).toHaveCount(0);
      expect(events).toEqual([...checked, after(74)]);
      expect(writes).toHaveLength(1);
      await up.click();
    } else if (scenario === "version" || scenario === "revoked" || scenario === "author") {
      await expect(page.getByText(scenario === "version" ? "Your vote has changed since this request."
        : "This action is no longer available.")).toBeVisible();
      if (moderator) await expect(options(52)).toHaveCount(0);
      expect(events).toEqual(checked);
    } else {
      await expect(button("Send reply")).toBeEnabled();
      expect(events).toEqual([...checked, "write", "", after(25), after(49)]);
    }
    await expect(button("Send reply")).toBeEnabled();
    await expect(page.getByText("Replying to member 26")).toBeVisible();
    await expect(reply).toHaveValue("  Keep this reply  ");
    const sent = later || scenario === "vote" || scenario === "delete";
    expect(writes).toHaveLength(sent ? 2 : 1);
    expect(opens).toHaveLength(hook ? later ? 3 : 2 : 0);
    if (hook) expect(opens[1]).toEqual({ ...command, verification: "open" });
    if (sent) {
      expect(writes[1]).toEqual(command);
      if (hook) expect(opens.at(-1)).toEqual({ ...writes[1], verification: "open" });
      if (kind === "delete") await expect(row(52)).toHaveCount(0);
      else await expect(up).toHaveAttribute("aria-pressed", "true");
    }
    await button("Cancel").click();
    await expect(root).toHaveValue("Root draft");
  });
}

for (const label of ["Delete", "Remove"]) {
  for (const [total, shift, authority] of [
    [27, false, true], [53, false, true], [50, true, true], [53, true, true], [75, true, true],
    ...(label === "Remove" ? [[27, false, false], [27, false, undefined]] as const : []),
  ] as const) {
    test(`lost ${label} on row 27 keeps the reply to 26 across receipt checks (${total} rows, shift ${shift}, authority ${authority})`, async ({ page }) => {
      await serveCommunity(page, true, false, false, "strict-origin", { songs: true, operator: true });
      const kind = label.toLowerCase();
      const rows = Array.from({ length: total }, (_, i) => ({
        ...first, id: (i + 1).toString(16).padStart(64, "0"), body: "Row " + (i + 1), handle: "member " + (i + 1),
        authorId: (i === 0 || i === 26) && label === "Remove" ? "0x" + "b".repeat(64) : ownerAuthorId,
        viewerVote: [0, 25, 49].includes(i) ? "up" : null, voteVersion: 2,
      }));
      const target = rows[26]!, reads: string[] = [], writes: string[] = [];
      const replies = ["d", "e"].map(digit => ({
        ...first, id: digit.repeat(64), parentId: rows[25]!.id, body: "New reply " + digit,
      }));
      const pendingVote = shift && total === 53 && label === "Delete";
      const votesSent: string[] = [];
      let saved = total === 27 || shift, allowed = true;
      await page.route(origin + post + "**", route => {
        const request = route.request();
        if (request.method() === "POST") {
          if (request.postDataJSON().kind === "vote") votesSent.push(request.postData()!);
          else writes.push(request.postData()!);
          return route.abort("failed");
        }
        const url = new URL(request.url());
        if (writes.length) reads.push(url.search);
        if (url.searchParams.has("receipt")) {
          if (!allowed) return route.fulfill({ status: 403, json: {} });
          return route.fulfill({ json: saved ? { communityId, postId: catalogPostId, authorId: ownerAuthorId,
            kind, targetId: target.id, requestId: JSON.parse(writes[0]!).requestId } : {} });
        }
        const cursor = url.searchParams.get("cursor");
        const changed = saved && writes.length > 0;
        const visible = changed ? [...rows.slice(0, 26), ...(shift ? replies : []), ...rows.slice(27)] : rows;
        const start = cursor ? visible.findIndex(row => row.id === cursor) + 1 : 0;
        const canRemoveOthers = label === "Remove" && (changed ? authority : allowed);
        const comments = visible.slice(start, start + 25).map(row => ({
          ...row, moderation: row === target ? allowed ? kind : null
            : row.authorId === ownerAuthorId ? "delete" : canRemoveOthers ? "remove" : null,
          score: changed && row === rows[49] ? 9 : row.score,
          voteVersion: changed && row === rows[49] ? 4 : row.voteVersion,
        }));
        return route.fulfill({ json: { ...member, canRemoveOthers, comments, commentCount: visible.length,
          nextCursor: start + 25 < visible.length ? comments.at(-1)!.id : null } });
      });
      await page.goto(songUrl);
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const root = page.getByRole("textbox", { name: "Add a comment" });
      const reply = page.getByRole("textbox", { name: "Add a reply" });
      const more = button("More comments"), retry = button("Retry comments");
      const row = (n: number) => page.getByText("Row " + n, { exact: true });
      await root.fill("Keep the root draft");
      await more.click();
      if (total === 75) {
        await more.click();
        await expect(row(75)).toBeVisible();
      }
      const options = (n: number) => page.getByRole("article").filter({ has: row(n) })
        .getByRole("button", { name: "Comment options" });
      const vote50 = votes(page, "comment by member 50");
      if (total >= 50) await expect(vote50.getByRole("button", { name: "Upvote" })).toHaveAttribute("aria-pressed", "true");
      if (pendingVote) {
        await vote50.getByRole("button", { name: "Downvote" }).click();
        await expect(retry).toBeEnabled();
        expect(JSON.parse(votesSent[0]!)).toMatchObject({ commentId: rows[49]!.id, version: 2, vote: "down" });
      }
      await button("Reply").nth(25).click();
      await reply.fill("  Keep this reply  ");
      await options(27).click();
      await page.getByRole("menuitem", { name: label }).click();
      await expect.poll(() => writes.length).toBe(1);
      const { requestId } = JSON.parse(writes[0]!);
      expect(JSON.parse(writes[0]!)).toEqual({ kind, communityId, authorId: ownerAuthorId, commentId: target.id,
        requestId: expect.any(String) });
      const query = `?receipt=${requestId}&kind=${kind}&commentId=${target.id}&communityId=${communityId}&authorId=${ownerAuthorId}`;
      const check = async () => {
        await expect.poll(() => reads.length).toBe(2);
        await expect(button("Send reply")).toBeEnabled();
        await expect(reply).toHaveValue("  Keep this reply  ");
        await expect(reply).toBeEditable();
        await expect(page.getByText("Replying to member 26")).toBeVisible();
        for (const n of [1, 26]) {
          await expect(row(n)).toBeVisible();
          await expect(votes(page, "comment by member " + n).getByRole("button", { name: "Upvote" }))
            .toHaveAttribute("aria-pressed", "true");
        }
        await expect(row(27)).toHaveCount(saved ? 0 : 1);
        await expect(options(27)).toHaveCount(!saved && allowed ? 1 : 0);
        if (label === "Remove") {
          await expect(options(1)).toHaveCount(allowed && authority ? 1 : 0);
          await expect(options(26)).toHaveCount(1);
        }
        await expect(retry).toHaveCount(saved && authority && !pendingVote ? 0 : 1);
        expect(reads).toEqual([query, "?cursor=" + rows[24]!.id]);
        expect(writes).toHaveLength(1);
        reads.length = 0;
      };
      await check();
      if (shift) {
        await expect(row(50)).toHaveCount(1);
        await expect(vote50.getByRole("button", { name: "Upvote" })).toHaveAttribute("aria-pressed", "true");
        await more.click();
        await expect(vote50).toHaveText("9");
        await expect(retry).toHaveCount(0);
        if (pendingVote) await expect(page.getByText("Your vote has changed since this request.")).toBeVisible();
        expect(reads).toEqual(["?cursor=" + rows[48]!.id]);
        if (total === 75) {
          await expect(row(75)).toHaveCount(1);
          await more.click();
          await expect(more).toHaveCount(0);
          expect(reads).toEqual(["?cursor=" + rows[48]!.id, "?cursor=" + rows[73]!.id]);
        }
        await expect(page.getByRole("region", { name: "Comments", exact: true }).locator("article > p")).toHaveText([
          ...rows.slice(0, 26), ...replies, ...rows.slice(27),
        ].map(item => item.body));
        await expect(vote50.getByRole("button", { name: "Upvote" })).toHaveAttribute("aria-pressed", "true");
        await expect(reply).toHaveValue("  Keep this reply  ");
        await expect(button("Send reply")).toBeEnabled();
      } else if (total === 53) {
        for (allowed of [false, true]) {
          await retry.click();
          await check();
        }
        if (label === "Remove") {
          await page.evaluate(() => { location.hash = "/songs"; });
          await expect(page.getByRole("heading", { name: "Your songs" })).toBeVisible();
          await page.goBack();
          await expect(reply).toHaveValue("  Keep this reply  ");
          await expect(button("Send reply")).toBeDisabled();
          expect(reads).toEqual([query, ""]);
          await button("Load next page").click();
          await expect(button("Send reply")).toBeEnabled();
          expect(reads).toEqual([query, "", "?cursor=" + rows[24]!.id]);
          reads.length = 0;
        }
        saved = true;
        await retry.click();
        await check();
        await expect(row(50)).toBeVisible();
        await more.click();
        await expect(row(53)).toBeVisible();
        expect(reads).toEqual(["?cursor=" + rows[49]!.id]);
      }
      await expect(more).toHaveCount(0);
      if (total === 27 && label === "Remove" && authority) {
        await options(1).click();
        await expect(page.getByRole("menuitem", { name: "Remove" })).toBeEnabled();
        await page.keyboard.press("Escape");
      }
      await button("Cancel").click();
      await expect(root).toHaveValue("Keep the root draft");
      expect(writes).toHaveLength(1);
      expect(votesSent).toHaveLength(pendingVote ? 1 : 0);
    });
  }

  test(`lost ${label} uses only its receipt and one fresh page, even after More`, async ({ page }) => {
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true, operator: true });
    const kind = label.toLowerCase();
    const target = { ...first, id: "f".repeat(64), moderation: kind,
      authorId: label === "Delete" ? ownerAuthorId : "0x" + "b".repeat(64) };
    const rows = Array.from({ length: 2500 }, (_, i) => ({
      ...first, id: (i + 1).toString(16).padStart(64, "0"), body: "Verse " + (i + 1),
      parentId: i === 35 ? target.id : null,
    }));
    const reads: string[] = [], writes: string[] = [];
    let visible = [target, ...rows], outcome = label === "Delete" ? "saved" : "missing";
    await page.route(origin + post + "**", route => {
      const request = route.request();
      if (request.method() === "POST") {
        writes.push(request.postData()!);
        if (request.postDataJSON().kind === kind) visible = rows;
        return route.abort("failed");
      }
      const url = new URL(request.url());
      if (visible === rows) reads.push(url.search);
      if (url.searchParams.has("receipt")) {
        if (outcome === "held") return route.fulfill({ status: 503, json: { error: "song_discussion_temporarily_unavailable" } });
        if (url.searchParams.get("kind") === "comment") return route.fulfill({ json: {} });
        const { requestId } = JSON.parse(writes.at(-1)!);
        const receipt = { communityId, postId: catalogPostId, authorId: ownerAuthorId, kind, requestId, targetId: target.id };
        return route.fulfill({ json: outcome === "missing" ? {} : outcome === "wrong target"
          ? { ...receipt, targetId: rows[0]!.id } : receipt });
      }
      if (url.search === "?view=vote") return route.fulfill({ json: {
        communityId, postId: catalogPostId, viewer: member.viewer, score: 8, viewerVote: null, voteVersion: 0,
      } });
      const cursor = url.searchParams.get("cursor");
      const start = cursor ? visible.findIndex(row => row.id === cursor) + 1 : 0;
      const comments = visible.slice(start, start + 25).map(row =>
        visible === rows && row.parentId === target.id ? { ...row, parentId: null } : row);
      const viewer = outcome === "revoked" ? { ...member.viewer, access: "blocked" } : member.viewer;
      return route.fulfill({ json: { ...member, viewer, canRemoveOthers: label === "Remove" && outcome !== "revoked",
        comments, commentCount: visible.length,
        nextCursor: start + 25 < visible.length ? comments.at(-1)!.id : null } });
    });
    await page.goto(songUrl);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const retry = button("Retry comments");
    const root = page.getByRole("textbox", { name: "Add a comment" });
    const reply = page.getByRole("textbox", { name: "Add a reply" });
    await root.fill("Keep this draft");
    if (label === "Delete") {
      await button("Reply").first().click();
      await reply.fill("  Still unconfirmed  ");
      await button("Send reply").click();
      await expect(button("Send reply again")).toBeEnabled();
      expect(JSON.parse(writes[0]!)).toMatchObject({ kind: "comment", parentId: target.id, body: "Still unconfirmed" });
    }
    await button("More comments").click();
    await expect(page.getByText("Verse 49", { exact: true })).toBeVisible();
    await button("Comment options").click();
    await page.getByRole("menuitem", { name: label }).click();
    await expect(page.getByText(target.body, { exact: true })).toHaveCount(0);
    await expect(page.getByText("Verse 25", { exact: true })).toBeVisible();
    await expect(page.getByText("Verse 49", { exact: true })).toBeVisible();
    await expect(retry).toBeEnabled();
    expect(writes).toHaveLength(label === "Delete" ? 2 : 1);
    const original = writes.slice();
    const { requestId } = JSON.parse(original.at(-1)!);
    const query = `?receipt=${requestId}&kind=${kind}&commentId=${target.id}&communityId=${communityId}&authorId=${ownerAuthorId}`;
    expect(reads).toEqual([query, ""]);
    if (label === "Remove") {
      for (outcome of ["wrong target", "revoked", "held", "revoked", "saved"]) {
        await expect(page.getByText("Couldn’t confirm your change.")).toBeVisible();
        reads.length = 0;
        await retry.click();
        await expect.poll(() => reads.length).toBe(2);
        if (outcome === "saved") {
          await expect(page.getByText("Change saved.")).toBeVisible();
          await expect(retry).toHaveCount(0);
        } else {
          await expect(retry).toBeEnabled();
          if (outcome === "held") {
            await expect(page.getByText("Comments are temporarily unavailable.")).toBeVisible();
            await expect(page.getByText("Verse 49", { exact: true })).toHaveCount(0);
            await expect(root).toHaveCount(0);
          }
          if (outcome === "revoked") {
            await expect(root).toHaveCount(0);
            await expect(page.getByText("Verse 49", { exact: true })).toHaveCount(0);
            await expect(button("Comment options")).toHaveCount(0);
          }
        }
        expect(reads).toEqual([query, outcome === "held" ? "?view=vote" : ""]);
      }
    } else {
      await expect(page.getByText(/You can copy your reply/)).toBeVisible();
      await expect(button("Reply")).toHaveCount(49);
      await expect(page.getByRole("group", { name: "Votes on reply by member", exact: true })).toHaveCount(0);
      const { requestId: replyId } = JSON.parse(original[0]!);
      const replyDigest = await page.evaluate(async text => {
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
        return "0x" + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
      }, "Still unconfirmed");
      const replyQuery = `?receipt=${replyId}&kind=comment&parentId=${target.id}&bodyHash=${replyDigest}` +
        `&communityId=${communityId}&authorId=${ownerAuthorId}`;
      // Only the reply remains pending. Its parent cannot trigger a scan, and Retry checks only the reply receipt.
      for (let i = 0; i < 2; i++) {
        reads.length = 0;
        await retry.click();
        await expect.poll(() => reads.length).toBe(2);
        await expect(retry).toBeEnabled();
        await expect(reply).toHaveValue("  Still unconfirmed  ");
        await expect(button("Load next page")).toHaveCount(0);
        await expect(reply).not.toBeEditable();
        await expect(button("Send reply again")).toBeDisabled();
        expect(reads).toEqual(["", replyQuery]);
      }
      await button("Cancel").click();
    }
    await expect(root).toHaveValue("Keep this draft");
    expect(writes).toEqual(original);
  });

  test(`lost ${label} waits for the same permission without locking the draft`, async ({ page }) => {
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true, operator: true });
    const kind = label.toLowerCase();
    const row = { ...second, authorId: label === "Delete" ? ownerAuthorId : "0x" + "b".repeat(64) };
    const writes: string[] = [];
    let state = "allowed";
    await page.route(origin + post + "**", route => {
      const request = route.request();
      if (new URL(request.url()).searchParams.has("receipt")) return route.fulfill({ json: {} });
      if (request.method() === "GET") {
        const comments = state === "missing" ? [first] : [first, { ...row, moderation: state === "allowed" ? kind : null }];
        return route.fulfill({ json: { ...member, canRemoveOthers: state === "allowed" && label === "Remove",
          comments, commentCount: comments.length } });
      }
      writes.push(request.postData()!);
      if (writes.length === 1) {
        state = "revoked";
        return route.abort("failed");
      }
      state = "missing";
      return route.fulfill({ json: { requestId: request.postDataJSON().requestId, targetId: row.id } });
    });
    await page.goto(songUrl);
    const draft = page.getByRole("textbox", { name: "Add a comment" });
    const options = page.getByRole("button", { name: "Comment options" });
    const retry = page.getByRole("button", { name: "Retry change" });
    const uncertain = page.getByText(/Couldn’t confirm your change/);
    await draft.fill("Keep this draft");
    await options.click();
    await page.getByRole("menuitem", { name: label }).click();
    const checkUnlocked = async () => {
      await expect(uncertain).toBeVisible();
      await expect(options).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      await expect(draft).toHaveValue("Keep this draft");
      await expect(draft).toBeEditable();
      await expect(page.getByRole("button", { name: "Send comment" })).toBeEnabled();
      await expect(page.getByText(/Couldn’t save this change/)).toHaveCount(0);
      expect(writes).toHaveLength(1);
    };
    await checkUnlocked();
    await expect(page.getByText(row.body)).toBeVisible();
    expect(JSON.parse(writes[0]!)).toEqual({ communityId, authorId: ownerAuthorId, kind,
      commentId: row.id, requestId: expect.any(String) });
    for (state of ["missing", "allowed"]) {
      await page.evaluate(() => { location.hash = "/songs"; });
      await expect(page.getByRole("heading", { name: "Your songs" })).toBeVisible();
      await page.goBack();
      if (state === "missing") {
        await checkUnlocked();
        await expect(page.getByText(row.body)).toHaveCount(0);
      }
    }
    await expect(options).toBeEnabled();
    await expect(retry).toHaveCount(0);
    expect(writes).toHaveLength(1);
    await options.click();
    await page.getByRole("menuitem", { name: label }).click();
    await expect(uncertain).toHaveCount(0);
    await expect(draft).toBeEditable();
    await expect(draft).toHaveValue("Keep this draft");
    expect(writes).toEqual([writes[0], writes[0]]);
  });
}

for (const initial of ["Remove", "Delete"]) {
  test(`losing ${initial} first cannot switch the next moderation choice on refresh`, async ({ page }) => {
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true, operator: true });
    const remove = { ...first, authorId: "0x" + "b".repeat(64), handle: "visitor", moderation: "remove" };
    const own = { ...second, parentId: null, moderation: "delete" };
    const [earlier, later] = initial === "Remove" ? [remove, own] : [own, remove];
    let visible = earlier;
    const writes: string[] = [];
    await page.route(origin + post + "**", route => {
      const request = route.request();
      if (new URL(request.url()).searchParams.has("receipt")) return route.fulfill({ json: {} });
      if (request.method() === "GET")
        return route.fulfill({ json: { ...member, canRemoveOthers: true, commentCount: 1, comments: [visible] } });
      writes.push(request.postData()!);
      if (writes.length === 1) visible = later;
      if (writes.length <= 2) return route.abort("failed");
      const command = request.postDataJSON();
      if (writes.length === 3) visible = later;
      return route.fulfill({ json: { requestId: command.requestId, targetId: command.commentId } });
    });
    await page.goto(songUrl);
    const choose = async (row: typeof earlier) => {
      await expect(page.getByText(row.body)).toBeVisible();
      await page.getByRole("button", { name: "Comment options" }).click();
      await page.getByRole("menuitem", { name: row.moderation === "delete" ? "Delete" : "Remove" }).click();
    };
    await choose(earlier);
    await choose(later);
    await expect.poll(() => writes.length).toBe(2);
    await expect(page.getByText(/Couldn’t confirm your change/)).toBeVisible();
    const original = writes.slice();
    for (const [index, row] of [earlier, later].entries())
      expect(JSON.parse(original[index]!)).toEqual({ communityId, authorId: ownerAuthorId,
        kind: row.moderation, commentId: row.id, requestId: expect.any(String) });
    expect(JSON.parse(original[0]!).requestId).not.toBe(JSON.parse(original[1]!).requestId);

    visible = earlier;
    // Exercise the old two-tap failure as well as the explicit row selection.
    const generic = page.getByRole("button", { name: "Retry change" });
    if (await generic.isVisible()) await generic.click();
    else await choose(later);
    await expect(page.getByText(earlier.body)).toBeVisible();
    expect(writes).toEqual(original);
    if (await generic.isVisible()) {
      await generic.click();
      await expect(page.getByText(/Couldn’t confirm your change/)).toBeVisible();
    }
    expect(writes).toEqual(original);
    await expect(generic).toHaveCount(0);
    await choose(earlier);
    await expect(page.getByText(later.body)).toBeVisible();
    expect(writes).toEqual([...original, original[0]]);
    await choose(later);
    await expect(page.getByText(/Couldn’t confirm your change/)).toHaveCount(0);
    await expect.poll(() => writes.slice(2)).toEqual(original);
  });
}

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

test("a missing thread stays quiet while a failed read retries into a read-only thread", async ({ page }) => {
  await serveAccounts(page);
  let status = 404;
  await page.route(accountsOrigin + anonymous, route => route.fulfill({ status, json: status === 200 ? thread : {} }));
  const absent = page.waitForResponse(accountsOrigin + anonymous);
  await page.goto(accountsOrigin + "/#song-" + catalogPostId);
  expect((await absent).status()).toBe(404);
  const retry = page.getByRole("button", { name: "Retry comments" });
  const join = page.getByRole("button", { name: "Join to comment" });
  await expect(page.getByRole("button", { name: "Play Fixture song" })).toBeVisible();
  await expect(retry).toHaveCount(0);
  status = 405;
  const unmounted = page.waitForResponse(accountsOrigin + anonymous);
  await page.reload();
  expect((await unmounted).status()).toBe(405);
  await expect(page.getByRole("button", { name: "Play Fixture song" })).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(page.getByText(/Couldn’t load comments/)).toHaveCount(0);
  status = 503;
  await page.reload();
  await expect(retry).toBeEnabled();
  await expect(join).toHaveCount(0);
  status = 200;
  await retry.click();
  await expect(page.getByText("Second verse")).toBeVisible();
  await expect(join).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reply", exact: true })).toBeDisabled();
  await expect(votes(page, "Fixture song").getByRole("button", { name: "Upvote" })).toBeDisabled();
});

for (const participation of [false, "true", true]) {
  test(`guest participation ${JSON.stringify(participation)} cannot bypass fresh permission`, async ({ page }) => {
    await serveAccounts(page);
    const writes: string[] = [];
    await page.route(accountsOrigin + anonymous, route => route.fulfill({ json: { ...thread, participation } }));
    await page.route(accountsOrigin + post, route => {
      if (route.request().method() === "POST") writes.push(route.request().postData()!);
      return route.fulfill({ json: { ...thread, viewer: { authorId: "0x" + "c".repeat(64), access: "verify" } } });
    });
    await page.goto(accountsOrigin + "/#song-" + catalogPostId);
    await expect(page.getByText("Second verse")).toBeVisible();
    const up = votes(page, "Fixture song").getByRole("button", { name: "Upvote" });
    if (participation === true) await up.click();
    await expect(page.getByText(/Human verification is unavailable/)).toBeVisible();
    await expect(up).toBeDisabled();
    await expect(page.getByRole("button", { name: "Verify", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Join to comment" })).toHaveCount(0);
    expect(writes).toEqual([]);
  });
}

for (const action of ["vote", "reply", "vote after 404", "vote after 405", "vote after 503",
  "retry sign-in", "cancel sign-in", "switch during sign-in",
  "switch after failed connection", "retry failed connection", "choose another account"]) {
  test(`visitor on row 26 after sign-in: ${action}`, async ({ page }) => {
    const state = await serveAccounts(page);
    const switching = action.startsWith("switch");
    const connection = action.endsWith("failed connection");
    const choose = action === "choose another account";
    const remembered = switching || connection || choose;
    if (remembered) {
      state.walletStaysConnected();
      await page.addInitScript(() => localStorage.setItem("last-sign-in", "signed-out"));
    }
    const viewer = { authorId: "0x" + (switching || choose ? "d" : "c").repeat(64), access: "verified" };
    const rows = Array.from({ length: 26 }, (_, index) => ({ ...first, id: (index + 1).toString(16).padStart(64, "0"),
      handle: "member " + (index + 1), body: "Verse " + (index + 1) }));
    const target = rows[25]!;
    const writes: unknown[] = [];
    const paged = { ...thread, commentCount: 26 };
    const firstPage = { ...paged, comments: rows.slice(0, 25), nextCursor: rows[24]!.id };
    await page.route(accountsOrigin + anonymous + "**", route => route.fulfill({
      json: { ...(new URL(route.request().url()).search ? { ...paged, comments: [target] } : firstPage), participation: true },
    }));
    const interrupted = action.startsWith("vote after ");
    const status = interrupted ? Number(action.slice(-3)) : 503;
    const changed = action === "vote after 503";
    let failRead = action === "reply" || interrupted;
    await page.route(accountsOrigin + post + "**", route => {
      const request = route.request();
      if (request.method() === "POST") {
        const command = request.postDataJSON();
        writes.push(command);
        return route.fulfill({ json: { requestId: command.requestId, targetId: target.id } });
      }
      if (failRead) {
        failRead = false;
        return route.fulfill({ status, json: {} });
      }
      if (!new URL(request.url()).search) return route.fulfill({ json: { ...firstPage, viewer } });
      expect(new URL(request.url()).searchParams.get("cursor")).toBe(rows[24]!.id);
      return route.fulfill({ json: { ...paged, viewer, comments: [{ ...target, voteVersion: 4 + writes.length,
        viewerVote: writes.length ? "up" : changed ? "down" : null }] } });
    });
    if (connection) await page.route(accountsOrigin + "/__fixture/wallet",
      route => route.fulfill({ json: {} }), { times: 1 });
    if (action.endsWith("sign-in")) await page.route(accountsOrigin + "/api/auth/challenge",
      route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await page.goto(accountsOrigin + "/#song-" + catalogPostId);
    await page.getByRole("button", { name: "More comments" }).click();
    await expect(page.getByText("Verse 26", { exact: true })).toBeVisible();
    const up = votes(page, "comment by member 26").getByRole("button", { name: "Upvote" });
    if (action === "reply") {
      await page.getByRole("button", { name: "Reply", exact: true }).last().click();
      await page.getByRole("button", { name: "Retry comments" }).click();
      await expect(page.getByText("Replying to member 26")).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Add a reply" })).toBeFocused();
      expect(writes).toEqual([]);
      return;
    }
    const challenges: string[] = [], permissions: string[] = [];
    page.on("request", request => {
      if (request.url().includes("/api/learning/")) permissions.push(request.url());
      if (request.url() === accountsOrigin + "/api/auth/challenge") challenges.push(request.postDataJSON().address);
    });
    await up.click();
    if (interrupted) {
      const retry = page.getByRole("button", { name: "Retry comments" });
      await expect(page.getByText(/Couldn’t load comments/)).toBeVisible();
      await expect(up).toHaveCount(0);
      await retry.click();
      await expect(up).toBeEnabled();
      if (changed) await expect(votes(page, "comment by member 26").getByRole("button", { name: "Downvote" }))
        .toHaveAttribute("aria-pressed", "true");
      await expect(up).toHaveAttribute("aria-pressed", "false");
      expect(writes).toEqual([]);
      await up.click();
    }
    const keep = page.getByRole("dialog", { name: "Sign in" }).getByRole("button", { name: "Continue", exact: true });
    if (choose) {
      await expect(keep).toBeVisible();
      state.walletIs("second");
      await page.getByRole("button", { name: "Use another account" }).click();
    } else if (remembered) await keep.click();
    if (connection || action.endsWith("sign-in")) {
      const retry = page.getByRole("button", { name: "Try again" });
      await expect(retry).toBeVisible();
      if (action === "cancel sign-in") {
        await page.keyboard.press("Escape");
        await expect(retry).toHaveCount(0);
        await page.getByRole("button", { name: "Join to comment" }).click();
        await expect(page.getByRole("textbox", { name: "Add a comment" })).toBeFocused();
        expect(writes).toEqual([]);
        return;
      }
      if (connection) expect(challenges).toEqual([]);
      if (switching) state.walletIs("second");
      await retry.click();
      if (remembered) await keep.click();
      if (switching) {
        await expect(page.getByRole("textbox", { name: "Add a comment" })).toBeEditable();
        expect(challenges).toEqual(connection ? [accounts.second] : [accounts.first, accounts.second]);
        await expect(up).toBeEnabled();
        expect(writes).toEqual([]);
        await up.click();
      }
    }
    await expect(up).toHaveAttribute("aria-pressed", "true");
    expect(permissions).toEqual([]);
    if (choose || connection && !switching) expect(challenges).toEqual([choose ? accounts.second : accounts.first]);
    expect(writes).toEqual([{ communityId, authorId: viewer.authorId, kind: "vote", commentId: target.id,
      vote: "up", version: 4, requestId: expect.any(String) }]);
  });
}

test("a removed parent leaves the refused reply readable and separate from the root draft", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const writes: unknown[] = [];
  await page.route(origin + post, route => {
    if (route.request().method() === "GET") return route.fulfill({ json: writes.length
      ? { ...member, comments: [], commentCount: 0 } : member });
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { error: "engagement_conflict" } });
  });
  await page.goto(songUrl);
  const root = page.getByRole("textbox", { name: "Add a comment" });
  await root.fill("Root draft");
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  const reply = page.getByRole("textbox", { name: "Add a reply" });
  await reply.fill("Keep this reply");
  const send = page.getByRole("button", { name: "Send reply" });
  await send.click();
  await expect(page.getByText(/original comment is no longer available/)).toBeVisible();
  await expect(reply).toHaveValue("Keep this reply");
  await expect(send).toBeDisabled();
  await reply.press("Enter");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(root).toHaveValue("Root draft");
  expect(writes).toEqual([{ communityId, authorId: ownerAuthorId, kind: "comment", parentId: first.id,
    body: "Keep this reply", requestId: expect.any(String) }]);
});

test("a returning uncertain reply cannot displace a draft whose parent just vanished", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const newer = { ...first, id: "newer", body: "Newer comment" };
  let visible = first;
  const writes: string[] = [];
  await page.route(origin + post, route => {
    const request = route.request();
    if (request.method() === "GET")
      return route.fulfill({ json: { ...member, comments: [visible], commentCount: 1 } });
    writes.push(request.postData()!);
    if (writes.length === 1) {
      visible = newer;
      return route.abort("failed");
    }
    return route.fulfill({ json: { requestId: request.postDataJSON().requestId, targetId: "saved" } });
  });
  await page.goto(songUrl);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const reply = page.getByRole("textbox", { name: "Add a reply" });
  await button("Reply").click();
  await reply.fill("Unconfirmed first reply");
  await button("Send reply").click();
  await expect(page.getByText(newer.body)).toBeVisible();
  await button("Cancel").click();
  await button("Reply").click();
  await reply.fill("Keep the newer draft");
  visible = first;
  await button("Retry comments").click();
  await expect(page.getByText(first.body)).toBeVisible();
  await expect(reply).toHaveValue("Keep the newer draft");
  await expect(page.getByText(/You can copy your reply/)).toBeVisible();
  await expect(button("Send reply")).toBeDisabled();
  await button("Cancel").click();
  await expect(page.getByRole("textbox", { name: "Add a comment" })).toBeEditable();
  expect(writes).toHaveLength(1);
  await button("Reply").click();
  await expect(reply).toHaveValue("Unconfirmed first reply");
  await button("Send reply again").click();
  await expect(page.getByRole("textbox", { name: "Add a comment" })).toBeEditable();
  expect(writes).toEqual([writes[0], writes[0]]);
});

test("a lost reply waits for its missing parent and follows it onto a later page", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const writes: string[] = [];
  let returned = false;
  const newer = { ...first, id: "newer", body: "Newer comment" };
  await page.route(origin + post + "**", route => {
    const request = route.request();
    if (request.method() === "POST") {
      writes.push(request.postData()!);
      if (writes.length === 1) return route.abort("failed");
      return route.fulfill({ json: { requestId: request.postDataJSON().requestId, targetId: "saved" } });
    }
    if (!writes.length) return route.fulfill({ json: member });
    if (new URL(request.url()).searchParams.get("cursor") === "later")
      return route.fulfill({ json: { ...member, comments: [first] } });
    return route.fulfill({ json: { ...member, comments: [newer], commentCount: returned ? 2 : 1,
      nextCursor: returned ? "later" : null } });
  });
  await page.goto(songUrl);
  const root = page.getByRole("textbox", { name: "Add a comment" });
  const reply = page.getByRole("textbox", { name: "Add a reply" });
  const retry = page.getByRole("button", { name: "Send reply again" });
  await root.fill("Separate draft");
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  await reply.fill("Unconfirmed reply");
  await page.getByRole("button", { name: "Send reply" }).click();
  await expect(page.getByText(/original comment is no longer available/)).toBeVisible();
  await expect(page.getByText(/Couldn’t confirm your change/)).toBeVisible();
  await expect(reply).toHaveValue("Unconfirmed reply");
  await expect(reply).not.toBeEditable();
  await expect(retry).toBeDisabled();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(root).toHaveValue("Separate draft");
  await expect(root).toBeEditable();
  await root.fill("Edited root draft");
  returned = true;
  await page.getByRole("button", { name: "Retry comments" }).click();
  await expect(page.getByText(first.body)).toBeVisible();
  await expect(retry).toBeEnabled();
  await expect(reply).toHaveValue("Unconfirmed reply");
  await expect(reply).not.toBeEditable();
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]!)).toEqual({ communityId, authorId: ownerAuthorId, kind: "comment",
    parentId: first.id, body: "Unconfirmed reply", requestId: expect.any(String) });
  await retry.click();
  await expect(root).toHaveValue("Edited root draft");
  await expect(root).toBeEditable();
  await expect(retry).toHaveCount(0);
  expect(writes).toEqual([writes[0], writes[0]]);
});

test("a refused retry after a lost receipt keeps the command until acknowledged", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const writes: string[] = [];
  const saved = { ...first, id: "a".repeat(64), body: "One comment", moderation: "delete", score: 0 };
  await page.route(origin + post, route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: { ...member,
      comments: writes.length ? [saved] : [], commentCount: writes.length ? 1 : 0 } });
    writes.push(request.postData()!);
    if (writes.length === 1) return route.abort("failed");
    if (writes.length === 2) return route.fulfill({ status: 403, json: { error: "verification_required" } });
    return route.fulfill({ json: { requestId: request.postDataJSON().requestId, targetId: saved.id } });
  });
  await page.goto(songUrl);
  const draft = page.getByRole("textbox", { name: "Add a comment" });
  const send = page.getByRole("button", { name: "Send comment" });
  const retry = page.getByRole("button", { name: "Send comment again" });
  await draft.fill("  One comment  ");
  await send.click();
  await expect(page.getByText("One comment", { exact: true })).toBeVisible();
  const notice = page.getByText("Change saved.");
  await expect(notice).toHaveCount(0);
  await retry.click();
  await expect.poll(() => writes.length).toBe(2);
  await expect(retry).toBeEnabled();
  await expect(draft).toHaveValue("  One comment  ");
  await expect(draft).not.toBeEditable();
  await expect(page.getByRole("button", { name: "Send comment", exact: true })).toHaveCount(0);
  await retry.click();
  await expect(draft).toHaveValue("");
  await expect(draft).toBeEditable();
  await expect(retry).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  expect(writes).toEqual([writes[0], writes[0], writes[0]]);
});

const accountSong = accountsOrigin + "/#song-" + catalogPostId;
const verified = { ...thread, viewer: { authorId: "0x" + "c".repeat(64), access: "verified" } };

test("Join after sign-out restores a removed reply until Cancel restores the root draft", async ({ page }) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  const writes: string[] = [];
  let removed = false;
  await page.route(accountsOrigin + post, route => {
    if (route.request().method() === "POST") writes.push(route.request().postData()!);
    return route.fulfill({ json: removed ? { ...verified, comments: [], commentCount: 0 } : verified });
  });
  await page.route(accountsOrigin + anonymous, route => route.fulfill({
    json: { ...thread, participation: true, comments: [], commentCount: 0 },
  }));
  await page.goto(accountSong);
  const root = page.getByRole("textbox", { name: "Add a comment" });
  const reply = page.getByRole("textbox", { name: "Add a reply" });
  await root.fill("Root draft");
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  await reply.fill("Keep this reply");
  await openSettings(page);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true }).first()).toBeVisible();
  removed = true;
  await page.evaluate(id => { location.hash = "song-" + id; }, catalogPostId);
  const join = page.getByRole("button", { name: "Join to comment" });
  await expect(join).toBeEnabled();
  await expect(reply).toHaveCount(0);
  await expect(root).toHaveCount(0);
  await join.click();
  await expect(reply).toHaveValue("Keep this reply");
  await expect(page.getByText(/You can copy your reply/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send reply" })).toBeDisabled();
  await reply.press("Enter");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(root).toHaveValue("Root draft");
  expect(writes).toEqual([]);
});

test("revocation on More suspends participation and rechecks the session before a guest returns", async ({ page }) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  const writes: string[] = [];
  await page.route(accountsOrigin + post + "**", route => {
    const request = route.request();
    if (request.method() === "POST") writes.push(request.postData()!);
    if (new URL(request.url()).search) return route.fulfill({ status: 401, json: {} });
    return route.fulfill({ json: { ...verified, comments: [first], nextCursor: "next" } });
  });
  await page.route(accountsOrigin + anonymous, route => route.fulfill({ json: { ...thread, participation: true } }));
  await page.goto(accountSong);
  const draft = page.getByRole("textbox", { name: "Add a comment" });
  await draft.fill("Personal draft");
  state.signedInAs(null);
  const held = state.holdSessionReply();
  const check = page.waitForRequest(accountsOrigin + "/api/session", { timeout: 5000 });
  await page.getByRole("button", { name: "More comments" }).click();
  try {
    await check;
    await expect(draft).toHaveCount(0);
    await expect(votes(page, "Fixture song")).toHaveCount(0);
  } finally {
    held.release();
  }
  await expect(page.getByText("Second verse")).toBeVisible();
  await expect(draft).toHaveCount(0);
  await page.getByRole("button", { name: "Join to comment" }).click();
  await expect(draft).toHaveValue("Personal draft");
  expect(writes).toEqual([]);
});

test("More detects a changed account cookie and keeps an uncertain reply with its author", async ({ page }) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  const writes: string[] = [];
  let checks = 0, transient = true;
  let release!: () => void;
  const fresh = new Promise<void>(resolve => { release = resolve; });
  let holdFresh = false;
  await page.route(accountsOrigin + post + "**", async route => {
    const request = route.request();
    if (request.method() === "POST") {
      writes.push(request.postData()!);
      if (writes.length === 1) return route.abort("failed");
      return route.fulfill({ json: { requestId: request.postDataJSON().requestId, targetId: "saved" } });
    }
    const authorId = state.currentAuthorId();
    const viewer = { authorId, access: "verified" };
    if (new URL(request.url()).search) {
      if (transient) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { ...thread, viewer, comments: [second] } });
    }
    if (holdFresh) await fresh;
    const row = authorId === verified.viewer.authorId
      ? { ...first, moderation: "remove" } : { ...first, body: "Fresh page" };
    return route.fulfill({ json: { ...thread, viewer, canRemoveOthers: authorId === verified.viewer.authorId,
      comments: [row], nextCursor: "next" } });
  });
  await page.goto(accountSong);
  const root = page.getByRole("textbox", { name: "Add a comment" });
  const reply = page.getByRole("textbox", { name: "Add a reply" });
  const more = page.getByRole("button", { name: "More comments" });
  const options = page.getByRole("button", { name: "Comment options" });
  const retry = page.getByRole("button", { name: "Send reply again" });
  const reload = page.getByRole("button", { name: "Retry comments" });
  await root.fill("Root draft");
  page.on("request", request => {
    if (request.url() === accountsOrigin + "/api/session") checks++;
  });
  await more.click();
  await expect(page.getByText(/Couldn’t load comments/)).toBeVisible();
  await expect(root).toBeEditable();
  await expect(root).toHaveValue("Root draft");
  expect(checks).toBe(0);
  transient = false;
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  await reply.fill("Keep this reply");
  await page.getByRole("button", { name: "Send reply" }).click();
  await expect(retry).toBeEnabled();
  await expect(options).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]!)).toEqual({ kind: "comment", parentId: first.id, body: "Keep this reply",
    authorId: verified.viewer.authorId, communityId, requestId: expect.any(String) });

  const suspended = async () => {
    for (const control of [root, reply, more, retry, options, votes(page, "Fixture song"),
      page.getByText("First verse"), page.getByText("Second verse"), page.getByText("Fresh page")])
      await expect(control).toHaveCount(0);
    expect(writes).toHaveLength(1);
  };
  state.signedInAs("second");
  state.failSessionChecks(1);
  await more.click();
  await suspended();
  await expect(reload).toBeEnabled();
  expect(checks).toBe(1);

  const held = state.holdSessionReply();
  const check = page.waitForRequest(accountsOrigin + "/api/session", { timeout: 5000 });
  await reload.click();
  try {
    await check;
    await expect(reload).toBeDisabled();
    await suspended();
    holdFresh = true;
    const read = page.waitForRequest(accountsOrigin + post, { timeout: 5000 });
    held.release();
    await read;
    await suspended();
  } finally {
    held.release();
    release();
  }
  await expect(page.getByText("Fresh page")).toBeVisible();
  await expect(root).toBeEditable();
  await expect(root).toHaveValue("");
  await expect(reply).toHaveCount(0);
  await expect(options).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  await expect(page.getByText("Second verse")).toHaveCount(0);
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(reply).toHaveValue("");
  await reply.fill("Other account draft");
  state.signedInAs("first");
  await more.click();
  await expect(reply).toHaveValue("Keep this reply");
  await expect(reply).not.toBeEditable();
  await expect(retry).toBeEnabled();
  expect(writes).toHaveLength(1);
  await retry.click();
  await expect(root).toHaveValue("Root draft");
  await expect(root).toBeEditable();
  expect(writes).toEqual([writes[0], writes[0]]);
});

// The song can become invisible on the first installation (404), or the
// discussion route can disappear (405). Checking either outcome must only read.
for (const status of [404, 405]) {
  for (const outcome of ["lost", "503", "refused", "saved"]) {
    test(`missing discussion after ${outcome} reply, GET ${status}`, async ({ page }) => {
      const state = await serveAccounts(page);
      state.signedInAs("first");
      const writes: string[] = [];
      let missing = false, failures = 0;
      const error = status === 404 ? "public_song_not_found" : "method_not_allowed";
      await page.route(accountsOrigin + post + "**", route => {
        const request = route.request();
        if (request.method() === "GET") {
          if (missing) {
            failures++;
            return route.fulfill({ status, json: { error } });
          }
          const viewer = { authorId: state.currentAuthorId(), access: "verified" };
          return route.fulfill({ json: { ...thread, viewer, nextCursor: "next" } });
        }
        writes.push(request.postData()!);
        missing = writes.length === 1;
        if (outcome === "lost" && writes.length === 1) return route.abort("failed");
        if (outcome === "503" && writes.length === 1) return route.fulfill({ status: 503, json: {} });
        if (outcome === "refused" || (outcome === "lost" && writes.length === 2)) {
          missing = true;
          return route.fulfill({ status, json: { error } });
        }
        return route.fulfill({ json: { requestId: request.postDataJSON().requestId, targetId: "saved" } });
      });
      await page.goto(accountSong);
      const root = page.getByRole("textbox", { name: "Add a comment" });
      const reply = page.getByRole("textbox", { name: "Add a reply" });
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const reload = button("Retry comments");
      const retry = button("Send reply again");
      await root.fill("Different draft");
      await button("Reply").click();
      await reply.fill("Private reply");
      await button("Send reply").click();
      const notice = outcome === "saved" ? "Change saved." : outcome === "refused"
        ? "Couldn’t save this change." : "Couldn’t confirm your change.";
      const unavailable = async (count: number) => {
        await expect.poll(() => failures).toBe(count);
        await expect(reload).toBeEnabled();
        await expect(page.getByText(notice, { exact: false })).toBeVisible();
        for (const control of [root, reply, retry, button("More comments"), votes(page, "Fixture song"),
          page.getByText("First verse")]) await expect(control).toHaveCount(0);
      };
      await unavailable(1);
      await reload.click();
      await unavailable(2);
      expect(writes).toHaveLength(1);
      expect(JSON.parse(writes[0]!)).toEqual({ kind: "comment", parentId: first.id, body: "Private reply",
        communityId, authorId: verified.viewer.authorId, requestId: expect.any(String) });
      missing = false;
      if (status === 405) state.signedInAs("second");
      await reload.click();
      if (status === 405) {
        await expect(root).toHaveValue("");
        await expect(retry).toHaveCount(0);
        await expect(page.getByText(notice, { exact: false })).toHaveCount(0);
        await button("Reply").click();
        await expect(reply).toHaveValue("");
        state.signedInAs("first");
        await button("More comments").click();
      }
      if (outcome === "saved") {
        await expect(root).toHaveValue("Different draft");
        await expect(retry).toHaveCount(0);
        await button("Reply").click();
        await expect(reply).toHaveValue("");
        await expect(button("Send reply")).toBeDisabled();
      } else {
        await expect(reply).toHaveValue("Private reply");
        if (outcome === "refused") {
          await expect(reply).toBeEditable();
          await expect(retry).toHaveCount(0);
          await button("Cancel").click();
          await expect(root).toHaveValue("Different draft");
        } else {
          await expect(retry).toBeEnabled();
          await expect(button("Send reply")).toHaveCount(0);
          expect(writes).toHaveLength(1);
          if (outcome === "lost") {
            await retry.click();
            await unavailable(3);
            missing = false;
            await reload.click();
            await expect(retry).toBeEnabled();
            await expect(reply).toHaveValue("Private reply");
            expect(writes).toEqual([writes[0], writes[0]]);
          }
          await retry.click();
          await expect(root).toHaveValue("Different draft");
          await expect(retry).toHaveCount(0);
          expect(writes).toEqual(Array(outcome === "lost" ? 3 : 2).fill(writes[0]));
          return;
        }
      }
      expect(writes).toHaveLength(1);
    });
  }
}

test("405 refuses a command visibly but an unmounted discussion GET stays quiet", async ({ page }) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  let writes = 0;
  await page.route(accountsOrigin + post + "**", route => {
    if (route.request().method() === "POST") writes++;
    else if (!new URL(route.request().url()).search)
      return route.fulfill({ json: { ...verified, comments: [first], nextCursor: "next" } });
    return route.fulfill({ status: 405, json: {} });
  });
  await page.goto(accountSong);
  const draft = page.getByRole("textbox", { name: "Add a comment" });
  await draft.fill("Still here");
  await page.getByRole("button", { name: "Send comment" }).click();
  await expect(page.getByText("Couldn’t save this change.")).toBeVisible();
  await expect(draft).toHaveValue("Still here");
  await page.getByRole("button", { name: "More comments" }).click();
  await expect(draft).toHaveCount(0);
  await expect(page.getByText("First verse")).toHaveCount(0);
  await expect(page.getByText(/Couldn’t load comments/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry comments" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Play Fixture song" })).toBeVisible();
  expect(writes).toBe(1);
});

for (const comment of [false, true]) {
  test(`a second tab supersedes a lost ${comment ? "comment" : "post"} vote without a replacement`, async ({ page }) => {
    const state = await serveAccounts(page);
    state.signedInAs("first");
    const other = await state.secondTab();
    const writes: string[] = [];
    const group = (tab: Page) => votes(tab, comment ? "comment by member" : "Fixture song");
    const down = { viewerVote: "down", voteVersion: 1, score: 3 };
    const current = comment ? { ...verified, comments: [{ ...first, ...down }, second] } : { ...verified, ...down };
    for (const tab of [page, other]) {
      await tab.route(accountsOrigin + post, route => {
        const request = route.request();
        if (request.method() === "GET") {
          if (comment && writes.length === 2) return route.fulfill({ status: 503, json: {} });
          if (comment && writes.length === 3) return route.fulfill({ json: { ...verified, ...down, comments: [second] } });
          return route.fulfill({ json: writes.length ? current : verified });
        }
        const command = request.postDataJSON();
        writes.push(request.postData()!);
        if (writes.length === 2) return route.abort("failed");
        if (command.kind === "vote" && writes.length > 2)
          return route.fulfill({ status: 409, json: { error: "engagement_conflict" } });
        return route.fulfill({ json: { requestId: command.requestId, targetId: command.commentId ?? catalogPostId } });
      });
      await tab.goto(accountSong);
      await expect(group(tab).getByRole("button", { name: "Upvote" })).toBeEnabled();
    }
    const draft = page.getByRole("textbox", { name: "Add a comment" });
    await draft.fill("After conflict");
    await group(other).getByRole("button", { name: "Downvote" }).click();
    await expect(group(other).getByRole("button", { name: "Downvote" })).toHaveAttribute("aria-pressed", "true");
    await group(page).getByRole("button", { name: "Upvote" }).click();
    const retry = page.getByRole("button", { name: "Retry comments" });
    if (comment) {
      await expect(page.getByRole("button", { name: "Retry comments" })).toBeEnabled();
      await page.evaluate(() => { location.hash = "/songs"; });
      await expect(page.getByRole("heading", { name: "Your songs" })).toBeVisible();
      await page.goBack();
      await expect(page.getByRole("button", { name: "Retry comments" })).toBeEnabled();
      await page.route(accountsOrigin + post, route => route.fulfill({ json: verified }), { times: 1 });
      await page.getByRole("button", { name: "Retry comments" }).click();
      const up = group(page).getByRole("button", { name: "Upvote" });
      await up.click();
      await expect(page.getByText("First verse")).toHaveCount(0);
      await expect(retry).toBeEnabled();
      await expect(draft).toBeEditable();
      await expect(up).toHaveCount(0);
      expect(writes).toHaveLength(3);
      await page.route(accountsOrigin + post, route => route.fulfill({ json: verified }), { times: 1 });
      await retry.click();
      await expect(up).toBeEnabled();
      expect(writes).toHaveLength(3);
      await up.click();
    }
    await expect(group(page).getByRole("button", { name: "Downvote" })).toHaveAttribute("aria-pressed", "true");
    await expect(draft).toBeEditable();
    await expect(draft).toHaveValue("After conflict");
    await expect(retry).toHaveCount(0);
    expect(writes).toHaveLength(comment ? 4 : 2);
    expect(JSON.parse(writes[1]!)).toMatchObject({ kind: "vote", vote: "up", version: 0,
      authorId: verified.viewer.authorId, commentId: comment ? first.id : null });
    for (const body of writes.slice(2)) expect(body).toBe(writes[1]);
    await page.getByRole("button", { name: "Send comment" }).click();
    await expect(draft).toHaveValue("");
    expect(writes).toHaveLength(comment ? 5 : 3);
    expect(JSON.parse(writes.at(-1)!)).toMatchObject({ kind: "comment", body: "After conflict" });
    await other.close();
  });
}

for (const kind of ["comment", "reply"]) {
  test(`lost ${kind} survives reload and removal until an explicit retry is acknowledged`, async ({ page }) => {
    const state = await serveAccounts(page);
    state.signedInAs("first");
    const body = "One interrupted message";
    const parentId = kind === "reply" ? first.id : null;
    const saved = { ...first, id: "saved", parentId, body };
    const writes: { requestId: string; body: string; parentId: string | null }[] = [];
    let removed = false;
    await page.route(accountsOrigin + post, route => {
      const request = route.request();
      if (request.method() === "GET") {
        const comments = writes.length && !removed ? [first, saved] : [first];
        const viewer = { authorId: state.currentAuthorId(), access: "verified" };
        return route.fulfill({ json: { ...thread, viewer, comments, commentCount: comments.length } });
      }
      const command = request.postDataJSON();
      writes.push(command);
      if (writes.length === 1) return route.abort("failed");
      if (writes.length === 5) return route.fulfill({ status: 403, json: { error: "verification_required" } });
      return route.fulfill({ json: { requestId: command.requestId, targetId: saved.id } });
    });
    const root = page.getByRole("textbox", { name: "Add a comment" });
    const submit = async (target: string, text: string) => {
      if (target === "reply") await page.getByRole("button", { name: "Reply", exact: true }).click();
      await page.getByRole("textbox", { name: "Add a " + target }).fill(text);
      await page.getByRole("button", { name: "Send " + target, exact: true }).click();
    };
    const retry = page.getByRole("button", { name: "Send " + kind + " again" });
    await page.goto(accountSong);
    await expect(root).toBeEditable();
    const before = await page.evaluate(() => Object.keys(sessionStorage));
    await submit(kind, "  " + body + "  ");
    await expect(retry).toBeEnabled();
    await expect(page.getByText(body, { exact: true })).toBeVisible();
    expect(writes).toEqual([{ kind: "comment", body, parentId, authorId: verified.viewer.authorId, communityId,
      requestId: expect.any(String) }]);
    const pending = await page.evaluate(keys => Object.entries(sessionStorage).filter(([key]) => !keys.includes(key)), before);
    expect(pending).toEqual([[expect.stringMatching(/^pirate\.comment\.v1\.[a-f0-9]{64}$/), writes[0]!.requestId]]);

    removed = true;
    state.signedInAs("second");
    await page.reload();
    await expect(root).toBeEditable();
    await expect(root).toHaveValue("");
    await expect(page.getByText(body, { exact: true })).toHaveCount(0);
    expect(writes).toHaveLength(1);
    await submit(kind, body);
    await expect(root).toHaveValue("");
    await expect(root).toBeEditable();
    expect(writes[1]).toMatchObject({ authorId: state.currentAuthorId() });
    state.signedInAs("first");
    await page.reload();
    await expect(root).toBeEditable();
    // Neither a different target nor a changed draft may consume the pending ID.
    await submit(kind === "reply" ? "comment" : "reply", body);
    await expect(root).toHaveValue("");
    await expect(root).toBeEditable();
    await submit(kind, body + " edited");
    await expect(root).toHaveValue("");
    await expect(root).toBeEditable();
    expect(new Set(writes.map(write => write.requestId)).size).toBe(4);

    await submit(kind, body);
    await expect(retry).toBeEnabled();
    expect(writes[4]).toEqual(writes[0]);
    await page.reload();
    await expect(root).toBeEditable();
    expect(writes).toHaveLength(5);
    await submit(kind, body);
    await expect(root).toHaveValue("");
    await expect(root).toBeEditable();
    await expect(page.getByText("Original request received.", { exact: true })).toBeVisible();
    await expect(page.getByText("Change saved.")).toHaveCount(0);
    expect(writes[5]).toEqual(writes[0]);
    expect(await page.evaluate(key => sessionStorage.getItem(key), pending[0]![0])).toBeNull();
    await submit(kind, body);
    await expect(root).toHaveValue("");
    await expect(root).toBeEditable();
    await expect(page.getByText("Change saved.", { exact: true })).toBeVisible();
    await expect(page.getByText("Original request received.")).toHaveCount(0);
    expect(writes).toHaveLength(7);
    expect(writes[6]!.requestId).not.toBe(writes[0]!.requestId);
  });
}

for (const failure of ["throw", "ignore", "read-only", "read"]) {
  const kind = failure === "ignore" ? "reply" : "comment";
  test(`an old receipt cannot clear an identical ${kind} after failed cleanup (${failure})`, async ({ page }) => {
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
    const writes: string[] = [];
    if (failure === "read") await page.setViewportSize({ width: 1280, height: 800 });
    await page.route(origin + post, async route => {
      const request = route.request();
      if (request.method() === "GET") return route.fulfill({ json: member });
      writes.push(request.postDataJSON().requestId);
      if (failure === "read" && writes.length === 1) {
        // Arm only after dispatch so reservation and its readback succeed.
        await page.evaluate(() => {
          const get = Storage.prototype.getItem;
          Storage.prototype.getItem = function (this: Storage, key: string) {
            if (this !== sessionStorage || !key.startsWith("pirate.comment.")) return get.call(this, key);
            Storage.prototype.getItem = get;
            performance.mark("cleanup-read-failed");
            throw new DOMException("Read denied");
          };
        });
      }
      // Return the first receipt again, even if its comment has disappeared.
      const replay = writes.length <= 2;
      return route.fulfill({ json: { requestId: replay ? writes[0] : writes[2], targetId: replay ? "old" : "new" } });
    });
    await page.goto(songUrl);
    const root = page.getByRole("textbox", { name: "Add a comment" });
    const draft = page.getByRole("textbox", { name: "Add a " + kind });
    const send = page.getByRole("button", { name: "Send " + kind, exact: true });
    const body = "Same words";
    const compose = async () => {
      if (kind === "reply") await page.getByRole("button", { name: "Reply", exact: true }).click();
      await draft.fill(body);
    };
    await compose();
    if (failure !== "read") await failNextCommentRemoval(page, failure);
    await send.click();
    if (failure !== "read")
      await expect(page.getByText("Change saved. Couldn’t clear the request in this tab.")).toBeVisible();
    await expect(root).toHaveValue("");
    if (failure === "read") {
      await expect(root).toBeEditable();
      expect(await page.evaluate(() => performance.getEntriesByName("cleanup-read-failed").length)).toBe(1);
      // Reopen the song on a new history entry before losing the in-memory guard.
      await page.getByRole("region", { name: "Communities", exact: true }).getByRole("link").click();
      await expect(page).toHaveURL(origin + "/#/community");
      await page.getByRole("link", { name: "Published fixture song", exact: true }).click();
      await expect(page).toHaveURL(songUrl);
    }
    if (failure !== "throw") await page.reload();
    await expect(root).toBeEditable();
    expect(writes).toHaveLength(1);
    await compose();
    if (failure === "read-only") {
      await page.evaluate(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
          if (this !== sessionStorage || !key.startsWith("pirate.comment.")) return set.call(this, key, value);
          Storage.prototype.setItem = set;
          throw new DOMException("Read only");
        };
      });
      await send.click();
      await expect(page.getByText("Couldn’t save the request in this tab. This attempt wasn’t sent.")).toBeVisible();
      await expect(draft).toBeEditable();
      await expect(draft).toHaveValue(body);
      expect(writes).toHaveLength(1);
    }
    await send.click();
    const retry = page.getByRole("button", { name: "Send " + kind + " again" });
    await expect(retry).toBeEnabled();
    await expect(draft).toHaveValue(body);
    expect(writes).toHaveLength(2);
    expect(writes[1]).not.toBe(writes[0]);
    await retry.click();
    await expect(root).toHaveValue("");
    await expect(root).toBeEditable();
    expect(writes).toEqual([writes[0], writes[1], writes[1]]);
  });
}

test("denied tab storage leaves the comment editable without dispatch", async ({ page }) => {
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const writes: string[] = [];
  await page.route(origin + post, route => {
    if (route.request().method() === "GET") return route.fulfill({ json: member });
    writes.push(route.request().postData()!);
    return route.abort("failed");
  });
  await page.goto(songUrl);
  const draft = page.getByRole("textbox", { name: "Add a comment" });
  await draft.fill("Still unsent");
  await page.evaluate(() => {
    Storage.prototype.setItem = () => { throw new DOMException("Storage full", "QuotaExceededError"); };
  });
  await page.getByRole("button", { name: "Send comment" }).click();
  await expect(page.getByText("Couldn’t save the request in this tab. This attempt wasn’t sent.")).toBeVisible();
  await expect(draft).toBeEditable();
  await expect(draft).toHaveValue("Still unsent");
  expect(writes).toEqual([]);
});

test("phone palm check survives switching to Very.org (pagehide) and offers a second-phone code", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => "Mozilla/5.0 (Linux; Android 14)" });
  });
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true, boundedSession: true });
  const key = "A".repeat(43) + "=";
  const launchUrl = "veros://verify?" + new URLSearchParams({ sessionId: "sess1", key, action: "verify" });
  let verified = false, readyToComplete = false, voted = false;
  const steps: string[] = [];
  await page.route(origin + post + "**", route => {
    const request = route.request();
    if (request.method() === "GET") {
      return route.fulfill({
        json: {
          ...member,
          score: voted ? 9 : 8,
          viewerVote: voted ? "up" : null,
          voteVersion: voted ? 1 : 0,
          viewer: { authorId: ownerAuthorId, access: verified ? "verified" : "verify" },
        },
      });
    }
    const body = request.postDataJSON();
    if (body.verification) {
      steps.push(body.verification);
      if (body.verification === "open") return route.fulfill({ json: { state: "pending", launchUrl } });
      if (body.verification === "poll") {
        if (!readyToComplete) return route.fulfill({ json: { state: "pending" } });
        verified = true;
        return route.fulfill({ json: { state: "complete" } });
      }
      return route.fulfill({ json: { state: "cancelled" } });
    }
    steps.push("vote");
    voted = true;
    return route.fulfill({ json: { requestId: body.requestId, targetId: catalogPostId } });
  });

  await page.goto(songUrl);
  const up = votes(page, "Published fixture song").getByRole("button", { name: "Upvote" });
  await up.click();

  const sheet = page.getByRole("dialog", { name: "Scan your palm" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Scan with another phone" }).click();
  await expect(sheet.getByRole("img", { name: "QR code for the Very.org app" })).toBeVisible();
  await sheet.getByRole("button", { name: "Back" }).click();
  await expect(sheet.getByRole("button", { name: "Open Very.org app" })).toBeVisible();

  await sheet.getByRole("button", { name: "Open Very.org app" }).click();
  await expect(page.getByRole("dialog", { name: "Waiting for Very.org" })).toBeVisible();

  // Switching to the verifier app on mobile can fire pagehide and hide the tab.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByRole("dialog", { name: "Waiting for Very.org" })).toBeVisible();
  expect(steps).not.toContain("cancel");

  readyToComplete = true;
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    document.dispatchEvent(new Event("visibilitychange"));
  });

  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(up).toHaveAttribute("aria-pressed", "true");
  expect(steps).not.toContain("cancel");
  expect(steps).toContain("vote");
});
