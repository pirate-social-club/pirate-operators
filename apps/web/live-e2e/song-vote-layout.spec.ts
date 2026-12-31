import { expect, test, type Locator } from "@playwright/test";
import { catalogPostId, communityId, origin, ownerAuthorId, serveCommunity } from "./community-fixture.ts";

async function box(control: Locator) {
  const rect = await control.boundingBox();
  expect(rect).not.toBeNull();
  return { ...rect!, right: rect!.x + rect!.width, center: rect!.y + rect!.height / 2 };
}

async function focusDown(group: Locator) {
  const down = group.getByRole("button", { name: "Downvote" });
  await group.getByRole("button", { name: "Upvote" }).focus();
  await group.page().keyboard.press("Tab");
  await expect(down).toBeFocused();
  expect(await down.evaluate(el => el.matches(":focus-visible") &&
    (getComputedStyle(el).outlineStyle !== "none" || getComputedStyle(el).boxShadow !== "none"))).toBe(true);
}

async function checkVotes(group: Locator, score: string, selected: "up" | "down" | null, mayWrap = false) {
  const up = group.getByRole("button", { name: "Upvote" });
  const down = group.getByRole("button", { name: "Downvote" });
  await expect(up).toHaveAttribute("aria-pressed", String(selected === "up"));
  await expect(down).toHaveAttribute("aria-pressed", String(selected === "down"));
  await expect(down).toBeEnabled();
  await expect(group).toHaveText(score);
  await group.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));

  await expect(group).toBeInViewport({ ratio: 1 });
  const pill = await box(group), left = await box(up), right = await box(down);
  expect(pill.height).toBeGreaterThanOrEqual(44);
  expect([left.width, left.height, right.width, right.height]).toEqual([40, 40, 40, 40]);
  expect(right.x - left.right).toBeGreaterThanOrEqual(32);
  expect(left.center).toBeCloseTo(pill.center, 0);
  expect(right.center).toBeCloseTo(pill.center, 0);
  expect(left.x).toBeGreaterThanOrEqual(pill.x);
  expect(right.right).toBeLessThanOrEqual(pill.right);

  // A long score can extend beyond its box. Measure the text between the visible arrows.
  const text = await group.getByText(score, { exact: true }).evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const bounds = range.getBoundingClientRect();
    return { lines: range.getClientRects().length, left: bounds.left, right: bounds.right,
      top: bounds.top, bottom: bounds.bottom };
  });
  if (!mayWrap) {
    expect(pill.height).toBe(44);
    expect(text.lines).toBe(1);
    expect(right.x - left.right).toBeCloseTo(Math.max(32, text.right - text.left), 0);
  }
  expect(text.top).toBeGreaterThanOrEqual(pill.y);
  expect(text.bottom).toBeLessThanOrEqual(pill.y + pill.height);
  expect(text.left).toBeGreaterThanOrEqual(left.right - 0.5);
  expect(text.right).toBeLessThanOrEqual(right.x + 0.5);
  expect(text.left).toBeGreaterThan((await box(up.locator("svg"))).right);
  expect(text.right).toBeLessThan((await box(down.locator("svg"))).x);
  expect((text.left + text.right) / 2).toBeCloseTo((left.right + right.x) / 2, 0);
  if (selected) {
    const active = await group.getByText(score, { exact: true }).evaluate(el => getComputedStyle(el).color);
    await expect(selected === "up" ? up : down).toHaveCSS("color", active);
    await expect(selected === "up" ? down : up).not.toHaveCSS("color", active);
  }
  for (const button of [up, down]) await button.click({ trial: true });
  expect(await group.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  return pill;
}

for (const width of [320, 390, 1280]) {
  test(`song votes and replies fit at ${width}px with keyboard selection`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
    const root = {
      id: "root", parentId: null, authorId: ownerAuthorId, handle: "member", body: "Verse",
      createdAt: 1800000000000, score: 7, viewerVote: null, voteVersion: 0, moderation: null,
    };
    const reply = { ...root, id: "reply", parentId: root.id, body: "Chorus",
      score: 12345, viewerVote: "up", voteVersion: 1 };
    const negative = { ...reply, id: "negative", handle: "listener", score: -12345, viewerVote: "down" };
    const large = { ...root, id: "large", handle: "contributor", score: Number.MIN_SAFE_INTEGER };
    const rows = [root, reply, negative, large,
      { ...reply, id: "maximum", parentId: large.id, handle: "author", score: Number.MAX_SAFE_INTEGER },
      { ...negative, id: "minimum", parentId: large.id, handle: "reviewer", score: Number.MIN_SAFE_INTEGER },
    ];
    // HTTP examples for the built page. Only the song vote changes on readback.
    let voted = false;
    await page.route(origin + "/api/posts/" + catalogPostId + "/engagement", route => {
      const request = route.request();
      if (request.method() === "POST") {
        const command = request.postDataJSON();
        expect(command).toMatchObject({ kind: "vote", commentId: null, vote: "down" });
        voted = true;
        return route.fulfill({ json: { requestId: command.requestId, targetId: catalogPostId } });
      }
      return route.fulfill({ json: {
        communityId, postId: catalogPostId, viewer: { authorId: ownerAuthorId, access: "verified" },
        score: voted ? 999 : 1000, viewerVote: voted ? "down" : null, voteVersion: voted ? 1 : 0,
        commentCount: rows.length, comments: rows, nextCursor: null,
      } });
    });
    await page.goto(origin + "/#song-" + catalogPostId);
    const votes = (label: string) => page.getByRole("group", { name: "Votes on " + label, exact: true });
    const song = votes("Published fixture song");
    const actions = page.getByRole("group", { name: "Post actions" });
    const comments = actions.getByRole("button", { name: "Comments, 6" });
    await expect(comments).toBeEnabled();
    await page.evaluate(async () => { await document.fonts.ready; });

    for (const selected of [false, true]) {
      const pill = await checkVotes(song, selected ? "999" : "1.0k", selected ? "down" : null);
      const count = await box(comments), rewards = await box(actions.getByRole("button", { name: /^Rewards,/ }));
      expect(count.height).toBe(44);
      expect(count.center).toBeCloseTo(pill.center, 0);
      expect(rewards.center).toBeCloseTo(pill.center, 0);
      expect(pill.right).toBeLessThan(count.x);
      expect(count.right).toBeLessThan(rewards.x);
      expect(rewards.right).toBeLessThanOrEqual((await box(actions)).right);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await focusDown(song);
      await actions.screenshot({ path: test.info().outputPath(selected ? "selected.png" : "neutral.png") });
      await page.keyboard.press(selected ? "Tab" : "Enter");
    }
    await expect(comments).toBeFocused();
    const parent = await checkVotes(votes("comment by member"), "7", null);
    const replyTo = (group: Locator) => page.getByRole("article").filter({ has: group })
      .getByRole("button", { name: "Reply", exact: true });
    const respond = replyTo(votes("comment by member"));
    const button = await box(respond);
    expect(button.center).toBeCloseTo(parent.center, 0);
    expect(button.x).toBeGreaterThan(parent.right);
    const positive = await checkVotes(votes("reply by member"), "12.3k", "up");
    expect(positive.x).toBeGreaterThan(parent.x);
    const listener = votes("reply by listener");
    const signed = await checkVotes(listener, "-12345", "down");
    expect(signed.x).toBeCloseTo(positive.x, 0);
    await focusDown(listener);
    await page.screenshot({ path: test.info().outputPath("thread.png") });
    const contributor = votes("comment by contributor");
    const limit = await checkVotes(contributor, "-9007199254740991", null, width < 400);
    const adjacent = await box(replyTo(contributor));
    expect(adjacent.x).toBeGreaterThan(limit.right);
    expect(adjacent.right).toBeLessThanOrEqual(width);
    await replyTo(contributor).click({ trial: true });
    await checkVotes(votes("reply by author"), "9007199254741.0k", "up");
    await checkVotes(votes("reply by reviewer"), "-9007199254740991", "down", width === 320);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("limits.png") });
    await respond.click();
    await expect(page.getByRole("textbox", { name: "Add a reply" })).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
