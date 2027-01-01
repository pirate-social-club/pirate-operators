import { expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { fixtureOwner } from "../account-fixture.ts";
import { openingAnswer } from "../capabilities-fixture.ts";
import { ownerAuthorId as authorId, policy } from "../community-fixture.ts";

type Site = { host: string; origin: string; communityId: string; canonicalOrigin: string };
const accountId = "11111111-1111-4111-8111-111111111111", address = "0x" + "5".repeat(40);
const authority = "0x" + "a".repeat(64), token = "1".repeat(64);
const creditId = "credit_0001", asset = "0x" + "1".repeat(40);
const postId = "0x" + "b".repeat(64);
const author = "/api/public/authors/" + authorId;

async function member(page: Page, { host, origin, communityId, canonicalOrigin }: Site, signedIn = true, blocked = false) {
  const owner = fixtureOwner(communityId, accountId, authorId);
  const avatarRef = author + "/media/avatar/" + "a".repeat(64) + ".png";
  Object.assign(owner.profile, { avatarRef });
  owner.capabilities.publicMedia = true;
  const scope = JSON.stringify([host, communityId, canonicalOrigin, 2, authority]);
  const calls: string[] = [];
  let verified = false, accepted = 0;
  const credit = () => ({ credit_id: creditId, offer_id: "offer_0001", account_id: accountId, chain_id: 6343,
    token_address: asset, token_decimals: 6, amount_atomic: "180000", paid_atomic: "0", payment_id: null,
    claim: { status: accepted ? "accepted" : "unclaimed", payout_status: "awaiting_payment" } });
  await page.addInitScript(({ scope, token, signedIn }) => {
    if (signedIn && !sessionStorage.getItem("fixture-started")) {
      sessionStorage.setItem("fixture-started", "1");
      sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({ scope, until: Date.now() + 3600000 }));
      sessionStorage.setItem("pirate.named-member.token", token);
    }
    Object.defineProperty(navigator, "share", { value: async ({ url }: ShareData) => {
      document.documentElement.dataset.shared = url;
    } });
  }, { scope, token, signedIn });
  await page.route(origin + "/**", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const headers = await request.allHeaders();
    expect(headers.cookie || headers.referer).toBeFalsy();
    const json = (json: object, status = 200) => route.fulfill({ json, status, headers: {
      "access-control-allow-origin": host, "cache-control": "no-store",
    } });
    if (!path.startsWith("/api/named/")) {
      expect(headers.authorization).toBeUndefined();
      if (path === "/.well-known/pirate-client.json") return json({ schema: "pirate.community-client-config/1",
        communityId, canonicalOrigin, defaultLanguage: "en", memberAccess: { authority, generation: 2, origins: [host] } });
      if (path.startsWith("/api/capabilities")) {
        const full = { schema: "pirate.community-capabilities/1", policyVersion: policy, signIn: true,
          creatorConnection: false, membership: false, upload: false, publication: false, rewards: true };
        return json(path.endsWith("/opening") ? openingAnswer(full) : full);
      }
      if (path === "/api/feed") return json({ schema: "pirate.community-feed/1", communityId, posts: [{
        manifest: { schema: "pirate.community-post/3", postId, authorId, title: "Night crossing",
          language: "en", rating: "general" }, audioUrl: "/api/public/posts/" + postId + "/audio",
        postUrl: "/#song-" + postId, transactionHash: "0x" + "5".repeat(64),
      }] });
      if (path === "/api/public/authors") return json({ schema: "pirate.community-profile-list/1",
        communityId, profiles: [owner.profile] });
      if (path === avatarRef) return route.fulfill({ headers: { "access-control-allow-origin": host },
        contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") });
      if (path === author) return json(owner.profile);
      if (path === author + "/activity") return json({ schema: "pirate.community-profile-activity/1",
        communityId, authorId, profile: owner.profile, items: [], window: "current-public-catalogue", nextCursor: null });
      return route.fallback();
    }
    expect(signedIn).toBe(true);
    expect(headers.origin).toBe(host);
    expect(headers.authorization).toBe("Bearer " + token);
    expect(headers["x-csrf-token"]).toBeUndefined();
    if (path === "/api/named/session") {
      expect(request.postDataJSON()).toEqual({ communityId, generation: 2 });
      return json({ authenticated: true, ...(blocked && { blocked }), csrf: "", communityId, generation: 2, expiresInMs: 3600000,
        expiresAt: Date.now() + 3600000, mossAddress: address, authorId, publisher: false,
        publicResults: "unavailable", creator: null, pendingConnection: null });
    }
    const action = path.slice("/api/named/actions/".length);
    calls.push(request.method() + " " + action);
    if (blocked && (action === "rewards/offers" || action.startsWith("profile/owner")))
      return json({ error: "account_blocked" }, 403);
    if (action.startsWith("profile/owner/mutations/"))
      return json({ schema: "pirate.community-profile-receipt-read/1", receipt: null });
    if (action === "profile/owner") {
      if (request.method() === "GET") return json(owner);
      expect(request.method()).toBe("PUT");
      const body = request.postDataJSON();
      expect(body).toMatchObject({ expectedRevision: 1, displayName: "Updated member", avatarRef });
      expect(headers["x-pirate-upload"]).toBeTruthy();
      Object.assign(owner.profile, { displayName: body.displayName, revision: 2 });
      return json({ schema: "pirate.community-profile-mutation/1", mutationId: body.mutationId, profile: owner.profile });
    }
    if (action === "notifications") return json({ schema: "pirate.community-notifications/1", communityId, viewerAuthorId: authorId,
      items: [{ kind: "claim_ready", id: creditId, at: Date.now() - 3600000, amountAtomic: "180000", tokenDecimals: 6 }] });
    if (action === "rewards/offers") return json({ practiceOnly: true, offers: [] });
    if (action === "rewards/wallet") return json({ schema: "pirate.learner-wallet/1", accountId, address,
      chainId: 6343, token: asset, decimals: 6, balanceAtomic: "0", operator: false, practiceOnly: true,
      drawings: [{ offerId: "offer_prior", drawingId: "1", cutoffAt: 1794070800000, state: "no_prize", qualified: true }] });
    if (action === "rewards/credits") {
      expect(headers["x-pirate-reward-owner"]).toBe(accountId);
      expect(url.search).toBe("?limit=100");
      return json({ object: "reward_credit_list", accountId, items: [credit()], next_cursor: null });
    }
    expect(request.method()).toBe("POST");
    if (action === "rewards/credits/" + creditId + "/claim") {
      if (verified) accepted++;
      return json({ outcome: verified ? "accepted" : "verification_missing", credit: credit() });
    }
    if (action === "rewards/claim-verification-intents" || action === "rewards/verification-intents/intent_0001/complete")
      return json({ intent_id: "intent_0001", state: verified ? "verified" : "pending",
        expires_at: Date.now() + 300000, launch_url: verified ? null : "veros://verify?sessionId=fixture" });
    throw Error(action);
  });
  return { calls, verify() { verified = true; }, accepted: () => accepted };
}

/** MOSS answers only a page that tells it its address. The community service is never told (see `member`). */
async function mossHears(page: Page, { host }: Site, open: () => Promise<void>) {
  const told: (string | undefined)[] = [];
  await page.route("https://account.megaeth.com/**", async route => {
    told.push((await route.request().allHeaders()).referer);
    return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>MOSS</title>" });
  });
  await open();
  await expect.poll(() => told.length).toBeGreaterThan(0);
  expect(told[0]).toBe(host + "/");
}

export async function signInJourney(page: Page, site: Site) {
  await member(page, site, false);
  await page.goto(site.host + "/#/community");
  await mossHears(page, site, () => page.getByRole("button", { name: "Sign in", exact: true }).first().click());
}

export async function sendJourney(page: Page, site: Site) {
  await member(page, site);
  await page.goto(site.host + "/wallet");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await mossHears(page, site, () => page.getByRole("dialog", { name: /^Send/ })
    .getByRole("button", { name: "Continue in wallet", exact: true }).click());
}

export async function profileJourney(page: Page, site: Site) {
  const state = await member(page, site);
  await page.goto(site.host + "/#/account");
  await page.getByRole("link", { name: "Edit", exact: true }).click();
  await page.locator("#profile-display-name").fill("Updated member");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Profile saved.")).toBeVisible();
  await page.goto(site.host + "/#/account");
  await page.reload();
  const layout = page.locator("[data-profile-layout]");
  await expect(layout).toContainText("Updated member");
  await expect(layout.locator("img").first()).toHaveAttribute("src", /^blob:/);
  await page.locator('[data-profile-more="sheet"]').click();
  await page.locator('[data-profile-more-action="share"]').click();
  const link = site.host + "/#profile-" + authorId;
  await expect(page.locator("html")).toHaveAttribute("data-shared", link);
  await page.goto(link);
  await page.reload();
  await expect(layout).toContainText("Updated member");
  expect(state.calls.filter(call => call === "PUT profile/owner")).toHaveLength(1);
}

export async function prizeJourney(page: Page, site: Site, blocked = false) {
  const state = await member(page, site, true, blocked);
  await page.goto(site.host + "/#/notifications");
  const row = page.getByRole("list", { name: "Activity" }).getByRole("listitem");
  await expect(row).toContainText("New");
  await page.reload();
  await expect(row).toContainText("You won");
  await expect(row).not.toContainText("New");
  await row.click();
  await expect(page).toHaveURL(site.host + "/wallet");
  await expect(page.getByText("No prize", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText("You won $0.18", { exact: true })).toBeVisible();
  expect(state.calls.filter(c => c.startsWith("POST"))).toEqual([]);
  await page.getByRole("button", { name: "Claim", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Claim", exact: true }).click();
  const verify = site.host + "/verify/very?purpose=reward_claim&return_to=%2Fwallet%3Fclaim%3Dcredit_0001&intent=intent_0001";
  await expect(page).toHaveURL(verify);
  await page.reload();
  await expect(page.getByAltText("Scan with Very.org to verify this claim")).toBeVisible();
  await expect(page).toHaveURL(verify);
  state.verify();
  await expect(page.getByText("Not paid yet", { exact: true })).toBeVisible({ timeout: 12000 });
  await expect(page).toHaveURL(site.host + "/wallet");
  await page.reload();
  await expect(page.getByText("Not paid yet", { exact: true })).toBeVisible();
  expect(state.accepted()).toBe(1);
  expect(state.calls.filter(c => c === "POST rewards/claim-verification-intents")).toHaveLength(1);
}

export async function botJourney(page: Page, site: Site) {
  const urls: string[] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { songButtons } from "../../test/fixtures/member-song-links.ts";
    console.log(JSON.stringify(await songButtons(...process.argv.slice(1))));
  `, site.communityId, site.canonicalOrigin, site.host], { encoding: "utf8" }).trim());
  await member(page, site, false);
  expect(urls).toHaveLength(2);
  for (const url of urls) {
    expect(url).toBe(site.host + "/#song-" + postId);
    await page.goto(url);
    await expect(page.getByRole("heading", { name: "Night crossing", level: 1 })).toBeVisible();
    await page.goto(site.host + "/#/community");
    await page.locator("[data-community-page]").waitFor();
    await page.locator("[data-community-post]").getByRole("button", { name: "Post options" }).click();
    await page.getByRole("menuitem", { name: "Share", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-shared", url);
    await page.goBack();
    await page.reload();
    await expect(page).toHaveURL(url);
    await expect(page.getByRole("heading", { name: "Night crossing", level: 1 })).toBeVisible();
  }
}
