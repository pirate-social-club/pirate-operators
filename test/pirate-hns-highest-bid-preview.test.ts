// Real-chain Anvil V5 E2E + Playwright browser tests for the highest-bid $USDm auction preview (port 4183).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  atomicToBidFloor, classifySettleHoldings, formatAuctionTimeLeft, formatUsdm, parseUsdToAtomic, persistPendingOp,
  type CheckLabelResponse, type HighestBidPreviewState, type HoldingsResponseDto, type PreviewRoleId,
} from "../apps/web/src/shell/names/highest-bid-preview-adapter.ts";
import { startHighestBidPreviewServer } from "../harness/hns-member-names-highest-bid-preview-server.ts";

const SERVER_SCRIPT = fileURLToPath(new URL("../harness/hns-member-names-highest-bid-preview-server.ts", import.meta.url));
const require = createRequire(import.meta.url);

async function reqJson<T>(url: string, init?: RequestInit & { role?: PreviewRoleId }): Promise<{ status: number; body: T }> {
  const headers = new Headers(init?.headers);
  if (init?.role) headers.set("x-preview-role", init.role);
  if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await fetch(url, { ...init, headers });
  return { status: res.status, body: (await res.json()) as T };
}

type StepResp = { status?: string; intentId?: string; call?: { to: string; data: string } };
async function runSignAndResume(baseUrl: string, role: PreviewRoleId, init: StepResp): Promise<void> {
  assert.equal(init.status, "ready");
  assert.ok(init.intentId && init.call);
  let cur: StepResp = init;
  while (cur.status === "ready" && cur.call) {
    const signed: { status: number; body: { transactionHash: string } } = await reqJson<{ transactionHash: string }>(`${baseUrl}/api/preview/sign`, {
      method: "POST", role, body: JSON.stringify({ ...cur.call, intentId: init.intentId }),
    });
    assert.equal(signed.status, 200);
    const res: { status: number; body: StepResp } = await reqJson<StepResp>(`${baseUrl}/api/pirate-names/highest-bid-auctions/resume`, {
      method: "POST", role, body: JSON.stringify({ intentId: init.intentId, transactionHash: signed.body.transactionHash }),
    });
    assert.equal(res.status, 200);
    cur = res.body;
  }
  assert.equal(cur.status, "settled");
}

function listChildAnvilPids(parentPid: number): number[] {
  try {
    return execFileSync("pgrep", ["-P", String(parentPid), "anvil"], { encoding: "utf8" })
      .split("\n").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  } catch { return []; }
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function loadPlaywrightChromium(): { launch: (opts: { headless: boolean }) => Promise<any>; executablePath: () => string } | null {
  try {
    const pw = require("../apps/web/node_modules/@playwright/test") as { chromium: { launch: (opts: { headless: boolean }) => Promise<any>; executablePath: () => string } };
    const execPath = pw.chromium.executablePath();
    return execPath && existsSync(execPath) ? pw.chromium : null;
  } catch { return null; }
}

test("Highest-bid auction preview: rejects reserved ports 4177-4182 before startup", async () => {
  for (const port of [4177, 4178, 4179, 4180, 4181, 4182]) {
    await assert.rejects(() => startHighestBidPreviewServer({ port, autoBuild: false }), /reserved/);
  }
});

test("Highest-bid auction preview: decimal-agnostic USDm helpers, settle holdings classifier, QuotaExceededError guard", () => {
  assert.equal(formatUsdm(20_000_000n, 6), "$20");
  assert.equal(formatUsdm(25_500_000n, 6), "$25.50");
  assert.equal(formatUsdm(20_000_000_000_000_000_000n, 18), "$20");
  assert.equal(formatUsdm(25_500_000_000_000_000_000n, 18), "$25.50");
  assert.equal(parseUsdToAtomic("25.50", 6), 25_500_000n);
  assert.equal(parseUsdToAtomic("25.50", 18), 25_500_000_000_000_000_000n);
  assert.equal(atomicToBidFloor(25_500_000n, 6), 25.5);
  assert.equal(atomicToBidFloor(25_500_000_000_000_000_000n, 18), 25.5);
  assert.equal(formatAuctionTimeLeft(48 * 3600, 0), "Auction, 2 days left");
  assert.equal(formatAuctionTimeLeft(300, 0), "Auction, 5 min left");
  assert.equal(classifySettleHoldings(null, "reef.harbor"), "unknown");
  assert.equal(classifySettleHoldings({ indexUpToDate: false, holdings: [] }, "reef.harbor"), "unknown");
  assert.equal(classifySettleHoldings({ indexUpToDate: true, holdings: [] }, "reef.harbor"), "not_settled");

  const throwingStorage = {
    setItem() { throw new DOMException("Quota exceeded", "QuotaExceededError"); },
    removeItem() {},
  };
  assert.equal(
    persistPendingOp(throwingStorage, "k", { instanceId: "i", kind: "create", intentId: "0x1", txHash: null, name: "wave.harbor", signState: "signing" }),
    false,
  );
});

test("Highest-bid auction preview: all 6 flows on Anvil V5 + moderator Start/Cancel", { timeout: 180_000 }, async (t) => {
  const preview = await startHighestBidPreviewServer({ port: 0, autoBuild: false });
  t.after(() => preview.stop());

  const init = (await reqJson<HighestBidPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body;
  assert.equal(init.paymentTokenDecimals, 6);
  assert.equal(init.minBidIncrement, "5000000");
  assert.equal(init.pendingRefund, "20000000", "Member starts with seeded failed-payout refund to collect");

  const cove = init.lots.find((l) => l.name === "cove.harbor")!;
  const tide = init.lots.find((l) => l.name === "tide.harbor")!;
  const star = init.lots.find((l) => l.name === "star.lights")!;
  const reef = init.lots.find((l) => l.name === "reef.harbor")!;
  const mist = init.lots.find((l) => l.name === "mist.lights")!;
  assert.ok(cove && cove.status === "active" && cove.bidCount === 0);
  assert.ok(tide && tide.status === "active" && tide.wasOutbidByUser === true);
  assert.ok(star && star.status === "active" && star.bidCount === 0);
  assert.ok(reef && reef.status === "ended_unsettled");
  assert.ok(mist && mist.status === "ended_unsettled");

  // Flow 1: Bidding (2-step approve + bid on cove.harbor).
  const m1BalBeforeBid = await preview.testHooks.readUsdmBalance("member");
  const bid1 = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/member/highest-bid-auctions/${cove.lotId}/bid`,
    { method: "POST", role: "member", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: cove.lotHash, amount: "20000000", maxRenewalPrice: cove.maxRenewalPrice, maxRoyaltyBps: cove.maxRoyaltyBps, deadline: init.chainNowSec + 600 }) },
  );
  await runSignAndResume(preview.url, "member", bid1.body);
  assert.equal(await preview.testHooks.readUsdmBalance("member"), m1BalBeforeBid - 20_000_000n);

  // Flow 2: Outbid by second member -> immediate refund to Member + wasOutbidByUser.
  const bid2 = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/member/highest-bid-auctions/${cove.lotId}/bid`,
    { method: "POST", role: "second-member", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: cove.lotHash, amount: "25000000", maxRenewalPrice: cove.maxRenewalPrice, maxRoyaltyBps: cove.maxRoyaltyBps, deadline: init.chainNowSec + 600 }) },
  );
  await runSignAndResume(preview.url, "second-member", bid2.body);
  assert.equal(await preview.testHooks.readUsdmBalance("member"), m1BalBeforeBid, "Member refunded immediately on outbid");
  const afterOutbid = (await reqJson<HighestBidPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body;
  const coveOutbid = afterOutbid.lots.find((l) => l.lotId === cove.lotId)!;
  assert.equal(coveOutbid.wasOutbidByUser, true);
  assert.equal(coveOutbid.minNextBid, "30000000");

  // Flow 3: Last-10-min anti-sniping extension extends endTime & settleDeadline.
  const prevEnd = coveOutbid.endTime, prevSettle = coveOutbid.settleDeadline;
  const nearRes = await reqJson<{ chainNowSec: number }>(`${preview.url}/api/preview/advance-time`, {
    method: "POST", role: "member", body: JSON.stringify({ mode: "near-end", lotId: cove.lotId }),
  });
  assert.equal(nearRes.status, 200);
  const bid3 = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/member/highest-bid-auctions/${cove.lotId}/bid`,
    { method: "POST", role: "member", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: cove.lotHash, amount: "30000000", maxRenewalPrice: cove.maxRenewalPrice, maxRoyaltyBps: cove.maxRoyaltyBps, deadline: nearRes.body.chainNowSec + 600 }) },
  );
  await runSignAndResume(preview.url, "member", bid3.body);
  const coveExt = (await reqJson<HighestBidPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body.lots.find((l) => l.lotId === cove.lotId)!;
  assert.ok(coveExt.endTime > prevEnd, "endTime extended in last 10 minutes");
  assert.ok(coveExt.settleDeadline > prevSettle, "settleDeadline updated with extended endTime");

  // Flow 4: Get name on reef.harbor -> verified in Handles with indexUpToDate === true.
  const settleInit = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/member/highest-bid-auctions/${reef.lotId}/settle`,
    { method: "POST", role: "member", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: reef.lotHash }) },
  );
  await runSignAndResume(preview.url, "member", settleInit.body);
  const holdings = (await reqJson<HoldingsResponseDto>(`${preview.url}/api/pirate-names/holdings`, { role: "member" })).body;
  assert.equal(classifySettleHoldings(holdings, "reef.harbor"), "settled");

  // Flow 6: Collect failed-payout refund ($20 pendingRefund from tide.harbor).
  const balBeforeCollect = await preview.testHooks.readUsdmBalance("member");
  const claimInit = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/member/highest-bid-auctions/claim-refund`,
    { method: "POST", role: "member", body: JSON.stringify({}) },
  );
  await runSignAndResume(preview.url, "member", claimInit.body);
  assert.equal(await preview.testHooks.readUsdmBalance("member"), balBeforeCollect + 20_000_000n);
  const afterCollect = (await reqJson<HighestBidPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body;
  assert.equal(afterCollect.pendingRefund, "0");

  // Moderator label checks + Cancel at 0 bids (star.lights) + Cancel rejected after bid (cove.harbor).
  assert.equal((await reqJson<CheckLabelResponse>(`${preview.url}/api/preview/check-label?tld=harbor&label=beacon`)).body.problem, "Taken");
  assert.equal((await reqJson<CheckLabelResponse>(`${preview.url}/api/preview/check-label?tld=harbor&label=admin`)).body.problem, "Reserved");
  assert.equal((await reqJson<CheckLabelResponse>(`${preview.url}/api/preview/check-label?tld=lights&label=star`)).body.problem, "In another auction");
  const cancelBidLot = await reqJson<{ error: string }>(`${preview.url}/api/pirate-names/operator/tlds/harbor/highest-bid-auctions/${cove.lotId}/cancel`, {
    method: "POST", role: "moderator", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: cove.lotHash }),
  });
  assert.equal(cancelBidLot.status, 409);
  assert.equal(cancelBidLot.body.error, "bids_already_placed");
  const cancelStar = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/operator/tlds/lights/highest-bid-auctions/${star.lotId}/cancel`,
    { method: "POST", role: "moderator", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: star.lotHash }) },
  );
  await runSignAndResume(preview.url, "moderator", cancelStar.body);
  const starAfter = (await reqJson<HighestBidPreviewState>(`${preview.url}/api/preview/state`, { role: "moderator" })).body.lots.find((l) => l.lotId === star.lotId)!;
  assert.equal(starAfter.status, "cancelled");

  // Flow 5: +7 days -> mist.lights becomes ended_refundable -> Get refund returns 100% $USDm.
  await reqJson<{ chainNowSec: number }>(`${preview.url}/api/preview/advance-time`, {
    method: "POST", role: "member", body: JSON.stringify({ seconds: 7 * 86_400 + 60 }),
  });
  const mistBefore = (await reqJson<HighestBidPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body.lots.find((l) => l.lotId === mist.lotId)!;
  assert.equal(mistBefore.status, "ended_refundable");
  const balBeforeRef = await preview.testHooks.readUsdmBalance("member");
  const refInit = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/member/highest-bid-auctions/${mist.lotId}/refund-expired`,
    { method: "POST", role: "member", body: JSON.stringify({ expectedLotHash: mist.lotHash }) },
  );
  await runSignAndResume(preview.url, "member", refInit.body);
  assert.equal(await preview.testHooks.readUsdmBalance("member"), balBeforeRef + 20_000_000n);
});

test("Highest-bid auction preview: 4 browser tests for LANE-I-CLOSE-t9f3 requirements", { timeout: 180_000 }, async (t) => {
  const chromium = loadPlaywrightChromium();
  if (!chromium) {
    t.skip("Playwright Chromium binary not installed in this environment");
    return;
  }
  const preview = await startHighestBidPreviewServer({ port: 0, autoBuild: true });
  t.after(() => preview.stop());
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  // Browser Test 1 (Req 1): Never-sent Start/Cancel clears on explicit refusal and recovers via chain check + "Try again" across reload on unknown result.
  await t.test("Req 1: Never-sent Start and Cancel retryable (explicit refusal clears; unknown keeps pending across reload and checks chain on Try again)", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      let signMode: "refuse" | "unknown" | "pass" = "refuse";
      let stateCallsAfterRetry = 0;
      let trackingRetry = false;
      await page.route("**/api/preview/sign", async (route: any) => {
        if (signMode === "refuse") return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "user_rejected", notSent: true }) });
        if (signMode === "unknown") return route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "gateway_lost" }) });
        return route.continue();
      });
      await page.route("**/api/preview/state", async (route: any) => {
        if (trackingRetry) stateCallsAfterRetry++;
        return route.continue();
      });

      // Start flow: explicit refusal clears immediately; unknown keeps pending across reload -> Try again checks chain first.
      await page.goto(`${preview.url}/?embed=1&tab=auctions&role=moderator`);
      await page.getByText("New auction").click();
      await page.getByPlaceholder("name").fill("drift");
      const startBtn = page.getByRole("button", { name: "Start", exact: true });
      await startBtn.waitFor({ state: "visible" });
      await page.waitForFunction(() => !(document.querySelector("button:has-text('Start')") as HTMLButtonElement | null)?.disabled).catch(() => {});
      await page.waitForTimeout(200);
      await startBtn.click();
      await page.getByText("Cancelled before sending. You can try again.").waitFor({ timeout: 10_000 });
      assert.equal(await page.evaluate(() => window.localStorage.getItem("pirate-hb-preview-pending:moderator")), null, "explicit refusal clears pending step");
      assert.equal(await startBtn.isDisabled(), false, "Start immediately retryable without reload");

      signMode = "unknown";
      await startBtn.click();
      await page.getByText("We could not confirm whether that was sent.").waitFor({ timeout: 10_000 });
      assert.ok(await page.evaluate(() => window.localStorage.getItem("pirate-hb-preview-pending:moderator")), "unknown result keeps pending step");
      await page.reload();
      await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 10_000 });
      signMode = "pass";
      trackingRetry = true;
      await page.getByRole("button", { name: "Try again" }).click();
      await page.getByText("Nothing was sent. You can try again.").waitFor({ timeout: 10_000 });
      assert.ok(stateCallsAfterRetry >= 1, "Try again queried chain/API state first");
      assert.equal(await page.evaluate(() => window.localStorage.getItem("pirate-hb-preview-pending:moderator")), null);

      // Cancel flow on star.lights: explicit refusal clears immediately; unknown keeps pending across reload -> Try again checks chain first.
      await page.goto(`${preview.url}/?embed=1&tab=auctions&role=moderator`);
      await page.getByText("star.lights").click();
      const cancelBtn = page.getByRole("button", { name: "Cancel auction" });
      await cancelBtn.waitFor({ state: "visible" });
      signMode = "refuse";
      await cancelBtn.click();
      await page.getByText("Cancelled before sending. You can try again.").waitFor({ timeout: 10_000 });
      assert.equal(await cancelBtn.isDisabled(), false);

      signMode = "unknown";
      await cancelBtn.click();
      await page.getByText("We could not confirm whether that was sent.").waitFor({ timeout: 10_000 });
      await page.reload();
      await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 10_000 });
      signMode = "pass";
      stateCallsAfterRetry = 0;
      await page.getByRole("button", { name: "Try again" }).click();
      await page.getByText("Nothing was sent. You can try again.").waitFor({ timeout: 10_000 });
      assert.ok(stateCallsAfterRetry >= 1);
    } finally { await context.close(); }
  });

  // Browser Test 2 (Req 2): Initial status "waiting" without intentId retries automatically and completes without dropping.
  await t.test("Req 2: Initial waiting without intentId retries automatically and completes Start", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      let createCalls = 0;
      await page.route("**/highest-bid-auctions/create", async (route: any) => {
        createCalls++;
        if (createCalls <= 2) {
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "waiting", reason: "heads_unsettled" }) });
        }
        return route.continue();
      });
      await page.goto(`${preview.url}/?embed=1&tab=auctions&role=moderator`);
      await page.getByText("New auction").click();
      await page.getByPlaceholder("name").fill("kelp");
      await page.waitForTimeout(200);
      await page.getByRole("button", { name: "Start", exact: true }).click();
      await page.getByText("kelp.harbor").waitFor({ timeout: 20_000 });
      assert.equal(createCalls, 3, "retried automatically after two waiting-without-intentId responses");
    } finally { await context.close(); }
  });

  // Browser Test 3 (Req 3): Action button disabled synchronously on first press before preparation begins.
  await t.test("Req 3: Start disables synchronously on first click before label preparation and sends at most 1 request", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      let prepareCalls = 0;
      await page.route("**/api/preview/prepare-auction-label", async (route: any) => {
        prepareCalls++;
        await new Promise((r) => setTimeout(r, 350));
        return route.continue();
      });
      await page.goto(`${preview.url}/?embed=1&tab=auctions&role=moderator`);
      await page.getByText("New auction").click();
      await page.getByPlaceholder("name").fill("coral");
      await page.waitForTimeout(200);
      const disabledImmediately = await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Start") as HTMLButtonElement | undefined;
        if (!btn) return false;
        btn.click();
        const afterFirst = btn.disabled;
        btn.click();
        return afterFirst;
      });
      assert.equal(disabledImmediately, true, "Start button disabled synchronously on press #1");
      await page.getByText("coral.harbor").waitFor({ timeout: 20_000 });
      assert.equal(prepareCalls, 1, "double-click launched at most 1 prepare-auction-label request");
    } finally { await context.close(); }
  });

  // Browser Test 4 (Req 4): "It's yours." shows ONLY when verified holdings (indexUpToDate: true) includes the name.
  await t.test("Req 4: Get name stays on waiting for failed/stale holdings and shows It's yours only after verified indexUpToDate: true", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      let settled = false, holdingsAfterSettle = 0;
      await page.route("**/highest-bid-auctions/resume", async (route: any) => {
        const res = await route.fetch();
        const text = await res.text();
        try { if ((JSON.parse(text) as { status?: string }).status === "settled") settled = true; } catch {}
        return route.fulfill({ response: res, body: text });
      });
      await page.route("**/api/pirate-names/holdings", async (route: any) => {
        if (!settled) return route.continue();
        holdingsAfterSettle++;
        if (holdingsAfterSettle === 1) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "index_down" }) });
        if (holdingsAfterSettle === 2) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ indexUpToDate: false, holdings: [] }) });
        return route.continue();
      });

      await page.goto(`${preview.url}/?embed=1&tab=sale&role=member`);
      await page.getByText("reef.harbor").click();
      await page.getByRole("button", { name: "Get name" }).click();
      await page.getByText("Buying…").waitFor({ timeout: 10_000 });
      await page.getByText("It’s yours.").waitFor({ timeout: 20_000 });
      assert.ok(holdingsAfterSettle >= 3, `expected >= 3 post-settle holdings checks (failed, stale, verified), got ${holdingsAfterSettle}`);
      assert.equal(await page.evaluate(() => document.body.innerText.includes("You paid nothing")), false);
      assert.equal(await page.evaluate(() => window.localStorage.getItem("pirate-hb-preview-pending:member")), null);
    } finally { await context.close(); }
  });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`Highest-bid auction preview CLI shuts down cleanly on ${signal} with Anvil PID dead and zero residual temp dirs`, { timeout: 90_000 }, async () => {
    const beforeMiniflare = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("miniflare-")));
    const child = spawn(process.execPath, [SERVER_SCRIPT, "--port=0", "--no-auto-build"], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const started = await new Promise<{ stateDir: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`startup_timeout: ${stdout}`)), 60_000);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as { event?: string; stateDir?: string };
            if (parsed.event === "highest_bid_preview_started" && parsed.stateDir) { clearTimeout(timer); resolve({ stateDir: parsed.stateDir }); }
          } catch {}
        }
      });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`exited_early_${String(code)}`)); });
    });

    const anvilPids = child.pid ? listChildAnvilPids(child.pid) : [];
    assert.ok(anvilPids.length >= 1, "expected child Anvil process running before shutdown");

    child.kill(signal);
    const exitCode = await new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    assert.equal(exitCode, 0);
    for (const pid of anvilPids) assert.equal(isPidAlive(pid), false, `Anvil PID ${pid} must be dead after ${signal}`);
    assert.equal(existsSync(started.stateDir), false, "preview stateDir removed on exit");
    assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith("miniflare-") && !beforeMiniflare.has(n)), []);
  });
}
