import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildClaimRequestBody,
  buildRenewChoices,
  classifyHoldingsSettlement,
  completeSettledPayment,
  type ClaimResponseDto,
  type HoldingItemDto,
  type HoldingsResponseDto,
  type PreviewQuoteResponse,
  type PreviewSessionResponse,
  type PreviewWalletResponse,
  type PrimaryHandleResponseDto,
  type ReceivedResponseDto,
} from "../packages/community-names/member-preview-adapter.ts";
import {
  DEFAULT_MEMBER_PREVIEW_PORT,
  startMemberPreviewServer,
} from "../harness/hns-member-names-member-preview-server.ts";

async function fetchJson<T>(
  baseUrl: string,
  path: string,
  options?: { method?: string; member?: string; body?: unknown },
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (options?.member) headers["x-preview-member"] = options.member;
  if (options?.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method: options?.method ?? "GET",
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function listChildPids(ppid: number): Array<{ pid: number; comm: string }> {
  try {
    const out = execFileSync("ps", ["--ppid", String(ppid), "-o", "pid=,comm="], {
      encoding: "utf8",
    }).trim();
    if (!out) return [];
    return out
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 2 && /^\d+$/.test(parts[0]!))
      .map((parts) => ({ pid: Number(parts[0]), comm: parts[1]! }));
  } catch {
    return [];
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("member preview defaults to port 4181 and rejects reserved ports 4177, 4178, 4179, and 4180", async () => {
  assert.equal(DEFAULT_MEMBER_PREVIEW_PORT, 4181);
  for (const reserved of [4177, 4178, 4179, 4180]) {
    await assert.rejects(
      () => startMemberPreviewServer({ port: reserved, autoBuild: false }),
      /reserved/,
    );
  }
});

test("member preview wires multi-TLD quotes, real free claims, received names, and primary switching/clearing", async () => {
  const preview = await startMemberPreviewServer({ port: 0, autoBuild: false });
  try {
    assert.deepEqual(preview.tlds, ["harbor", "lights"]);

    const htmlRes = await fetch(`${preview.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /^text\/html/);
    const html = await htmlRes.text();
    const assetPaths = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), (m) => m[1]!);
    for (const assetPath of assetPaths) {
      const assetRes = await fetch(`${preview.url}${assetPath}`);
      assert.equal(assetRes.status, 200, `expected 200 for ${assetPath}`);
      assert.ok((await assetRes.arrayBuffer()).byteLength > 0);
    }

    const sessionRes = await fetchJson<PreviewSessionResponse>(preview.url, "/api/preview/session");
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.data.activeMemberId, "new-member");
    assert.equal(sessionRes.data.members.length, 2);

    // 1. Multi-TLD quote answers for New member
    const emptyQuote = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=",
      { member: "new-member" },
    );
    assert.equal(emptyQuote.data.answers.harbor?.kind, "empty");
    assert.equal(emptyQuote.data.answers.harbor?.renewal, "0");
    assert.equal(emptyQuote.data.answers.lights?.kind, "empty");
    assert.equal(emptyQuote.data.answers.lights?.renewal, "1");

    const freeQuote = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=stargazer",
      { member: "new-member" },
    );
    assert.equal(freeQuote.data.answers.harbor?.kind, "available");
    assert.equal(freeQuote.data.answers.harbor?.renewal, "0");
    assert.equal(freeQuote.data.answers.lights?.kind, "available");
    assert.equal(freeQuote.data.answers.lights?.renewal, "1");

    const shortDj = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=dj",
      { member: "new-member" },
    );
    assert.equal(shortDj.data.answers.harbor?.kind, "priced");
    assert.equal(shortDj.data.answers.harbor?.price, "100");
    assert.equal(shortDj.data.answers.harbor?.renewal, "200");
    assert.equal(shortDj.data.answers.lights?.kind, "priced");
    assert.equal(shortDj.data.answers.lights?.price, "100");

    const shortWave = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=wave",
      { member: "new-member" },
    );
    assert.equal(shortWave.data.answers.harbor?.kind, "priced");
    assert.equal(shortWave.data.answers.harbor?.price, "25");

    const reservedClub = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=club",
      { member: "new-member" },
    );
    assert.equal(reservedClub.data.answers.harbor?.kind, "reserved");
    assert.equal(reservedClub.data.answers.lights?.kind, "reserved");

    const takenNightowl = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=nightowl",
      { member: "new-member" },
    );
    assert.equal(takenNightowl.data.answers.harbor?.kind, "taken");
    assert.equal(takenNightowl.data.answers.lights?.kind, "available");

    const badEmoji = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      `/api/preview/quote?label=${encodeURIComponent("👨‍👩‍👧")}`,
      { member: "new-member" },
    );
    assert.equal(badEmoji.data.answers.harbor?.kind, "emoji");
    assert.equal(badEmoji.data.answers.lights?.kind, "emoji");

    const invalidNonEmoji = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      `/api/preview/quote?label=${encodeURIComponent("ab!")}`,
      { member: "new-member" },
    );
    assert.equal(invalidNonEmoji.data.answers.harbor?.kind, "invalid");
    assert.equal(invalidNonEmoji.data.answers.lights?.kind, "invalid");

    // 2. New member starts with no primary handle (NameSiteEmpty)
    const initialNewPrimary = await fetchJson<PrimaryHandleResponseDto>(
      preview.url,
      "/api/pirate-names/primary",
      { member: "new-member" },
    );
    assert.equal(initialNewPrimary.data.primary, null);

    // 3. New member executes a real free claim on .harbor
    const claimBody = buildClaimRequestBody({
      tld: "harbor",
      label: "stargazer",
      quote: freeQuote.data.answers.harbor!,
      idempotencyKey: "test-new-member-stargazer-harbor",
      selectAsPrimary: true,
    });
    const claimed = await fetchJson<ClaimResponseDto>(preview.url, "/api/pirate-names/claims", {
      method: "POST",
      member: "new-member",
      body: claimBody,
    });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.state, "consumed");
    assert.equal(claimed.data.shownName, "stargazer.harbor");

    const newHoldings = await fetchJson<HoldingsResponseDto>(
      preview.url,
      "/api/pirate-names/holdings",
      { member: "new-member" },
    );
    assert.equal(newHoldings.status, 200);
    assert.equal(newHoldings.data.indexUpToDate, true);
    assert.equal(newHoldings.data.holdings.length, 1);
    assert.equal(newHoldings.data.holdings[0]?.shownName, "stargazer.harbor");
    assert.equal(newHoldings.data.primary?.shownName, "stargazer.harbor");

    // 4. Existing member sees `used` on .harbor and `available` on .lights, plus received gift
    const existingQuote = await fetchJson<PreviewQuoteResponse>(
      preview.url,
      "/api/preview/quote?label=wavecaster",
      { member: "existing-member" },
    );
    assert.equal(existingQuote.data.answers.harbor?.kind, "used");
    assert.equal(existingQuote.data.answers.lights?.kind, "available");

    const existingReceived = await fetchJson<ReceivedResponseDto>(
      preview.url,
      "/api/pirate-names/received",
      { member: "existing-member" },
    );
    assert.equal(existingReceived.status, 200);
    const harborbellGift = existingReceived.data.items.find((i) => i.shownName === "harborbell.harbor");
    assert.ok(harborbellGift, "expected gifted harborbell.harbor in received items");
    assert.equal(harborbellGift.message, "You received a name");
    assert.equal(harborbellGift.receivedKind, "gift");

    // 5. Existing member claims a second handle on .lights
    const secondClaimBody = buildClaimRequestBody({
      tld: "lights",
      label: "wavecaster",
      quote: existingQuote.data.answers.lights!,
      idempotencyKey: "test-existing-member-wavecaster-lights",
      selectAsPrimary: true,
    });
    const secondClaim = await fetchJson<ClaimResponseDto>(preview.url, "/api/pirate-names/claims", {
      method: "POST",
      member: "existing-member",
      body: secondClaimBody,
    });
    assert.equal(secondClaim.status, 200);
    assert.equal(secondClaim.data.state, "consumed");
    assert.equal(secondClaim.data.shownName, "wavecaster.lights");

    const existingHoldings = await fetchJson<HoldingsResponseDto>(
      preview.url,
      "/api/pirate-names/holdings",
      { member: "existing-member" },
    );
    const heldNames = existingHoldings.data.holdings.map((h) => h.shownName).sort();
    assert.deepEqual(heldNames, [
      "beacon.lights",
      "harborbell.harbor",
      "hi.harbor",
      "nightowl.harbor",
      "tide.harbor",
      "wavecaster.lights",
    ]);
    // Existing primary (`nightowl.harbor`) is preserved when claiming a second handle.
    assert.equal(existingHoldings.data.primary?.shownName, "nightowl.harbor");

    // 6. Switch primary handle from nightowl.harbor to wavecaster.lights via PUT /api/pirate-names/primary
    const switched = await fetchJson<PrimaryHandleResponseDto>(
      preview.url,
      "/api/pirate-names/primary",
      {
        method: "PUT",
        member: "existing-member",
        body: {
          tld: "lights",
          label: "wavecaster",
          expectedSelectionRevision: existingHoldings.data.selectionRevision,
        },
      },
    );
    assert.equal(switched.status, 200, JSON.stringify(switched.data));
    assert.equal(switched.data.primary?.shownName, "wavecaster.lights");

    // 7. Clear primary via DELETE /api/pirate-names/primary (drives NameSiteEmpty)
    const cleared = await fetchJson<PrimaryHandleResponseDto>(
      preview.url,
      `/api/pirate-names/primary?expectedSelectionRevision=${switched.data.selectionRevision}`,
      {
        method: "DELETE",
        member: "existing-member",
      },
    );
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.primary, null);

    const afterClear = await fetchJson<PrimaryHandleResponseDto>(
      preview.url,
      "/api/pirate-names/primary",
      { member: "existing-member" },
    );
    assert.equal(afterClear.data.primary, null);
  } finally {
    await preview.stop();
  }
  assert.equal(existsSync(preview.stateDir), false);
});

type PaymentStepResp = {
  status?: string;
  error?: string;
  reason?: string;
  quoteId?: string;
  totalCost?: string;
  annualRenewalPrice?: string;
  expectedExpiry?: string;
  executedExpiry?: string;
  call?: { kind: string; to: string; data: string; value?: string };
};

async function runCompletePayment(
  baseUrl: string,
  member: string,
  quoteBody: Record<string, unknown>,
): Promise<{ status: number; data: PaymentStepResp }> {
  const quoted = await fetchJson<PaymentStepResp>(baseUrl, "/api/pirate-names/member/payments/quote", {
    method: "POST",
    member,
    body: quoteBody,
  });
  if (quoted.status !== 200 || !quoted.data.quoteId || !quoted.data.call) return quoted;
  let current = quoted.data;
  const quoteId = quoted.data.quoteId;
  for (let i = 0; i < 4; i++) {
    const signed = await fetchJson<{ transactionHash: string }>(baseUrl, "/api/preview/sign", {
      method: "POST",
      member,
      body: current.call,
    });
    assert.equal(signed.status, 200);
    const resumed = await fetchJson<PaymentStepResp>(baseUrl, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member,
      body: { quoteId, transactionHash: signed.data.transactionHash },
    });
    if (resumed.status !== 200 || resumed.data.status === "settled") return resumed;
    assert.equal(resumed.data.status, "ready");
    assert.ok(resumed.data.call);
    current = resumed.data;
  }
  throw new Error("payment_did_not_settle");
}

test("member preview real Anvil V5 journeys: buy, renew (30d/free/grace), double renew, too late, not enough, reload while waiting, and terms changed", { timeout: 120_000 }, async () => {
  const preview = await startMemberPreviewServer({ port: 0, autoBuild: false });
  try {
    const newWallet = (await fetchJson<PreviewWalletResponse>(preview.url, "/api/preview/wallet", { member: "new-member" })).data;
    const existingWallet = (await fetchJson<PreviewWalletResponse>(preview.url, "/api/preview/wallet", { member: "existing-member" })).data;
    assert.equal(newWallet.balanceAtomic, "40000000");
    assert.equal(existingWallet.balanceAtomic, "40000000");

    // 1. Not enough (Buy & Renew): New member cannot buy $100 dj.harbor; Existing member cannot renew $200/yr hi.harbor.
    const buyTooExpensive = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST",
      member: "new-member",
      body: { action: "buy", tld: "harbor", label: "dj", years: 1, signerWallet: newWallet.wallet },
    });
    assert.equal(buyTooExpensive.status, 409);
    assert.equal(buyTooExpensive.data.error, "insufficient_funds");
    assert.equal(await preview.testHooks.readUsdmBalance("new-member"), 40_000_000n);

    const hiChoices = buildRenewChoices({
      currentExpirySec: existingWallet.chainNowSec + existingWallet.yearSeconds,
      yearSeconds: existingWallet.yearSeconds,
      annualRenewalPriceAtomic: existingWallet.renewalPrices["hi.harbor"]!,
      balanceAtomic: existingWallet.balanceAtomic,
    });
    assert.deepEqual(hiChoices.map((c) => c.enough), [false, false, false]);
    const renewTooExpensive = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST",
      member: "existing-member",
      body: { action: "renew", tld: "harbor", label: "hi", years: 1, signerWallet: existingWallet.wallet },
    });
    assert.equal(renewTooExpensive.status, 409);
    assert.equal(renewTooExpensive.data.error, "insufficient_funds");
    assert.equal(await preview.testHooks.readUsdmBalance("existing-member"), 40_000_000n);

    // 2. Too late: another buyer registers surf.harbor before New member finishes -> 409 name_unavailable & $0 debit.
    const surfQuote = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST",
      member: "new-member",
      body: { action: "buy", tld: "harbor", label: "surf", years: 1, signerWallet: newWallet.wallet },
    });
    assert.equal(surfQuote.status, 200);
    await preview.testHooks.registerAsOther("harbor", "surf");
    const surfResume = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: surfQuote.data.quoteId },
    });
    assert.equal(surfResume.status, 409);
    assert.equal(surfResume.data.error, "name_unavailable");
    assert.equal(await preview.testHooks.readUsdmBalance("new-member"), 40_000_000n);

    // 3. Price/term changed (Rule 4): operator changes 4-char price after quote -> 409 terms_changed & $0 debit.
    const duneQuote = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST",
      member: "new-member",
      body: { action: "buy", tld: "harbor", label: "dune", years: 1, signerWallet: newWallet.wallet },
    });
    assert.equal(duneQuote.status, 200);
    await preview.testHooks.setHarborLengthPrices(30_000_000n);
    const duneResume = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: duneQuote.data.quoteId },
    });
    assert.equal(duneResume.status, 409);
    assert.equal(duneResume.data.error, "terms_changed");
    assert.equal(await preview.testHooks.readUsdmBalance("new-member"), 40_000_000n);
    await preview.testHooks.setHarborLengthPrices(25_000_000n);

    // 4. Buy + Closing the page while waiting (Rule 1):
    // Approve settles, register is sent WITHOUT mining safe blocks -> /resume stays "waiting" across reloads,
    // then after safe advances, resuming the stored quoteId+hash settles with strictly 1 $25 debit and primary selection.
    const buyStart = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST",
      member: "new-member",
      body: {
        action: "buy",
        tld: "harbor",
        label: "wave",
        years: 1,
        signerWallet: newWallet.wallet,
        choice: { mode: "select_after_confirm", selectionRevision: 0 },
      },
    });
    assert.equal(buyStart.status, 200);
    assert.equal(buyStart.data.call?.kind, "approve");
    const approveSigned = await fetchJson<{ transactionHash: string }>(preview.url, "/api/preview/sign", {
      method: "POST",
      member: "new-member",
      body: buyStart.data.call,
    });
    const afterApprove = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: buyStart.data.quoteId, transactionHash: approveSigned.data.transactionHash },
    });
    assert.equal(afterApprove.status, 200);
    assert.equal(afterApprove.data.call?.kind, "register");

    // Sign register with settle: false -> unconfirmed at safe (simulates closing/reopening page while waiting).
    const regSigned = await fetchJson<{ transactionHash: string }>(preview.url, "/api/preview/sign", {
      method: "POST",
      member: "new-member",
      body: { ...afterApprove.data.call, settle: false },
    });
    const waiting1 = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: buyStart.data.quoteId, transactionHash: regSigned.data.transactionHash },
    });
    assert.equal(waiting1.status, 200);
    assert.equal(waiting1.data.status, "waiting");
    assert.equal(waiting1.data.reason, "receipt_unconfirmed");

    // Reopen page & resend stored quoteId + hash after safe advances -> settles once.
    await preview.testHooks.settle();
    const settledBuy = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: buyStart.data.quoteId, transactionHash: regSigned.data.transactionHash },
    });
    assert.equal(settledBuy.status, 200);
    assert.equal(settledBuy.data.status, "settled");
    assert.equal(await preview.testHooks.readUsdmBalance("new-member"), 15_000_000n);

    // Select newly bought name as primary via PUT /api/pirate-names/primary (C3 never publishes on receipt).
    const holdingsBeforePrimary = await fetchJson<HoldingsResponseDto>(preview.url, "/api/pirate-names/holdings", { member: "new-member" });
    assert.equal(holdingsBeforePrimary.data.primary, null);
    assert.ok(holdingsBeforePrimary.data.holdings.some((h) => h.shownName === "wave.harbor"));
    const setPrimary = await fetchJson<PrimaryHandleResponseDto>(preview.url, "/api/pirate-names/primary", {
      method: "PUT",
      member: "new-member",
      body: { tld: "harbor", label: "wave", expectedSelectionRevision: holdingsBeforePrimary.data.selectionRevision },
    });
    assert.equal(setPrimary.status, 200);
    assert.equal(setPrimary.data.primary?.shownName, "wave.harbor");

    // 5. Reminders + Renewals: 30d expiring (tide.harbor, $25), expired-in-grace (beacon.lights, $5), free (nightowl.harbor, $0).
    const remindersBefore = await fetchJson<{ reminders: Array<{ shownName: string; bucket: string }> }>(
      preview.url,
      "/api/pirate-names/member/reminders",
      { member: "existing-member" },
    );
    assert.equal(remindersBefore.status, 200);
    assert.deepEqual(
      remindersBefore.data.reminders.map((r) => `${r.shownName}:${r.bucket}`),
      ["beacon.lights:grace", "tide.harbor:30d"],
    );

    // Free renewal (nightowl.harbor, $0/yr -> no Paid in line, 0 USDm debit).
    const freeRenew = await runCompletePayment(preview.url, "existing-member", {
      action: "renew", tld: "harbor", label: "nightowl", years: 1, signerWallet: existingWallet.wallet,
    });
    assert.equal(freeRenew.status, 200);
    assert.equal(freeRenew.data.status, "settled");
    assert.equal(freeRenew.data.totalCost, "0");
    assert.equal(await preview.testHooks.readUsdmBalance("existing-member"), 40_000_000n);

    // 6. Renew twice at once (beacon.lights in grace, $5/yr):
    // Issue two quotes with the same expectedExpiry; first settles (-$5), second fails with 409 terms_changed (ExpiryMismatch), strictly 1 extension & 1 debit!
    const graceQuoteA = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST",
      member: "existing-member",
      body: { action: "renew", tld: "lights", label: "beacon", years: 1, signerWallet: existingWallet.wallet },
    });
    const graceQuoteB = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST",
      member: "existing-member",
      body: { action: "renew", tld: "lights", label: "beacon", years: 1, signerWallet: existingWallet.wallet },
    });
    assert.equal(graceQuoteA.status, 200);
    assert.equal(graceQuoteB.status, 200);
    assert.equal(graceQuoteA.data.expectedExpiry, graceQuoteB.data.expectedExpiry);

    // Execute quote A (approve + renew).
    const approveA = await fetchJson<{ transactionHash: string }>(preview.url, "/api/preview/sign", {
      method: "POST", member: "existing-member", body: graceQuoteA.data.call,
    });
    const stepA = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST", member: "existing-member", body: { quoteId: graceQuoteA.data.quoteId, transactionHash: approveA.data.transactionHash },
    });
    assert.equal(stepA.data.call?.kind, "renew");
    const renewA = await fetchJson<{ transactionHash: string }>(preview.url, "/api/preview/sign", {
      method: "POST", member: "existing-member", body: stepA.data.call,
    });
    const settledA = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST", member: "existing-member", body: { quoteId: graceQuoteA.data.quoteId, transactionHash: renewA.data.transactionHash },
    });
    assert.equal(settledA.status, 200);
    assert.equal(settledA.data.status, "settled");
    assert.equal(await preview.testHooks.readUsdmBalance("existing-member"), 35_000_000n);

    // Resume concurrent quote B -> rejected with 409 terms_changed, zero second debit!
    const failedB = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST", member: "existing-member", body: { quoteId: graceQuoteB.data.quoteId },
    });
    assert.equal(failedB.status, 409);
    assert.equal(failedB.data.error, "terms_changed");
    assert.equal(await preview.testHooks.readUsdmBalance("existing-member"), 35_000_000n);

    // Paid 30d expiring renewal (tide.harbor, $25/yr).
    const paidRenew = await runCompletePayment(preview.url, "existing-member", {
      action: "renew", tld: "harbor", label: "tide", years: 1, signerWallet: existingWallet.wallet,
    });
    assert.equal(paidRenew.status, 200);
    assert.equal(paidRenew.data.status, "settled");
    assert.equal(await preview.testHooks.readUsdmBalance("existing-member"), 10_000_000n);

    // Both reminders cleared after renewal.
    const remindersAfter = await fetchJson<{ reminders: Array<{ shownName: string }> }>(
      preview.url,
      "/api/pirate-names/member/reminders",
      { member: "existing-member" },
    );
    assert.equal(remindersAfter.status, 200);
    assert.deepEqual(remindersAfter.data.reminders, []);
  } finally {
    await preview.stop();
  }
  assert.equal(existsSync(preview.stateDir), false);
});

test("member preview polish: chain clock near today, instanceId, lost-sign / transaction_mismatch recovery, restart 404, concurrent signed renew race, and checkout selectionRevision", { timeout: 120_000 }, async () => {
  const preview = await startMemberPreviewServer({ port: 0, autoBuild: false });
  let firstInstanceId = "";
  try {
    const session = (await fetchJson<PreviewSessionResponse>(preview.url, "/api/preview/session")).data;
    assert.ok(session.instanceId.length >= 16);
    firstInstanceId = session.instanceId;

    const newWallet = (await fetchJson<PreviewWalletResponse>(preview.url, "/api/preview/wallet", { member: "new-member" })).data;
    const existingWallet = (await fetchJson<PreviewWalletResponse>(preview.url, "/api/preview/wallet", { member: "existing-member" })).data;

    // 1. Chain clock lands near today (started 370d in the past, warped +20d +350d = today).
    const wallNow = Math.floor(Date.now() / 1000);
    assert.ok(Math.abs(newWallet.chainNowSec - wallNow) < 86_400, `expected chainNow (${newWallet.chainNowSec}) within 1 day of wallNow (${wallNow})`);

    // 2. Restart / unknown quoteId -> 404 quote_not_found (clears stale pending without infinite loop).
    const unknownQuote = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: `0x${"ab".repeat(32)}` },
    });
    assert.equal(unknownQuote.status, 404);
    assert.equal(unknownQuote.data.error, "quote_not_found");

    // 3. Reload between signing and saving / lost /api/preview/sign response for Buy:
    //    Approve -> register signed on chain, then client reloads with stale approval hash ->
    //    409 transaction_mismatch -> retry without hash -> 409 name_unavailable ->
    //    GET /api/pirate-names/holdings auto-syncs and confirms ownership (done, never false failure!).
    const buyQ = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST",
      member: "new-member",
      body: { action: "buy", tld: "harbor", label: "cove", years: 1, signerWallet: newWallet.wallet },
    });
    assert.equal(buyQ.status, 200);
    const approveSign = await fetchJson<{ transactionHash: string }>(preview.url, "/api/preview/sign", {
      method: "POST",
      member: "new-member",
      body: buyQ.data.call,
    });
    const step2 = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: buyQ.data.quoteId, transactionHash: approveSign.data.transactionHash },
    });
    assert.equal(step2.data.call?.kind, "register");
    // Register executes on chain, but suppose the client lost the response and still had approveSign hash.
    await fetchJson<{ transactionHash: string }>(preview.url, "/api/preview/sign", {
      method: "POST",
      member: "new-member",
      body: step2.data.call,
    });
    const staleMismatch = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: buyQ.data.quoteId, transactionHash: approveSign.data.transactionHash },
    });
    assert.equal(staleMismatch.status, 409);
    assert.equal(staleMismatch.data.error, "transaction_mismatch");

    // Client clears stale txHash and retries /resume without hash -> 409 name_unavailable -> checks synced holdings -> owned!
    const afterClear = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST",
      member: "new-member",
      body: { quoteId: buyQ.data.quoteId },
    });
    assert.equal(afterClear.status, 409);
    assert.equal(afterClear.data.error, "name_unavailable");
    const syncedHoldings = await fetchJson<HoldingsResponseDto>(preview.url, "/api/pirate-names/holdings", { member: "new-member" });
    assert.ok(syncedHoldings.data.holdings.some((h) => h.shownName === "cove.harbor"), "holdings must auto-sync and confirm ownership");

    // 4. Checkout selectionRevision protection: another tab selects primary advancing revision -> stale PUT returns 409 without overwriting.
    const setPrimaryFirst = await fetchJson<PrimaryHandleResponseDto>(preview.url, "/api/pirate-names/primary", {
      method: "PUT",
      member: "new-member",
      body: { tld: "harbor", label: "cove", expectedSelectionRevision: syncedHoldings.data.selectionRevision },
    });
    assert.equal(setPrimaryFirst.status, 200);
    const stalePut = await fetchJson<PrimaryHandleResponseDto>(preview.url, "/api/pirate-names/primary", {
      method: "PUT",
      member: "new-member",
      body: { tld: "harbor", label: "cove", expectedSelectionRevision: 0 },
    });
    assert.equal(stalePut.status, 409);

    // 5. Genuine concurrent signed renewal race on beacon.lights ($5/yr) + lost-sign holdings recovery:
    //    Issue two quotes with the same expectedExpiry; approve once; get BOTH unsigned renew calls;
    //    submit BOTH signed renew txs on chain -> first succeeds (-$5, +1y), second reverts on chain (ExpiryMismatch),
    //    strictly 1 debit and 1 year extension!
    const holdingsBefore = (await fetchJson<HoldingsResponseDto>(preview.url, "/api/pirate-names/holdings", { member: "existing-member" })).data;
    const beaconBefore = holdingsBefore.holdings.find((h) => h.shownName === "beacon.lights")!;
    const rq1 = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST", member: "existing-member",
      body: { action: "renew", tld: "lights", label: "beacon", years: 1, signerWallet: existingWallet.wallet },
    });
    const rq2 = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/quote", {
      method: "POST", member: "existing-member",
      body: { action: "renew", tld: "lights", label: "beacon", years: 1, signerWallet: existingWallet.wallet },
    });
    assert.equal(rq1.status, 200);
    assert.equal(rq2.status, 200);
    const appSign = await fetchJson<{ transactionHash: string }>(preview.url, "/api/preview/sign", {
      method: "POST", member: "existing-member", body: rq1.data.call,
    });
    const [rStep1, rStep2] = await Promise.all([
      fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
        method: "POST", member: "existing-member", body: { quoteId: rq1.data.quoteId, transactionHash: appSign.data.transactionHash },
      }),
      fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
        method: "POST", member: "existing-member", body: { quoteId: rq2.data.quoteId },
      }),
    ]);
    assert.equal(rStep1.data.call?.kind, "renew");
    assert.equal(rStep2.data.call?.kind, "renew");

    // Submit BOTH signed renew transactions to Anvil!
    const tx1 = await fetchJson<{ transactionHash: string }>(preview.url, "/api/preview/sign", {
      method: "POST", member: "existing-member", body: rStep1.data.call,
    });
    assert.equal(tx1.status, 200);
    // Second signed renew reverts on-chain (ExpiryMismatch) or fails gas estimation -> strictly 1 debit & 1 extension!
    const tx2 = await fetchJson<{ error?: string }>(preview.url, "/api/preview/sign", {
      method: "POST", member: "existing-member", body: rStep2.data.call,
    });
    assert.notEqual(tx2.status, 200);
    assert.equal(await preview.testHooks.readUsdmBalance("existing-member"), 35_000_000n);

    // Lost-sign recovery for Renew: resuming rq1 without tx1 hash returns 409 terms_changed,
    // and GET /api/pirate-names/holdings auto-syncs and confirms expiresAt > expectedExpiry (done!).
    const lostRenewResume = await fetchJson<PaymentStepResp>(preview.url, "/api/pirate-names/member/payments/resume", {
      method: "POST", member: "existing-member", body: { quoteId: rq1.data.quoteId },
    });
    assert.equal(lostRenewResume.status, 409);
    assert.equal(lostRenewResume.data.error, "terms_changed");
    const holdingsAfter = (await fetchJson<HoldingsResponseDto>(preview.url, "/api/pirate-names/holdings", { member: "existing-member" })).data;
    const beaconAfter = holdingsAfter.holdings.find((h) => h.shownName === "beacon.lights")!;
    assert.equal(
      BigInt(beaconAfter.expiresAt) - BigInt(beaconBefore.expiresAt),
      BigInt(existingWallet.yearSeconds),
      "expected strictly 1 year extension from concurrent signed renewal race",
    );
  } finally {
    await preview.stop();
  }

  // Verify a restarted preview server gets a distinct instanceId.
  const preview2 = await startMemberPreviewServer({ port: 0, autoBuild: false });
  try {
    const session2 = (await fetchJson<PreviewSessionResponse>(preview2.url, "/api/preview/session")).data;
    assert.notEqual(session2.instanceId, firstInstanceId);

    // 6. Valid emoji handle freshness + canonical ASCII label on live Anvil V5 (`night🌊` priced, `nightowl🌊` free).
    const emojiPriced = await fetchJson<PreviewQuoteResponse>(
      preview2.url,
      `/api/preview/quote?label=${encodeURIComponent("night🌊")}`,
      { member: "new-member" },
    );
    assert.equal(emojiPriced.status, 200);
    assert.equal(emojiPriced.data.label.trim().toLowerCase(), "night🌊");
    assert.match(emojiPriced.data.normalizedLabel, /^xn--/);
    assert.equal(emojiPriced.data.answers.harbor?.kind, "priced");
    assert.match(emojiPriced.data.answers.harbor?.shownName ?? "", /^night🌊\ufe0f?\.harbor$/u);

    const emojiFree = await fetchJson<PreviewQuoteResponse>(
      preview2.url,
      `/api/preview/quote?label=${encodeURIComponent("nightowl🌊")}`,
      { member: "new-member" },
    );
    assert.equal(emojiFree.status, 200);
    assert.equal(emojiFree.data.label.trim().toLowerCase(), "nightowl🌊");
    assert.match(emojiFree.data.normalizedLabel, /^xn--/);
    assert.equal(emojiFree.data.answers.harbor?.kind, "available");
    const emojiClaim = await fetchJson<ClaimResponseDto>(preview2.url, "/api/pirate-names/claims", {
      method: "POST",
      member: "new-member",
      body: buildClaimRequestBody({
        tld: "harbor",
        label: emojiFree.data.normalizedLabel,
        quote: emojiFree.data.answers.harbor!,
        idempotencyKey: "test-emoji-free-claim",
        selectAsPrimary: true,
      }),
    });
    assert.equal(emojiClaim.status, 200);
    assert.equal(emojiClaim.data.state, "consumed");
    assert.match(emojiClaim.data.shownName, /^nightowl🌊\ufe0f?\.harbor$/u);
  } finally {
    await preview2.stop();
  }
});

test("settlement classification and finishSettled retry handle aborted holdings, stale index, 1y-vs-5y mismatch, and transient 500s", async () => {
  const yearSeconds = 365 * 86_400;
  const baseExpiry = 1_800_000_000;
  const mkHolding = (shownName: string, expiresAt: number): HoldingItemDto => ({
    tld: "harbor", label: shownName.split(".")[0]!, name: shownName, shownName,
    tokenId: "1", generation: "1", owner: "0x0000000000000000000000000000000000000001",
    recordVersion: "1", status: "active", expiresAt: String(expiresAt),
    graceEndsAt: String(expiresAt + 30 * 86_400), renewable: true, selectable: true, mintedKind: "paid", isChosen: false,
  });

  // 1. Aborted /holdings twice (null) + indexUpToDate: false -> "unknown", then indexUpToDate: true -> "settled".
  const buyPending = { action: "buy" as const, name: "wave.harbor", years: 1, yearSeconds };
  assert.equal(classifyHoldingsSettlement(null, buyPending), "unknown");
  assert.equal(classifyHoldingsSettlement(null, buyPending), "unknown");
  assert.equal(classifyHoldingsSettlement({ indexUpToDate: false, holdings: [] }, buyPending), "unknown");
  assert.equal(classifyHoldingsSettlement({ indexUpToDate: true, holdings: [] }, buyPending), "not_settled");
  assert.equal(classifyHoldingsSettlement({ indexUpToDate: true, holdings: [mkHolding("wave.harbor", baseExpiry + yearSeconds)] }, buyPending), "settled");

  // 2. 1y-vs-5y renewal mismatch: a +1y extension must NOT settle a 5y pending renewal.
  const renew5y = { action: "renew" as const, name: "tide.harbor", years: 5, expectedExpiry: String(baseExpiry), yearSeconds };
  assert.equal(classifyHoldingsSettlement({ indexUpToDate: true, holdings: [mkHolding("tide.harbor", baseExpiry + yearSeconds)] }, renew5y), "not_settled");
  assert.equal(classifyHoldingsSettlement({ indexUpToDate: true, holdings: [mkHolding("tide.harbor", baseExpiry + 5 * yearSeconds)] }, renew5y), "settled");
  assert.equal(classifyHoldingsSettlement({ indexUpToDate: false, holdings: [mkHolding("tide.harbor", baseExpiry + 5 * yearSeconds)] }, renew5y), "unknown");

  // 3. finishSettled transient 500 / failed refresh -> "retry"; 409 on primary PUT -> "done".
  assert.equal(
    await completeSettledPayment({ isBuy: true, refresh: async () => false, setPrimary: async () => {}, isConflict: () => false }),
    "retry",
  );
  let primaryAttempts = 0;
  assert.equal(
    await completeSettledPayment({
      isBuy: true,
      refresh: async () => true,
      setPrimary: async () => { primaryAttempts++; throw Object.assign(new Error("500"), { status: 500 }); },
      isConflict: (e) => (e as { status?: number })?.status === 409,
    }),
    "retry",
  );
  assert.equal(primaryAttempts, 1);
  assert.equal(
    await completeSettledPayment({
      isBuy: true,
      refresh: async () => true,
      setPrimary: async () => { throw Object.assign(new Error("409"), { status: 409 }); },
      isConflict: (e) => (e as { status?: number })?.status === 409,
    }),
    "done",
  );
  assert.equal(
    await completeSettledPayment({ isBuy: false, refresh: async () => true, setPrimary: async () => {}, isConflict: () => false }),
    "done",
  );
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`CLI server exits cleanly on direct ${signal} with zero residual Anvil processes or miniflare temp dirs`, async () => {
    const isolatedTmpDir = mkdtempSync(join(tmpdir(), `member-preview-test-tmp-${signal.toLowerCase()}-`));
    try {
      const child = spawn(
        process.execPath,
        ["harness/hns-member-names-member-preview-server.ts", "--port=0", "--no-auto-build"],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, TMPDIR: isolatedTmpDir },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      const started = await new Promise<{ url: string; stateDir: string }>((resolveStart, rejectStart) => {
        const timer = setTimeout(() => rejectStart(new Error(`startup timeout; stderr=${stderr}`)), 30_000);
        child.once("exit", (code, sig) => {
          clearTimeout(timer);
          rejectStart(new Error(`exited early code=${String(code)} sig=${String(sig)} stderr=${stderr}`));
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          for (const line of stdout.split("\n")) {
            if (!line.trim().startsWith("{")) continue;
            try {
              const parsed = JSON.parse(line) as { event?: string; url?: string; stateDir?: string };
              if (parsed.event === "member_preview_started" && parsed.url && parsed.stateDir) {
                clearTimeout(timer);
                resolveStart({ url: parsed.url, stateDir: parsed.stateDir });
                return;
              }
            } catch {}
          }
        });
      });

      const childrenBeforeStop = listChildPids(child.pid!);
      assert.ok(childrenBeforeStop.length > 0, "expected local stack child processes");

      const res = await fetch(`${started.url}/api/preview/session`);
      assert.equal(res.status, 200);

      const exitPromise = once(child, "exit");
      child.kill(signal);
      const [exitCode, exitSignal] = (await Promise.race([
        exitPromise,
        delay(15_000).then(() => {
          child.kill("SIGKILL");
          throw new Error(`timed out waiting for ${signal} shutdown`);
        }),
      ])) as [number | null, NodeJS.Signals | null];

      assert.equal(exitCode, 0, `expected clean exit code 0 on ${signal}, got code=${String(exitCode)} sig=${String(exitSignal)} stderr=${stderr}`);
      assert.equal(exitSignal, null);

      await delay(300);
      for (const proc of childrenBeforeStop) {
        assert.equal(isPidAlive(proc.pid), false, `residual child process survived ${signal}: ${proc.pid} (${proc.comm})`);
      }
      assert.equal(existsSync(started.stateDir), false, `temporary stateDir survived ${signal}: ${started.stateDir}`);
      const leftoverMiniflare = readdirSync(isolatedTmpDir).filter((name) => name.startsWith("miniflare-"));
      assert.deepEqual(leftoverMiniflare, [], `leftover miniflare temp dirs survived ${signal}: ${leftoverMiniflare.join(", ")}`);
    } finally {
      rmSync(isolatedTmpDir, { recursive: true, force: true });
    }
  });
}
