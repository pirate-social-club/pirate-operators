// Real-chain local integration tests for the falling-price $USDm auction preview (port 4182).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { startAuctionPreviewServer } from "../harness/hns-falling-auction-preview-server.ts";
import {
  ceilCentsAtomic, classifyAuctionBuySettlement, formatAuctionTimeLeft, formatCents, persistPendingOp,
  type AuctionPreviewState, type CheckLabelResponse, type HoldingsResponseDto, type PreviewRoleId,
} from "../packages/community-names/auction-preview-adapter.ts";

const SERVER_SCRIPT = fileURLToPath(new URL("../harness/hns-falling-auction-preview-server.ts", import.meta.url));

async function reqJson<T>(url: string, init?: RequestInit & { role?: PreviewRoleId }): Promise<{ status: number; body: T }> {
  const headers = new Headers(init?.headers);
  if (init?.role) headers.set("x-preview-role", init.role);
  if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await fetch(url, { ...init, headers });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

async function createAuction(baseUrl: string, tld: string, label: string, startUsd: bigint, floorUsd: bigint, durationSec: number) {
  const prep = await reqJson<{ ok: boolean; tld: string; label: string; annualRenewalPrice: string; royaltyBps: number; enrollmentEpoch: number }>(
    `${baseUrl}/api/preview/prepare-auction-label`,
    { method: "POST", role: "moderator", body: JSON.stringify({ tld, label }) },
  );
  assert.equal(prep.status, 200);
  const st = (await reqJson<AuctionPreviewState>(`${baseUrl}/api/preview/state`, { role: "moderator" })).body;
  const create = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(
    `${baseUrl}/api/pirate-names/operator/tlds/${tld}/auctions/create`,
    {
      method: "POST", role: "moderator",
      body: JSON.stringify({
        enrollmentEpoch: prep.body.enrollmentEpoch, label: prep.body.label, years: 1,
        startPrice: startUsd.toString(), floorPrice: floorUsd.toString(),
        startTime: st.chainNowSec, endTime: st.chainNowSec + durationSec,
        maxRenewalPrice: prep.body.annualRenewalPrice, maxRoyaltyBps: prep.body.royaltyBps,
      }),
    },
  );
  assert.equal(create.status, 200);
  assert.equal(create.body.status, "ready");
  const signed = await reqJson<{ transactionHash: string }>(`${baseUrl}/api/preview/sign`, { method: "POST", role: "moderator", body: JSON.stringify({ ...create.body.call, intentId: create.body.intentId }) });
  assert.equal(signed.status, 200);
  const resumed = await reqJson<{ status: string }>(`${baseUrl}/api/pirate-names/auctions/resume`, {
    method: "POST", role: "moderator", body: JSON.stringify({ intentId: create.body.intentId, transactionHash: signed.body.transactionHash }),
  });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.status, "settled");
  const after = (await reqJson<AuctionPreviewState>(`${baseUrl}/api/preview/state`, { role: "moderator" })).body;
  const lot = after.lots.find((l) => l.tld === tld && l.label === label && l.lotState === "active");
  assert.ok(lot, `expected active lot for ${label}.${tld}`);
  return lot;
}

function listChildAnvilPids(parentPid: number): number[] {
  try {
    const out = execFileSync("pgrep", ["-P", String(parentPid), "anvil"], { encoding: "utf8" });
    return out.split("\n").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  } catch { return []; }
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test("Falling auction preview: rejects reserved ports 4177-4181 before startup", async () => {
  for (const port of [4177, 4178, 4179, 4180, 4181]) {
    await assert.rejects(() => startAuctionPreviewServer({ port, autoBuild: false }), /reserved/);
  }
});

test("Falling auction preview: adapter helpers (time rounding, cents, QuotaExceededError guard)", () => {
  assert.equal(formatAuctionTimeLeft(48 * 3600, 0), "Auction, 2 days left");
  assert.equal(formatAuctionTimeLeft(47 * 3600 + 1800, 0), "Auction, 2 days left");
  assert.equal(formatAuctionTimeLeft(35 * 3600, 0), "Auction, 35 hours left");
  assert.equal(formatAuctionTimeLeft(8 * 3600, 0), "Auction, 8 hours left");
  assert.equal(formatCents(24_501_234n), "$24.51");
  assert.equal(formatCents(30_000_000n), "$30");
  assert.ok(ceilCentsAtomic(24_501_234n) >= 24_501_234n);

  const throwingStorage = {
    setItem() { throw new DOMException("Quota exceeded", "QuotaExceededError"); },
    removeItem() {},
  };
  const saved = persistPendingOp(throwingStorage, "k", { instanceId: "i", kind: "buy", intentId: "0x1", txHash: null, name: "cove.harbor" });
  assert.equal(saved, false, "QuotaExceededError returns false so signing is aborted");
});

test("Falling auction preview: seeded state, paid price/day, late buyer, cancel race, lost sign recovery, 12h expiry, label checks", { timeout: 180_000 }, async (t) => {
  const preview = await startAuctionPreviewServer({ port: 0, autoBuild: false });
  t.after(() => preview.stop());

  // 1. Seeded state check.
  const initState = (await reqJson<AuctionPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body;
  assert.ok(Math.abs(initState.chainNowSec - Math.floor(Date.now() / 1000)) < 3600, "chain clock starts near today");
  assert.equal(initState.balanceAtomic, "60000000");
  const openLots = initState.lots.filter((l) => l.lotState === "active");
  const endedLots = initState.lots.filter((l) => l.lotState === "not_sold");
  assert.equal(openLots.length, 3);
  assert.equal(endedLots.length, 1);

  const cove = openLots.find((l) => l.name === "cove.harbor");
  const star = openLots.find((l) => l.name === "star.lights");
  const tide = openLots.find((l) => l.name === "tide.harbor");
  const dawn = endedLots.find((l) => l.name === "dawn.lights");
  assert.ok(cove && cove.currentPrice && BigInt(cove.currentPrice) <= 60_000_000n);
  assert.ok(star && star.currentPrice && BigInt(star.currentPrice) > 60_000_000n);
  assert.ok(tide && tide.endTime - initState.chainNowSec <= 12 * 3600);
  assert.ok(dawn && dawn.actualBuyer === null && dawn.displayPrice === dawn.floorPrice && dawn.endedAt === dawn.endTime);

  // 2. Real falling-price buy on cove.harbor (starts $30, floor $10, 2 days): early sale records actual paid price (~$30, NOT $10) and actual sale day (NOT endTime).
  const balBeforeBuy = await preview.testHooks.readUsdmBalance("member");
  const maxPrice = ceilCentsAtomic(cove.currentPrice!);
  const buyInit = await reqJson<{ status: string; intentId: string; step: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/member/auctions/${cove.lotId}/buy`,
    {
      method: "POST", role: "member",
      body: JSON.stringify({
        enrollmentEpoch: cove.enrollmentEpoch, expectedLotHash: cove.lotHash, maxPrice: maxPrice.toString(),
        maxRenewalPrice: cove.maxRenewalPrice, maxRoyaltyBps: cove.maxRoyaltyBps, deadline: initState.chainNowSec + 600,
      }),
    },
  );
  assert.equal(buyInit.status, 200);
  assert.equal(buyInit.body.step, "approveAllowance");
  const approveTx = await reqJson<{ transactionHash: string }>(`${preview.url}/api/preview/sign`, { method: "POST", role: "member", body: JSON.stringify({ ...buyInit.body.call, intentId: buyInit.body.intentId }) });
  const afterApprove = await reqJson<{ status: string; step: string; call: { to: string; data: string } }>(
    `${preview.url}/api/pirate-names/auctions/resume`,
    { method: "POST", role: "member", body: JSON.stringify({ intentId: buyInit.body.intentId, transactionHash: approveTx.body.transactionHash }) },
  );
  assert.equal(afterApprove.body.step, "buy");
  const buyTx = await reqJson<{ transactionHash: string }>(`${preview.url}/api/preview/sign`, { method: "POST", role: "member", body: JSON.stringify({ ...afterApprove.body.call, intentId: buyInit.body.intentId }) });
  const settled = await reqJson<{ status: string; outcome: string }>(`${preview.url}/api/pirate-names/auctions/resume`, {
    method: "POST", role: "member", body: JSON.stringify({ intentId: buyInit.body.intentId, transactionHash: buyTx.body.transactionHash }),
  });
  assert.equal(settled.body.status, "settled");
  const spent = balBeforeBuy - (await preview.testHooks.readUsdmBalance("member"));
  assert.ok(spent > 20_000_000n && spent <= maxPrice, `expected paid price near $30, got ${spent}`);
  const afterCove = (await reqJson<AuctionPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body;
  const coveAfter = afterCove.lots.find((l) => l.lotId === cove.lotId)!;
  assert.equal(coveAfter.lotState, "sold");
  assert.equal(coveAfter.displayPrice, spent.toString(), "sold displayPrice equals actual paid price, not floorPrice");
  assert.ok(coveAfter.endedAt < coveAfter.endTime - 86_400, "sold endedAt is actual sale block timestamp, not future endTime");

  // Second buyer pressing Buy AFTER cove.harbor already sold gets 409 lot_not_active -> late without signing!
  const m2LatePost = await reqJson<{ error: string }>(`${preview.url}/api/pirate-names/member/auctions/${cove.lotId}/buy`, {
    method: "POST", role: "second-member",
    body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: cove.lotHash, maxPrice: maxPrice.toString(), maxRenewalPrice: cove.maxRenewalPrice, maxRoyaltyBps: cove.maxRoyaltyBps, deadline: afterCove.chainNowSec + 600 }),
  });
  assert.equal(m2LatePost.status, 409);
  assert.equal(m2LatePost.body.error, "lot_not_active");

  // 3. New auction label checks: taken / reserved / active / invalid rejected before signing.
  assert.equal((await reqJson<CheckLabelResponse>(`${preview.url}/api/preview/check-label?tld=harbor&label=beacon`)).body.problem, "Taken");
  assert.equal((await reqJson<CheckLabelResponse>(`${preview.url}/api/preview/check-label?tld=harbor&label=admin`)).body.problem, "Reserved");
  assert.equal((await reqJson<CheckLabelResponse>(`${preview.url}/api/preview/check-label?tld=lights&label=star`)).body.problem, "In another auction");
  assert.equal((await reqJson<CheckLabelResponse>(`${preview.url}/api/preview/check-label?tld=harbor&label=bad!name`)).body.problem, "Use letters, numbers, hyphens and emoji.");
  assert.equal((await reqJson<{ error: string }>(`${preview.url}/api/preview/prepare-auction-label`, { method: "POST", role: "moderator", body: JSON.stringify({ tld: "harbor", label: "beacon" }) })).status, 409);

  // 4. Two buyers at once on wave.harbor.
  const wave = await createAuction(preview.url, "harbor", "wave", 10_000_000n, 5_000_000n, 86_400);
  const stWave = (await reqJson<AuctionPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body;
  const m2BalBefore = await preview.testHooks.readUsdmBalance("second-member");
  const waveMax = ceilCentsAtomic(wave.currentPrice!);
  const m1Buy = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(`${preview.url}/api/pirate-names/member/auctions/${wave.lotId}/buy`, { method: "POST", role: "member", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: wave.lotHash, maxPrice: waveMax.toString(), maxRenewalPrice: wave.maxRenewalPrice, maxRoyaltyBps: wave.maxRoyaltyBps, deadline: stWave.chainNowSec + 600 }) });
  const m2Buy = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(`${preview.url}/api/pirate-names/member/auctions/${wave.lotId}/buy`, { method: "POST", role: "second-member", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: wave.lotHash, maxPrice: waveMax.toString(), maxRenewalPrice: wave.maxRenewalPrice, maxRoyaltyBps: wave.maxRoyaltyBps, deadline: stWave.chainNowSec + 600 }) });
  let m1Cur = m1Buy.body;
  while (m1Cur.status === "ready" && m1Cur.call) {
    const s = await reqJson<{ transactionHash: string }>(`${preview.url}/api/preview/sign`, { method: "POST", role: "member", body: JSON.stringify({ ...m1Cur.call, intentId: m1Buy.body.intentId }) });
    m1Cur = (await reqJson<typeof m1Cur>(`${preview.url}/api/pirate-names/auctions/resume`, { method: "POST", role: "member", body: JSON.stringify({ intentId: m1Buy.body.intentId, transactionHash: s.body.transactionHash }) })).body;
  }
  assert.equal(m1Cur.status, "settled");
  const m2Res = await reqJson<{ status: string; paidNothing?: boolean }>(`${preview.url}/api/pirate-names/auctions/resume`, { method: "POST", role: "second-member", body: JSON.stringify({ intentId: m2Buy.body.intentId }) });
  assert.equal(m2Res.body.status, "late");
  assert.equal(m2Res.body.paidNothing, true);
  assert.equal(await preview.testHooks.readUsdmBalance("second-member"), m2BalBefore);

  // 5. Unsettled Cancel + cancel while somebody buys on reef.harbor, plus actual cancel price & day.
  const reef = await createAuction(preview.url, "harbor", "reef", 12_000_000n, 6_000_000n, 2 * 86_400);
  const stReef = (await reqJson<AuctionPreviewState>(`${preview.url}/api/preview/state`, { role: "second-member" })).body;
  const m2BalPreCancel = await preview.testHooks.readUsdmBalance("second-member");
  const reefBuy = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(`${preview.url}/api/pirate-names/member/auctions/${reef.lotId}/buy`, { method: "POST", role: "second-member", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: reef.lotHash, maxPrice: ceilCentsAtomic(reef.currentPrice!).toString(), maxRenewalPrice: reef.maxRenewalPrice, maxRoyaltyBps: reef.maxRoyaltyBps, deadline: stReef.chainNowSec + 600 }) });
  const cancelInit = await reqJson<{ status: string; intentId: string; call: { to: string; data: string } }>(`${preview.url}/api/pirate-names/operator/tlds/harbor/auctions/${reef.lotId}/cancel`, { method: "POST", role: "moderator", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: reef.lotHash }) });
  const cancelTx = await reqJson<{ transactionHash: string }>(`${preview.url}/api/preview/sign`, { method: "POST", role: "moderator", body: JSON.stringify({ ...cancelInit.body.call, intentId: cancelInit.body.intentId, settle: false }) });
  const cancelWait = await reqJson<{ status: string }>(`${preview.url}/api/pirate-names/auctions/resume`, { method: "POST", role: "moderator", body: JSON.stringify({ intentId: cancelInit.body.intentId, transactionHash: cancelTx.body.transactionHash }) });
  assert.equal(cancelWait.body.status, "waiting");
  await preview.testHooks.settle();
  const cancelDone = await reqJson<{ status: string }>(`${preview.url}/api/pirate-names/auctions/resume`, { method: "POST", role: "moderator", body: JSON.stringify({ intentId: cancelInit.body.intentId }) });
  assert.equal(cancelDone.body.status, "settled");
  const buyerAfterCancel = await reqJson<{ status: string; paidNothing?: boolean }>(`${preview.url}/api/pirate-names/auctions/resume`, { method: "POST", role: "second-member", body: JSON.stringify({ intentId: reefBuy.body.intentId }) });
  assert.equal(buyerAfterCancel.body.status, "failed");
  assert.equal(buyerAfterCancel.body.paidNothing, true);
  assert.equal(await preview.testHooks.readUsdmBalance("second-member"), m2BalPreCancel);
  const reefAfter = (await reqJson<AuctionPreviewState>(`${preview.url}/api/preview/state`, { role: "moderator" })).body.lots.find((l) => l.lotId === reef.lotId)!;
  assert.equal(reefAfter.lotState, "cancelled");
  assert.ok(BigInt(reefAfter.displayPrice) > 10_000_000n, "cancelled displayPrice is schedule price at cancel time, not floorPrice");
  assert.ok(reefAfter.endedAt < reefAfter.endTime - 86_400, "cancelled endedAt is cancel block timestamp, not future endTime");

  // 6. Lost final /api/preview/sign response recovers cleanly via hashless /resume (not stuck on transaction_hash_required) + indexUpToDate=false check.
  const kelp = await createAuction(preview.url, "harbor", "kelp", 8_000_000n, 4_000_000n, 86_400);
  const stKelp = (await reqJson<AuctionPreviewState>(`${preview.url}/api/preview/state`, { role: "second-member" })).body;
  const kelpBuy = await reqJson<{ status: string; intentId: string; step: string; call: { to: string; data: string } }>(`${preview.url}/api/pirate-names/member/auctions/${kelp.lotId}/buy`, { method: "POST", role: "second-member", body: JSON.stringify({ enrollmentEpoch: 1, expectedLotHash: kelp.lotHash, maxPrice: ceilCentsAtomic(kelp.currentPrice!).toString(), maxRenewalPrice: kelp.maxRenewalPrice, maxRoyaltyBps: kelp.maxRoyaltyBps, deadline: stKelp.chainNowSec + 600 }) });
  let kelpCur = kelpBuy.body;
  while (kelpCur.status === "ready" && kelpCur.step !== "buy") {
    const s = await reqJson<{ transactionHash: string }>(`${preview.url}/api/preview/sign`, { method: "POST", role: "second-member", body: JSON.stringify({ ...kelpCur.call, intentId: kelpBuy.body.intentId }) });
    kelpCur = (await reqJson<typeof kelpCur>(`${preview.url}/api/pirate-names/auctions/resume`, { method: "POST", role: "second-member", body: JSON.stringify({ intentId: kelpBuy.body.intentId, transactionHash: s.body.transactionHash }) })).body;
  }
  assert.equal(kelpCur.step, "buy");
  // Sign with settle:false and drop the returned transactionHash on the client (simulating reload/lost response).
  await reqJson<{ transactionHash: string }>(`${preview.url}/api/preview/sign`, { method: "POST", role: "second-member", body: JSON.stringify({ ...kelpCur.call, intentId: kelpBuy.body.intentId, settle: false }) });
  const waitingHashless = await reqJson<{ status: string }>(`${preview.url}/api/pirate-names/auctions/resume`, { method: "POST", role: "second-member", body: JSON.stringify({ intentId: kelpBuy.body.intentId }) });
  assert.equal(waitingHashless.body.status, "waiting");
  await preview.testHooks.settle();
  const recoveredHashless = await reqJson<{ status: string }>(`${preview.url}/api/pirate-names/auctions/resume`, { method: "POST", role: "second-member", body: JSON.stringify({ intentId: kelpBuy.body.intentId }) });
  assert.equal(recoveredHashless.body.status, "settled", "lost final sign response recovers cleanly to settled");

  assert.equal(classifyAuctionBuySettlement({ indexUpToDate: false, holdings: [] }, "kelp.harbor"), "unknown");
  const m2Holdings = (await reqJson<HoldingsResponseDto>(`${preview.url}/api/pirate-names/holdings`, { role: "second-member" })).body;
  assert.equal(classifyAuctionBuySettlement(m2Holdings, "kelp.harbor"), "settled");

  // 7. Ending without a buyer: advance 12h -> tide.harbor becomes not_sold.
  await reqJson<{ chainNowSec: number }>(`${preview.url}/api/preview/advance-time`, { method: "POST", role: "member", body: JSON.stringify({ seconds: 12 * 3600 }) });
  const tideAfter = (await reqJson<AuctionPreviewState>(`${preview.url}/api/preview/state`, { role: "member" })).body.lots.find((l) => l.name === "tide.harbor");
  assert.equal(tideAfter?.lotState, "not_sold");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`Falling auction preview CLI shuts down cleanly on ${signal} with Anvil PID dead and zero residual temp dirs`, { timeout: 90_000 }, async () => {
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
            if (parsed.event === "auction_preview_started" && parsed.stateDir) { clearTimeout(timer); resolve({ stateDir: parsed.stateDir }); }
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
