import { expect, type Browser, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { liveBroadcastView, liveSetupView, ownerAuthorId, policy, type LiveFixtureBroadcast } from "../community-fixture.ts";
import { wallet, invite, handle, payer, purchase, amount, postage, review, walletSignature } from "./live-wallet.ts";
import { holdFirstStart } from "./live-delay.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).first();

export async function packedLive(page: Page, browser: Browser, pack: (target: Page) => Promise<void>,
  { host, origin, communityId, canonicalOrigin }: Record<"host" | "origin" | "communityId" | "canonicalOrigin", string>,
  delay: "headers" | "body" | "expired" | "ended" | "short") {
  const authority = "0x" + "a".repeat(64), token = "c".repeat(64);
  const scope = JSON.stringify([host, communityId, canonicalOrigin, 2, authority]);
  const setup = liveSetupView({ id: randomUUID(), communityId, accountId: randomUUID(), title: "Evening session", createdAtMs: Date.now() });
  const terms = { method: "contract", network: "Gnosis", community: communityId, contractAddress: postage,
    amountDisplay: amount, expiresAtMs: Date.now() + 300_000 };
  const invitation = "/api/live/setup/reserve/" + invite, sponsorUrl = "/api/public/live-payment/" + handle;
  const byInvite = "1".repeat(64), byPayment = "2".repeat(64);
  const records: LiveFixtureBroadcast[] = [], captures = new Set<string>();
  let setups = 0, reserves = 0, issued = 0, starts = 0, beats = 0, paid = false, lost = false, ends = 0;
  const files = new Map<string, Buffer>();
  async function open(target: Page, hosting: boolean) {
    target.setDefaultTimeout(15_000);
    await pack(target);
    await target.route(origin + "/**", async route => {
      const r = route.request(), path = new URL(r.url()).pathname, method = r.method(), h = await r.allHeaders();
      expect(h.cookie || h.referer).toBeFalsy();
      const headers = { "access-control-allow-origin": host, "cache-control": "no-store" };
      const json = (json: object, status = 200) => route.fulfill({ headers, status, json });
      if (!path.startsWith("/api/named/")) {
        expect(h.authorization).toBeUndefined();
        if (path.endsWith("/pirate-client.json")) return json({ schema: "pirate.community-client-config/1",
          communityId, canonicalOrigin, publicVideo: true, memberAccess: { authority, generation: 2, origins: [host] } });
        if (path.startsWith("/api/capabilities")) return json({ schema: "pirate.community-capabilities/1", policyVersion: policy,
          signIn: true, membership: false, creatorConnection: false, upload: false, publication: false });
        if (path === sponsorUrl) return json({ funding: { ...terms, phase: paid ? "preparing" : "review",
          transactions: paid ? [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + purchase }] : [] } });
        const row = records[0];
        if (row && path === "/api/public/live-post/" + liveBroadcastView(row).slug)
          return json({ broadcast: { ...liveBroadcastView(row), communityId } });
        if (row && path.startsWith("/api/public/live/" + row.postId + "/")) {
          const file = path.split("/").pop()!;
          expect(files.has(file)).toBeTruthy();
          return route.fulfill({ headers, body: files.get(file)!, contentType: file.endsWith("m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4" });
        }
        return route.fallback();
      }
      expect(h.origin).toBe(host);
      expect(h["x-csrf-token"]).toBeUndefined();
      if (path.startsWith("/api/named/actions/payer/live/")) {
        expect(hosting).toBe(false);
        const first = path.includes(invite);
        const access = first ? byInvite : byPayment;
        const signed = { payer, csrf: "payer-only", title: setup.title };
        if (path.endsWith("/challenge") || path.endsWith("/verify")) {
          expect(h.authorization).toBeUndefined();
          if (path.endsWith("/challenge")) return json({ id: handle, message: "Pay for one stream" });
          expect(r.postDataJSON().signature).toBe(walletSignature);
          return json({ ...signed, token: access });
        }
        expect(h.authorization).toBe("Bearer " + access);
        if (path.endsWith("/continue")) return reserves ? json({ sponsorUrl, token: byPayment }) : json({}, 404);
        if (path.endsWith("/reserve/" + invite)) { reserves++; return json({ reserved: true }); }
        if (path.includes("/payment-review/")) return json({ handle, chainId: 100, funding: { ...terms,
          transactions: [], phase: "review", review: { ...review, community: communityId } } });
        if (path.includes("/payment-progress/")) return json({ recorded: true });
        if (!path.includes("/payment-confirmation/")) return json(signed);
        if (paid && !lost) { lost = true; return route.abort("connectionreset"); }
      } else {
        expect(hosting).toBe(true);
        expect(h.authorization).toBe("Bearer " + token);
      }
      if (path === "/api/named/session") return json({ authenticated: true, csrf: "", communityId, generation: 2,
        expiresAt: Date.now() + 43200000, expiresInMs: 43200000, liveRemainingMs: delay === "short" ? 86399000 : 2592000000,
        mossAddress: "0x" + "9".repeat(40), authorId: ownerAuthorId, publisher: false, livePaid: true, liveHost: true,
        publicResults: "unavailable", creator: null, pendingConnection: null });
      if (path.endsWith("/live/active")) return json({ active: null });
      if (path.endsWith("/reserved-setup")) return json(reserves ? { setupId: setup.id } :
        { setupId: null, ...(setups && { invitation: { title: setup.title, reservationPath: invitation } }) });
      if (path.endsWith("/live/setup")) {
        setups++;
        expect(r.postDataJSON().title).toBe(setup.title);
        return json({ setup, reservationPath: invitation }, 201);
      }
      if (path.endsWith("/setup/" + setup.id)) return json({ setup });
      if (path.endsWith("/payment-link")) {
        if (method === "POST") issued++;
        return issued ? json({ sponsorUrl }) : json({}, 404);
      }
      if (path.includes("/payment-confirmation/")) return json({ handle, chainId: 100, ...(paid
        ? { phase: "ready", tx: purchase, validUntilMs: Date.now() + 60000 } : { phase: "waiting" }) });
      if (path.endsWith("/go-live")) {
        starts++;
        expect(paid).toBe(true);
        if (!records.length) records.push({ id: randomUUID(), setupId: setup.id, postId: "0x" + "5".repeat(64),
          title: setup.title, state: "live", startedAtMs: Date.now(), replayUntilMs: Date.now() + 86400000, files });
      }
      const row = records[0];
      if (!row) return json({}, 404);
      if (method !== "GET") captures.add(h["x-live-capture"]!);
      if (path.endsWith("/heartbeat")) {
        if (++beats === 1) return route.abort("connectionreset");
        return json({ received: true });
      }
      if (path.includes("/file/")) {
        expect(h["x-pirate-upload"]).toBeTruthy();
        files.set(path.split("/").pop()!, r.postDataBuffer()!);
        return json({ stored: true }, 201);
      }
      if (path.endsWith("/end")) { ends++; row.state = "ended"; row.endedAtMs = Date.now(); }
      return json({ setup, broadcast: { ...liveBroadcastView(row), communityId } });
    });
  }
  await open(page, true);
  await page.addInitScript(({ scope, token }) => {
    sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({ scope, until: Date.now() + 43200000 }));
    sessionStorage.setItem("pirate.named-member.token", token);
  }, { scope, token });
  if (delay !== "short") await holdFirstStart(page, delay);
  await page.goto(host + "/#/publish");
  if (delay === "short") {
    await expect(page.getByText(/Your sign-in ends soon/)).toBeVisible();
    await expect(button(page, "Continue to payment")).toHaveCount(0);
    expect(setups).toBe(0);
    return;
  }
  await page.getByLabel("Live title").fill(setup.title);
  await button(page, "Continue to payment").click();
  async function copy(label: string) {
    if (delay === "body") {
      await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
      await button(page, label).click();
      return page.locator("input[readonly]").first().inputValue();
    }
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: host });
    await button(page, label).click();
    await expect(button(page, "Copied")).toBeVisible();
    return page.evaluate(() => navigator.clipboard.readText());
  }
  const link = await copy("Copy link");
  expect(link).toBe(host + "/#/live-invite/" + invite);
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  try {
    await open(tab, false);
    const { sends } = await wallet(tab, async () => { paid = true; return purchase; });
    await tab.goto(link);
    await tab.getByRole("region", { name: "Storage payment" }).getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(tab.getByText(setup.title, { exact: true })).toBeVisible();
    await button(tab, "Reserve").click();
    await expect(button(tab, "Pay")).toBeEnabled();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const payment = await copy("Copy payment link");
    expect(payment).toBe(host + "/#/live-payment/" + handle);
    expect(tab.url()).toBe(payment);
    // Open the payment URL with no invitation session. Reauthenticate
    // for the same order, without borrowing the host's grant.
    if (delay === "headers") {
      await tab.evaluate(() => sessionStorage.clear());
      await tab.goto("about:blank");
      await tab.goto(payment);
      await button(tab, "Sign in to pay").click();
    } else await tab.reload();
    expect(sends()).toEqual([]);
    await button(tab, "Pay").click();
    const warning = tab.getByText("If the storage server is lost, a backup can’t recover this payment.");
    await expect(tab.getByText("1 of 2")).toBeVisible();
    await expect(warning).toBeInViewport({ ratio: 1 });
    await button(tab, "Approve 6.08 xBZZ").click();
    await expect(tab.getByText("2 of 2")).toBeVisible({ timeout: 15000 });
    await expect(warning).toBeInViewport({ ratio: 1 });
    await button(tab, "Pay 6.08 xBZZ").click();
    await expect.poll(() => lost, { timeout: 15000 }).toBe(true);
    await tab.reload();
    await expect(tab.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", "https://gnosisscan.io/tx/" + purchase);
    await expect(button(tab, "Pay")).toHaveCount(0);
    expect(sends()).toHaveLength(2);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await button(page, "Open camera").click();
    await button(page, "Go live").click();
    if (delay === "ended" || delay === "expired") {
      await expect(page.getByText(/Don’t pay again/)).toBeVisible({ timeout: 16000 });
      await page.evaluate(() => window.dispatchEvent(new Event("late-start")));
      expect(files.size).toBe(0);
    } else {
      await expect(button(page, "End live")).toBeVisible({ timeout: 16000 });
      await expect.poll(() => beats > 1 && files.has("segment-2.m4s"), { timeout: 20000 }).toBe(true);
      await button(page, "End live").click();
      await page.getByRole("dialog", { name: "End live?" }).getByRole("button", { name: "End live", exact: true }).click();
      await expect.poll(() => ends, { timeout: 20000 }).toBe(1);
      await tab.goto(host + liveBroadcastView(records[0]!).postPath);
      await expect.poll(() => tab.locator("video").first().evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 15000 }).toBeGreaterThan(0);
    }
    expect([...captures][0]).toMatch(/^[0-9a-f-]{36}$/);
    expect([setups, reserves, issued, starts, records.length, captures.size]).toEqual([1, 1, 1, 2, 1, 1]);
    expect(sends()).toHaveLength(2);
    console.log("Packed Live", { delay, setups, reserves, issued, starts, beats, files: files.size, ends });
  } finally { await tab.close(); }
}
