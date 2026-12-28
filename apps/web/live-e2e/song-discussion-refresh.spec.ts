import { expect, test } from "@playwright/test";
import { catalogPostId, communityId, origin, ownerAuthorId, serveCommunity } from "./community-fixture.ts";

const score = { score: 0, viewerVote: null, voteVersion: 0 };
const roots = Array.from({ length: 26 }, (_, i) => ({
  ...score, id: (i + 1).toString(16).padStart(64, "0"), parentId: null,
  authorId: ownerAuthorId, handle: "member", body: "Root " + (i + 1),
  createdAt: 1800000000000 + i, moderation: "delete",
}));
const reply = { ...roots[0]!, id: "f".repeat(64), parentId: roots[0]!.id, createdAt: 1800000000026,
  authorId: "0x" + "b".repeat(64), handle: "visitor", body: "New reply", moderation: null };
const engagement = origin + "/api/posts/" + catalogPostId + "/engagement**";
const member = { ...score, postId: catalogPostId, communityId, viewer: { authorId: ownerAuthorId, access: "verified" } };
const changedMessage = "Comments have changed. Refresh to see the latest discussion.";

for (const replacement of [false, true]) {
  const change = replacement ? "a reply replaces a deleted root" : "another member replies";
  test(`phone refresh starts over when ${change} before the cursor`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
    const total = replacement ? 26 : 27;
    const boundary = roots[replacement ? 24 : 23]!.id;
    const requests: string[] = [];
    let changed = false;
    // Explicit HTTP snapshots of another account's activity between reads.
    await page.route(engagement, route => {
      const request = route.request();
      const query = new URL(request.url()).search;
      requests.push(request.method() + query);
      if (request.method() !== "GET") return route.abort();
      const thread = { ...member, commentCount: changed ? total : 26 };
      if (query === "?cursor=" + roots[24]!.id)
        return route.fulfill({ json: { ...thread, comments: [roots[25]], nextCursor: null } });
      if (query === "?cursor=" + roots[23]!.id)
        return route.fulfill({ json: { ...thread, comments: roots.slice(24), nextCursor: null } });
      if (query) return route.abort();
      const comments = changed
        ? [roots[0], reply, ...roots.slice(replacement ? 2 : 1, replacement ? 25 : 24)]
        : roots.slice(0, 25);
      return route.fulfill({ json: { ...thread, comments, nextCursor: changed ? boundary : roots[24]!.id } });
    });

    await page.goto(origin + "/#song-" + catalogPostId);
    const comments = page.getByRole("region", { name: "Comments", exact: true });
    const rows = comments.getByText(/^(Root \d+|New reply)$/);
    const bodies = roots.map(row => row.body);
    const more = comments.getByRole("button", { name: "More comments" });
    const refresh = comments.getByRole("button", { name: "Refresh comments" });
    const draft = comments.getByRole("textbox", { name: "Add a comment" });
    await expect(rows).toHaveText(bodies.slice(0, 25));
    const notice = comments.getByRole("status").filter({ hasText: changedMessage });
    await expect(notice).toHaveCount(0);
    await expect(refresh).toBeEnabled();
    await draft.fill("Keep my draft");
    changed = true;
    await more.click();
    await expect(rows).toHaveText(bodies);
    await expect(page.getByRole("button", { name: "Comments, " + total, exact: true })).toBeVisible();
    await expect(more).toHaveCount(0);
    await expect(refresh).toBeVisible();
    if (replacement) await expect(notice).toHaveCount(0);
    else await expect(notice).toBeVisible();
    const reads = ["GET", "GET?cursor=" + roots[24]!.id];
    expect(requests).toEqual(reads);
    // Root 25 moves to page two when the total grows. Its draft must not trigger a cursor walk.
    await comments.getByRole("button", { name: "Reply", exact: true }).nth(24).click();
    const replyDraft = comments.getByRole("textbox", { name: "Add a reply" });
    await replyDraft.fill("Keep my reply");
    if (!replacement) await expect(notice).toBeVisible();
    await refresh.click();
    const fresh = ["Root 1", "New reply", ...bodies.slice(replacement ? 2 : 1)];
    await expect(rows).toHaveText(fresh.slice(0, 25));
    await expect(notice).toHaveCount(0);
    await expect(replyDraft).toHaveValue("Keep my reply");
    if (!replacement) await expect(comments.getByRole("button", { name: "Send reply" })).toBeDisabled();
    await expect(comments.getByText("New reply", { exact: true })).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath("refreshed-comments.png") });
    await expect(more).toBeEnabled();
    expect(requests).toEqual([...reads, "GET"]);
    await more.click();
    await expect(rows).toHaveText(fresh);
    await expect(notice).toHaveCount(0);
    await expect(refresh).toBeEnabled();
    await expect(more).toHaveCount(0);
    await expect(replyDraft).toHaveValue("Keep my reply");
    await expect(comments.getByRole("button", { name: "Send reply" })).toBeEnabled();
    await comments.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(draft).toHaveValue("Keep my draft");
    expect(requests).toEqual([...reads, "GET", "GET?cursor=" + boundary]);
  });
}

for (const received of [false, true]) {
  const feedback = received ? "Change saved." : "Couldn’t confirm your change.";
  test(`phone keeps refresh after shrinkage alongside “${feedback}”`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
    const requests: string[] = [];
    let sent = false, removed = false, replaced = false;
    await page.route(engagement, route => {
      const request = route.request();
      const query = new URL(request.url()).search;
      requests.push(request.method() + query);
      if (request.method() === "POST") {
        sent = true;
        if (!received) return route.abort("failed");
        return route.fulfill({ json: { requestId: request.postDataJSON().requestId, targetId: "e".repeat(64) } });
      }
      if (!removed) return route.fulfill({ json: { ...member, comments: roots.slice(0, 25),
        commentCount: sent && received ? 27 : 26, nextCursor: roots[24]!.id } });
      // Root 2 and any newly saved comment disappeared before the second page arrived.
      const thread = { ...member, commentCount: 25, nextCursor: null };
      if (query === "?cursor=" + roots[24]!.id)
        return route.fulfill({ json: { ...thread, comments: [roots[25]] } });
      if (query) return route.abort();
      const comments = replaced ? [roots[0], reply, ...roots.slice(3)] : [roots[0], ...roots.slice(2)];
      return route.fulfill({ json: { ...thread, comments } });
    });

    await page.goto(origin + "/#song-" + catalogPostId);
    const comments = page.getByRole("region", { name: "Comments", exact: true });
    const input = comments.getByRole("textbox", { name: "Add a comment" });
    const more = comments.getByRole("button", { name: "More comments" });
    const refresh = comments.getByRole("button", { name: "Refresh comments" });
    const notice = comments.getByRole("status").filter({ hasText: changedMessage });
    const message = comments.getByText(feedback, { exact: true });
    const rows = comments.getByText(/^(Root \d+|New reply)$/);
    const tail = roots.slice(2).map(row => row.body);
    await input.fill("My comment");
    await comments.getByRole("button", { name: "Send comment", exact: true }).click();
    await expect(message).toBeVisible();
    expect(requests.filter(method => method === "POST")).toHaveLength(1);
    const beforeMore = [...requests];
    removed = true;
    await more.click();
    await expect(rows).toHaveCount(26);
    await expect(more).toHaveCount(0);
    await expect(notice).toBeVisible();
    await refresh.evaluate(button => button.scrollIntoView({ block: "center" }));
    for (const item of [notice, message, input, refresh]) {
      await expect(item).toBeInViewport({ ratio: 1 });
      expect(await item.evaluate(element => {
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
    }
    await page.screenshot({ path: test.info().outputPath("changed-comments.png") });
    const reads = [...beforeMore, "GET?cursor=" + roots[24]!.id];
    expect(requests).toEqual(reads);

    await refresh.click();
    await expect(rows).toHaveText(["Root 1", ...tail]);
    await expect(notice).toHaveCount(0);
    await expect(more).toHaveCount(0);
    await expect(refresh).toBeEnabled();
    expect(requests).toEqual([...reads, "GET"]);
    // A new reply replaces Root 3 without changing the single-page total.
    replaced = true;
    await refresh.click();
    await expect(rows).toHaveText(["Root 1", "New reply", ...tail.slice(1)]);
    await expect(notice).toHaveCount(0);
    await expect(refresh).toBeEnabled();
    await expect(message).toBeVisible();
    await expect(input).toHaveValue(received ? "" : "My comment");
    if (!received) {
      await expect(input).not.toBeEditable();
      await expect(comments.getByRole("button", { name: "Send comment again" })).toBeEnabled();
    }
    expect(requests).toEqual([...reads, "GET", "GET"]);
  });
}
