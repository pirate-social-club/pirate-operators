import { expect, type Page } from "@playwright/test";
import { catalogPostId as postId, ownerAuthorId as authorId } from "../community-fixture.ts";
import { posting, title } from "./member-actions.ts";

// The packed phone supplies the session, real address guard and song UI.
// Hold just the next proof after the selected service response.
export async function memberDiscussion(
  page: Page,
  { host, origin, canonicalOrigin, communityId }: Record<"host" | "origin" | "canonicalOrigin" | "communityId", string>,
  stage: "vote refresh" | "comment transport" | "lost reply" | "cancel scan",
  hold: (wait: Promise<void>) => () => boolean,
) {
  await posting(page, host, origin, canonicalOrigin, communityId, true);
  const path = origin + "/api/named/actions/posts/" + postId + "/engagement";
  const headers = { "access-control-allow-origin": host, "cache-control": "no-store" };
  const root = { id: "b".repeat(64), parentId: null, authorId, handle: "member", body: "First verse",
    createdAt: 1800000000000, score: 0, viewerVote: null, voteVersion: 0, moderation: null };
  const vote = stage === "vote refresh", reply = stage === "lost reply", cancel = stage === "cancel scan";
  const writes: string[] = [], steps: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let waiting: (() => boolean) | undefined;
  let saved = false;
  await page.route(path, async route => {
    const request = route.request();
    expect(await request.headerValue("authorization")).toMatch(/^Bearer /);
    if (request.method() === "GET") {
      if (stage === "comment transport" && steps.includes("open") && !waiting) waiting = hold(wait);
      steps.push("read");
      return route.fulfill({ headers, json: { communityId, postId, viewer: { authorId, access: "verified" },
        score: saved && vote ? 1 : 0, viewerVote: saved && vote ? "up" : null, voteVersion: saved && vote ? 1 : 0,
        comments: [root], commentCount: 1, nextCursor: null } });
    }
    const command = request.postDataJSON();
    steps.push(command.verification ?? "write");
    if (command.verification) {
      if ((vote || cancel) && !waiting) waiting = hold(wait);
      // A slow scan has its own time. It takes nothing from the comment's.
      if (stage === "comment transport" && !waiting) await page.evaluate(() => {
        const now = Date.now;
        Date.now = () => now() + 65000;
      });
      const launchUrl = "veros://verify?" + new URLSearchParams({
        sessionId: "fixture", key: "A".repeat(43) + "=", action: "verify",
      });
      return route.fulfill({ headers, json: cancel ? { state: "pending", launchUrl } : { state: "complete" } });
    }
    writes.push(request.postData()!);
    if (reply && writes.length === 1) {
      waiting = hold(wait);
      return route.abort("connectionreset");
    }
    saved = true;
    return route.fulfill({ headers, json: { requestId: command.requestId, targetId: vote ? postId : "c".repeat(64) } });
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const up = page.getByRole("group", { name: "Votes on " + title, exact: true }).getByRole("button", { name: "Upvote" });
  const input = page.getByLabel(reply ? "Add a reply" : "Add a comment", { exact: true });
  const submit = vote ? up : button(reply ? "Send reply" : "Send comment");
  const loaded = page.waitForResponse(origin + "/api/named/actions/profile/owner");
  await page.goto(host + "/#song-" + postId);
  await loaded;
  await page.getByLabel("Add a comment", { exact: true }).fill("Root draft");
  if (reply) {
    await button("Reply").tap();
    await input.fill("Reply draft");
  }
  expect(steps).toContain("read");
  steps.length = 0;
  try {
    await submit.tap();
    await expect.poll(() => waiting?.()).toBe(true);
    await page.evaluate(() => {
      void window.pirateMediaWait!()!.then(() => { document.body.dataset.resumed = "yes"; });
    });
    if (cancel) {
      await page.getByRole("dialog").getByRole("button", { name: "Back", exact: true }).tap();
      await page.clock.fastForward(5100);
    } else if (!vote && !reply) {
      // The comment's whole time passes while timers sleep. The proof resumes before any timer.
      await page.evaluate(() => {
        const now = Date.now;
        Date.now = () => now() + 121000;
      });
      release();
    } else await page.clock.fastForward(vote ? 36000 : 121000);
    const retry = reply ? button("Send reply again") : submit;
    if (vote || cancel) {
      // TASK-SCAN.md drops stale scores/choices while the post-end read hangs, then offers Retry comments within 35 s.
      await expect(up).toHaveCount(0);
      if (cancel) {
        await expect(submit).toHaveCount(0);
        await page.clock.fastForward(31000);
      }
      await expect(button("Retry comments")).toBeEnabled();
      // A second stalled read behind Retry comments also frees at 35 s without losing the draft.
      await button("Retry comments").tap();
      await expect(button("Retry comments")).toBeDisabled();
      await page.clock.fastForward(36000);
      await expect(button("Retry comments")).toBeEnabled();
      release();
      await expect(page.locator("body")).toHaveAttribute("data-resumed", "yes");
      await button("Retry comments").tap();
      await expect(retry).toBeEnabled();
      await expect(input).toHaveValue("Root draft");
      await expect(input).toBeEditable();
    } else {
      await expect(retry).toBeEnabled();
      await expect(input).toHaveValue(reply ? "Reply draft" : "Root draft");
      if (!reply) await expect(input).toBeEditable();
      release();
      await expect(page.locator("body")).toHaveAttribute("data-resumed", "yes");
      await button("Refresh comments").tap();
      await expect(retry).toBeEnabled();
    }
    expect(steps).toEqual(["open", ...(!vote && !cancel ? ["read"] : []), ...(reply ? ["write"] : []), "read"]);
    if (cancel) return;
    await retry.tap();
    if (vote) await expect(up).toHaveAttribute("aria-pressed", "true");
    else await expect(page.getByLabel("Add a comment", { exact: true })).toHaveValue(reply ? "Root draft" : "");
    if (reply) await expect(page.getByText("Original request received.", { exact: true })).toBeVisible();
    if (stage === "comment transport") {
      // The text clears at acknowledgement. Wait for the read that omits the saved row.
      await expect(input).toBeEditable();
      await expect(page.getByText("Change saved.", { exact: true })).toBeVisible();
    }
    expect(steps.slice(-4)).toEqual(["open", "read", "write", "read"]);
    expect(writes).toHaveLength(reply ? 2 : 1);
    if (reply) expect(writes[1]).toBe(writes[0]);
    expect(JSON.parse(writes[0]!)).toEqual({ communityId, authorId, requestId: expect.any(String),
      ...(vote ? { kind: "vote", vote: "up", commentId: null, version: 0 }
        : { kind: "comment", parentId: reply ? root.id : null, body: reply ? "Reply draft" : "Root draft" }) });
  } finally { release(); }
}
