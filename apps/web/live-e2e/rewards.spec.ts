// Built-client acceptance with explicit simulated credits/verification/receipts.
// Actual D1 authorization and accounting run in the root manual-rewards tests.
import { test, expect, devices, type Page } from "@playwright/test";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, extname } from "node:path";

const origin = "https://community.example",
  address = `0x${"55".repeat(20)}`,
  reserve = `0x${"33".repeat(20)}`,
  token = `0x${"11".repeat(20)}`;
/** The parts of a device profile that tell a phone from a computer. */
function phone(name: string) {
  const { userAgent, viewport, hasTouch } = devices[name]!;
  return { userAgent, viewport, hasTouch };
}
const iphoneTest = test.extend(phone("iPhone 15"));
const androidTest = test.extend(phone("Pixel 7"));
// iPadOS Safari sends a Mac user agent; its five touch points are added below.
const ipadTest = test.extend({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15",
  viewport: { width: 1024, height: 1366 },
  hasTouch: true,
});

async function fixture(
  page: Page,
  operator = false,
  uncertain = false,
  rehearsalMode = false,
  launchUrl = "veros://verify?sessionId=fixture",
) {
  let verified = false,
    paid = false,
    accepted = false,
    expired = false,
    includeEarlierClaim = false,
    openingIntent = false,
    openingPoll = false,
    codeExpired = false,
    heldCode: Promise<void> | undefined,
    intents = 0,
    polls = 0,
    claims = 0,
    prepared = uncertain,
    cancelled = false,
    delayNextVerifiedCreditsMs = 0;
  let rehearsalAttached = false,
    rehearsalClosed = false,
    rehearsalSettled = false;
  const rehearsal = {
    schema: "pirate.reward-rehearsal/1",
    offerId: "rehearsal_001",
    prizeUsdcAtomic: "30000",
    drawingId: "0",
    purchaseHash: `0x${"bb".repeat(32)}`,
    ticketIds: ["77"],
  };
  const rehearsalOffer = () => ({
    ...rehearsal,
    evidenceMode: "simulated",
    songKey: `0x${"cc".repeat(32)}`,
    opensAt: Date.now() - 100000,
    cutoffAt: Date.now() - 1,
    state: rehearsalSettled ? "settled" : rehearsalClosed ? "closed" : "open",
    entries: [],
    winningsUsdcAtomic: null,
    payoutAtomic: null,
    remainderAtomic: null,
  });
  const credit = () => ({
    credit_id: "credit_0001",
    offer_id: "offer_0001",
    account_id: "11111111-1111-4111-8111-111111111111",
    chain_id: 6343,
    token_address: token,
    token_decimals: 6,
    amount_atomic: "180000",
    paid_atomic: paid ? "180000" : "0",
    payment_id: null,
    claim: {
      status: expired ? "expired" : accepted ? "accepted" : "unclaimed",
      payout_status: paid ? "confirmed" : "awaiting_payment",
    },
  });
  const payment = () => ({
    paymentId: "payment_001",
    accountId: "learner_01",
    sender: reserve,
    recipient: address,
    chainId: 6343,
    token,
    decimals: 6,
    amountAtomic: "180000",
    creditIds: ["credit_0001", "credit_0002"],
    state: cancelled ? "cancelled" : uncertain ? "review_required" : "prepared",
    transactionHash: null,
    preparedAt: 1,
    guardNonce: ((0x5053n << 240n) | 17n).toString(),
    everDispatched: uncertain,
    latestAttemptId: uncertain ? "attempt_001" : null,
    attempts: uncertain
      ? [
          {
            attemptId: "attempt_001",
            action: "pay",
            outcome: "unknown",
            transactionHash: null,
            createdAt: 1,
          },
        ]
      : [],
  });
  await page.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname,
      json = (body: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
    if (url.origin !== origin) {
      await route.abort();
      return;
    }
    if (path === "/api/session")
      return json({
        authenticated: true,
        authorId: "fixture",
        mossAddress: address,
        csrf: "fixture-csrf",
        creator: null,
        pendingConnection: null,
      });
    if (path === "/.well-known/pirate-client.json")
      return json({
        schema: "pirate.community-client-config/1",
        canonicalOrigin: origin,
        communityId: "fixture",
        apiBase: "/api",
      });
    if (path === "/api/public/community")
      return json({ communityId: "fixture", name: "Fixture community" });
    if (path === "/api/capabilities")
      return json({
        schema: "pirate.community-capabilities/1",
        signIn: true,
        rewards: true,
      });
    if (path === "/api/feed")
      return json({
        schema: "pirate.community-feed/1",
        communityId: "fixture",
        posts: [],
      });
    if (req.method() === "POST")
      expect(req.headers()["x-csrf-token"]).toBe("fixture-csrf");
    if (path === "/api/rewards/wallet")
      return json({
        schema: "pirate.learner-wallet/1",
        accountId: "11111111-1111-4111-8111-111111111111",
        address,
        chainId: 6343,
        token,
        decimals: 6,
        balanceAtomic: paid ? "180000" : "0",
        operator,
        practiceOnly: true,
        drawings: [
          {
            offerId: "offer_lost",
            drawingId: "1",
            cutoffAt: 1794070800000,
            state: "no_prize",
            qualified: true,
          },
          {
            offerId: "offer_missed",
            drawingId: "2",
            cutoffAt: 1794070800000,
            state: "closed",
            qualified: false,
          },
        ],
      });
    if (path === "/api/rewards/credits") {
      if (verified && delayNextVerifiedCreditsMs > 0) {
        const delay = delayNextVerifiedCreditsMs;
        delayNextVerifiedCreditsMs = 0;
        await new Promise((r) => setTimeout(r, delay));
      }
      return json({
        object: "reward_credit_list",
        accountId: "11111111-1111-4111-8111-111111111111",
        items: includeEarlierClaim ? [
          {
            ...credit(),
            credit_id: "credit_0000",
            offer_id: "offer_0000",
            amount_atomic: "250",
            claim: { status: "accepted", payout_status: "awaiting_payment" },
          },
          credit(),
        ] : [credit()],
        next_cursor: null,
      });
    }
    if (path === "/api/rewards/credits/credit_0001/claim") {
      claims++;
      if (expired) return json({ error: "reward_credit_expired" }, 410);
      if (verified) accepted = true;
      return json({
        outcome: verified ? "accepted" : "verification_missing",
        credit: credit(),
      });
    }
    if (path === "/api/rewards/claim-verification-intents") {
      intents++;
      const held = heldCode;
      heldCode = undefined;
      await held;
      if (expired) return json({ error: "reward_credit_expired" }, 410);
      if (openingIntent) {
        return json({
          intent_id: "intent_0001",
          state: "opening",
          expires_at: Date.now() + 300000,
          launch_url: null,
        });
      }
      codeExpired = false;
      return json({
        intent_id: "intent_0001",
        state: "pending",
        expires_at: Date.now() + 300000,
        launch_url: launchUrl,
      });
    }
    if (path === "/api/rewards/verification-intents/intent_0001/complete") {
      polls++;
      if (expired) return json({ error: "reward_credit_expired" }, 410);
      if (openingPoll) {
        return json({
          intent_id: "intent_0001",
          state: "opening",
          expires_at: Date.now() + 300000,
          launch_url: null,
        });
      }
      if (codeExpired)
        return json({
          intent_id: "intent_0001",
          state: "expired",
          expires_at: Date.now() - 1,
          launch_url: null,
        });
      return json({
        intent_id: "intent_0001",
        state: verified ? "verified" : "pending",
        expires_at: Date.now() + 300000,
        launch_url: verified ? null : launchUrl,
      });
    }
    if (path === "/api/operator/rewards")
      return json({
        offers: rehearsalAttached ? [rehearsalOffer()] : [],
        rehearsal: rehearsalMode ? rehearsal : null,
        liabilities: {
          total: "180000",
          unclaimed: "0",
          held: "0",
          accepted: "180000",
        },
        payments: prepared ? [payment()] : [],
        ready:
          prepared && !cancelled
            ? []
            : [
                {
                  account_id: "learner_01",
                  wallet: address,
                  credit_id: "credit_0001",
                  amount_atomic: "90000",
                },
                {
                  account_id: "learner_01",
                  wallet: address,
                  credit_id: "credit_0002",
                  amount_atomic: "90000",
                },
              ],
        inventory: {
          received_atomic: "1000000",
          reserved_atomic: prepared && !cancelled ? "180000" : "0",
          paid_atomic: "0",
          cost_atomic: "0",
        },
        payoutWallet: reserve,
        unmatched: [],
        observedBalanceAtomic: "1000000",
        practiceOnly: true,
        simulatedWinnings: !rehearsalMode,
        decimals: 6,
        token,
        chainId: 6343,
        songs: rehearsalMode
          ? [{ songKey: `0x${"cc".repeat(32)}`, title: "Fixture song" }]
          : [],
        funding: [],
      });
    if (path === "/api/operator/rewards/winners")
      return json({
        token,
        decimals: 6,
        next: null,
        drawings: [
          {
            offerId: "offer_0001",
            songTitle: "Fixture song",
            drawnAt: Date.now() - 86400000,
            winners: [
              { id: "credit_0003", name: null, wallet: "0x6666…6666", amountAtomic: "90000",
                state: "unclaimed", claimBy: Date.now() + 86400000 },
              { id: "credit_0001", name: "nightowl.pirate", wallet: "0x5555…5555", amountAtomic: "90000",
                state: prepared && !cancelled ? "finish" : "ready", claimBy: null },
            ],
          },
        ],
      });
    if (path === "/api/operator/rewards/offers") {
      const body = req.postDataJSON();
      expect(body.offerId).toBe(rehearsal.offerId);
      expect(body.purchaseHash).toBe(rehearsal.purchaseHash);
      expect(body.ticketIds).toEqual(rehearsal.ticketIds);
      expect(body.drawingId).toBe("0");
      expect(body.opensAt).toBeGreaterThan(Date.now());
      expect(body.cutoffAt).toBeGreaterThan(body.opensAt);
      rehearsalAttached = true;
      return json(rehearsalOffer());
    }
    if (path === "/api/operator/rewards/offers/rehearsal_001/settle") {
      expect(req.postDataJSON()).toEqual({});
      rehearsalSettled = true;
      return json(rehearsalOffer());
    }
    if (path === "/api/operator/rewards/payments") {
      prepared = true;
      return json(payment());
    }
    if (path === "/api/operator/rewards/payments/payment_001/cancel") {
      cancelled = true;
      return json(payment());
    }
    if (path.startsWith("/api/"))
      return json({ error: "fixture_unexpected_request" }, 404);
    const file = path.startsWith("/app/assets/")
      ? resolve("dist/live", path.slice(1))
      : resolve("dist/live/index.html");
    const contentType =
      (
        {
          ".js": "text/javascript",
          ".css": "text/css",
          ".mp3": "audio/mpeg",
        } as Record<string, string>
      )[extname(file)] ?? "text/html";
    return route.fulfill({ contentType, body: await readFile(file) });
  });
  return {
    includeEarlierClaim: () => {
      includeEarlierClaim = true;
    },
    verify: () => {
      verified = true;
    },
    expire: () => {
      expired = true;
    },
    /** Holds the next code request open; the returned function answers it. */
    holdNextCode: () => {
      let answer!: () => void;
      heldCode = new Promise<void>((resolve) => (answer = resolve));
      return answer;
    },
    expireCode: () => {
      codeExpired = true;
    },
    setOpeningIntent: (value = true) => {
      openingIntent = value;
    },
    setOpeningPoll: (value = true) => {
      openingPoll = value;
    },
    delayFirstVerifiedCredits: (ms: number) => {
      delayNextVerifiedCreditsMs = ms;
    },
    pay: () => {
      paid = true;
    },
    intents: () => intents,
    polls: () => polls,
    claims: () => claims,
    prepared: () => prepared,
    closeRehearsal: () => {
      rehearsalClosed = true;
    },
  };
}

async function expectZeroBalance(page: Page) {
  await expect(
    page.getByRole("paragraph").filter({ hasText: /^\$0\.00$/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "MegaETH testnet", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText("Your wallets", { exact: true })).toHaveCount(0);
}

async function claimWin(page: Page) {
  await page.getByRole("button", { name: "Claim", exact: true }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText(/^Pays to .+’s wallet\.$/)).toBeVisible();
  await sheet.getByRole("button", { name: "Claim", exact: true }).click();
}
/** The human check once a code exists. A phone shows no code of its own. */
const phoneCheck = (page: Page) =>
  page.locator('[data-claim-sheet-state="ready"], [data-claim-sheet-state="waiting"]');

iphoneTest("Wallet puts an earned credit before prior claims and drawing history", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await fixture(page);
  f.includeEarlierClaim();
  await page.goto(origin + "/wallet");
  const winnings = page.getByRole("group", { name: "Pool winnings" });
  const claim = winnings.getByRole("button", { name: "Claim", exact: true });
  await expect(claim).toBeEnabled();
  const prior = winnings.getByText("Not paid yet", { exact: true });
  const history = winnings.getByText("No prize", { exact: true });
  await expect(prior).toBeVisible();
  await expect(history).toBeVisible();
  const top = await claim.evaluate((el) => el.getBoundingClientRect().top);
  for (const row of [prior, history])
    expect(top).toBeLessThan(await row.evaluate((el) => el.getBoundingClientRect().top));
  expect(f.claims()).toBe(0);
  expect(f.intents()).toBe(0);
  await claimWin(page);
  const prompt = page.locator('[data-claim-sheet-state="prompt"]');
  await expect(prompt).toBeVisible();
  await expect(prompt).toContainText("You must prove you’re a unique human.");
  expect(f.claims()).toBe(1);
  expect(f.intents()).toBe(0);
});

iphoneTest("claim survives reload, credits stay separate from balance, and the learner page stays simple", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await fixture(page);
  await page.goto(origin + "/wallet");
  await expectZeroBalance(page);
  await expect(page.getByText("Balance", { exact: true })).toBeVisible();
  await expect(page.getByText("You won $0.18", { exact: true })).toBeVisible();
  await expect(page.getByText("No prize", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Not entered", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Claimable royalties|Base Sepolia/)).toHaveCount(
    0,
  );
  await claimWin(page);
  await expect(
    page.locator('[data-claim-sheet-state="prompt"]'),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Open Very.org app", exact: true })
    .click();
  await expect(phoneCheck(page)).toBeVisible();
  expect(f.intents()).toBe(1);
  await page.reload();
  await expect(phoneCheck(page)).toBeVisible();
  expect(f.intents()).toBe(1);
  f.verify();
  await expect(
    page.getByText("Not paid yet", {
      exact: true,
    }),
  ).toBeVisible();
  await expectZeroBalance(page);
  expect(f.claims()).toBe(2);
  f.pay();
  await page
    .getByRole("button", { name: "Refresh balances", exact: true })
    .click();
  await expect(
    page.getByText("+$0.18", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("$0.18", { exact: true })).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Send", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await mkdir(
    "../../.local/owner-wallet-verification-cancel-repair-20261111/existing-rewards-browser",
    { recursive: true },
  );
  await page.screenshot({
    path: "../../.local/owner-wallet-verification-cancel-repair-20261111/existing-rewards-browser/learner-phone.png",
    fullPage: true,
  });
});

test("operator sees one combined payment and can cancel it before requesting a signature", async ({
  page,
}) => {
  const f = await fixture(page, true);
  await page.goto(origin + "/operator/rewards");
  await expect(page.getByText(/Unpaid learner winnings: \$0.18/)).toBeVisible();
  const winners = page.locator("[data-reward-winners]").getByRole("listitem");
  await expect(winners).toHaveText([
    /nightowl\.pirate0x5555…5555\$0\.09Ready$/,
    /0x6666…6666\$0\.09Not claimed yetuntil /,
  ]);
  await page.getByRole("button", { name: "Pay winners", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Ready claims", exact: true })).toBeInViewport();
  await expect(
    page.getByText("$0.18 across 2 credits", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Prepare payment", exact: true })
    .click();
  expect(f.prepared()).toBe(true);
  await expect(
    page.getByRole("heading", { name: "Review payment", exact: true }),
  ).toBeVisible();
  // Not sent yet: it waits for the owner, and its row leads to the payment.
  await expect(winners.first()).toHaveText(/Finish payment$/);
  await winners.first().getByRole("button", { name: "Finish payment", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Recorded payments", exact: true })).toBeFocused();
  await expect(page.getByRole("heading", { name: "Recorded payments", exact: true })).toBeInViewport();
  await expect(page.getByText(`To: ${address}`, { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Approve in wallet", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Cancel", exact: true })
    .first()
    .click();
  await expect(
    page.getByText("$0.18 across 2 credits", { exact: true }),
  ).toBeVisible();
  await mkdir(
    "../../.local/owner-wallet-verification-cancel-repair-20261111/existing-rewards-browser",
    { recursive: true },
  );
  await page.screenshot({
    path: "../../.local/owner-wallet-verification-cancel-repair-20261111/existing-rewards-browser/operator-desktop.png",
    fullPage: true,
  });
});

test("an uncertain wallet result keeps explicit guarded retry and on-chain cancellation controls across reload", async ({
  page,
}) => {
  await fixture(page, true, true);
  await page.goto(origin + "/operator/rewards");
  await expect(
    page.getByText("$0.18 · review required", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Review retry", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Review payment", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close review", exact: true }).click();
  await page
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  // It may be out, so this asks in the wallet instead of dropping it at once.
  await expect(
    page.getByRole("heading", { name: "Review cancellation", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Cancel", exact: true }),
  ).toHaveCount(2);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeVisible();
  await page.getByText("Recent wallet attempts (1)", { exact: true }).click();
  await expect(
    page.getByText("No transaction hash received", { exact: true }),
  ).toBeVisible();
});

test("operator attaches one explicit rehearsal with frozen evidence and settles without a collection hash", async ({
  page,
}) => {
  const f = await fixture(page, true, false, true);
  await page.goto(origin + "/operator/rewards");
  await expect(
    page.getByRole("heading", { name: "Create rehearsal offer", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(/Simulated ticket and prize evidence: \$0.03 total/),
  ).toBeVisible();
  await expect(
    page.getByLabel("Purchase transaction", { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Attach rehearsal offer", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Rehearsal already attached",
      exact: true,
    }),
  ).toBeDisabled();
  f.closeRehearsal();
  await page.reload();
  await expect(
    page.getByText("Rehearsal offer · closed", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Collection transaction, required for a win", {
      exact: true,
    }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Credit simulated prize", exact: true })
    .click();
  await expect(
    page.getByText("Rehearsal offer · settled", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("combobox", { name: "Drawing source", exact: true })
    .selectOption("live");
  await expect(
    page.getByLabel("Purchase transaction", { exact: true }),
  ).toBeVisible();
});

iphoneTest("phone Open Very hands off to the verifier on the first click and never auto-launches on reload", async ({
  context,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const verifierUrl = "https://verify.example/palm?intent=intent_0001";
  let verifierRequests = 0;
  await context.route("https://verify.example/**", async (route) => {
    verifierRequests++;
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><h1>Very Verifier Fixture</h1>",
    });
  });
  const f = await fixture(page, false, false, false, verifierUrl);
  await page.goto(origin + "/wallet");
  await claimWin(page);
  await expect(
    page.locator('[data-claim-sheet-state="prompt"]'),
  ).toBeVisible();
  expect(verifierRequests).toBe(0);

  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Open Very.org app", exact: true }).click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(verifierUrl);
  await expect(popup.getByRole("heading", { name: "Very Verifier Fixture" })).toBeVisible();
  expect(verifierRequests).toBe(1);
  await expect(
    page.locator('[data-claim-sheet-state="waiting"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Waiting for Very.org", exact: true }),
  ).toBeVisible();
  await expect(phoneCheck(page)).toBeVisible();
  expect(f.intents()).toBe(1);
  await popup.close();

  // Reloading /verify/very?...&intent=intent_0001 must NEVER auto-launch a popup;
  // it keeps the honest ready-to-open fallback and same-intent return.
  let reloadPopupOpened = false;
  context.on("page", () => {
    reloadPopupOpened = true;
  });
  await page.reload();
  await expect(
    page.locator('[data-claim-sheet-state="ready"]'),
  ).toBeVisible();
  await expect(
    page.getByText("You must prove you’re a unique human.", { exact: true }),
  ).toBeVisible();
  await expect(phoneCheck(page)).toBeVisible();
  expect(reloadPopupOpened).toBe(false);
  expect(verifierRequests).toBe(1);
  expect(f.intents()).toBe(1);

  f.verify();
  await expect(
    page.getByText("Not paid yet", {
      exact: true,
    }),
  ).toBeVisible();
  expect(f.claims()).toBe(2);
});

/** Records app links and windows the page tries to open, before any app code runs. */
async function recordHandoffs(page: Page) {
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { __handoffs: seen });
    document.addEventListener(
      "click",
      (event) => {
        const href = (event.target as Element | null)
          ?.closest?.("a")
          ?.getAttribute("href");
        if (!href || !/^(?!https?:)[a-z][a-z0-9+.-]*:/i.test(href)) return;
        event.preventDefault();
        seen.push(href);
      },
      true,
    );
    const open = window.open.bind(window);
    window.open = (...args) => {
      seen.push(`window:${String(args[0] ?? "")}`);
      return open(...args);
    };
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { __handoffs: string[] }).__handoffs,
    );
}

for (const [label, width, qrWidth] of [
  ["desktop", 1440, 320],
  ["narrow desktop window", 390, 280],
] as const) {
  test(`${label} Claim shows a large QR code directly and never follows an app link`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const handoffs = await recordHandoffs(page);
    const f = await fixture(page);
    await page.goto(origin + "/wallet");
    const claim = page.getByRole("button", { name: "Claim", exact: true });
    await expect(claim).toBeEnabled();
    expect(f.intents()).toBe(0);

    await claimWin(page);
    const qr = page.getByAltText("Scan with Very.org to verify this claim");
    await expect(qr).toBeVisible();
    expect(f.intents()).toBe(1);
    const sheet = page.getByRole("dialog");
    await expect(
      sheet.getByRole("heading", { name: "Scan your palm", exact: true }),
    ).toBeVisible();
    await expect(sheet.getByText("Scan with the Very.org app", { exact: true })).toBeVisible();
    await expect(
      sheet.getByRole("button", { name: "Close", exact: true }),
    ).toBeEnabled();
    await expect(sheet.getByRole("link")).toHaveCount(0);
    await expect(sheet.getByText("Open Very.org app")).toHaveCount(0);
    const box = await qr.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(qrWidth);
    expect(box!.height).toBeCloseTo(box!.width, 0);
    expect(await handoffs()).toEqual([]);

    // Returning to the page keeps the same code and asks the server for nothing new.
    await page.reload();
    await expect(qr).toBeVisible();
    expect(await handoffs()).toEqual([]);
    expect(f.intents()).toBe(1);

    // An expired code waits on the same sheet for the owner.
    f.expireCode();
    const renew = sheet.getByRole("button", { name: "New code", exact: true });
    await expect(renew).toBeEnabled();
    await expect(
      sheet.getByText("Code expired", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(qr).toHaveCount(0);
    expect(f.intents()).toBe(1);
    await renew.click();
    await expect(qr).toBeVisible();
    expect(f.intents()).toBe(2);
    expect(await handoffs()).toEqual([]);

    f.verify();
    await expect(
      page.getByText("Not paid yet", {
        exact: true,
      }),
    ).toBeVisible();
  });
}

for (const [label, deviceTest, touchPoints] of [
  ["iPhone", iphoneTest, null],
  ["Android phone", androidTest, null],
  ["iPad reporting as a Mac", ipadTest, 5],
] as const) {
  deviceTest(`${label} Open Very asks for the app once and stays when it did not open`, async ({
    page,
  }) => {
    // Playwright's touch emulation reports one touch point; an iPad reports five.
    if (touchPoints !== null)
      await page.addInitScript((value) => {
        Object.defineProperty(navigator, "maxTouchPoints", {
          configurable: true,
          value,
        });
      }, touchPoints);
    const handoffs = await recordHandoffs(page);
    const f = await fixture(page);
    await page.goto(origin + "/wallet");
    await claimWin(page);
    const scan = page.getByRole("button", { name: "Open Very.org app", exact: true });
    await expect(scan).toBeEnabled();
    expect(f.intents()).toBe(0);
    expect(await handoffs()).toEqual([]);
    await scan.click();
    await expect(phoneCheck(page)).toBeVisible();
    const appLinks = async () =>
      (await handoffs()).filter((url) => !url.startsWith("window:"));
    expect(await appLinks()).toEqual(["veros://verify?sessionId=fixture"]);
    await expect(
      page.getByRole("link", { name: "Open again", exact: true }),
    ).toBeVisible();
    // Only the store of this device, in a page of its own.
    const store = page.getByRole("link", { name: "Download app", exact: true });
    await expect(store).toHaveAttribute("href", label === "Android phone" ? /^https:\/\/play\.google\.com\// : /^https:\/\/apps\.apple\.com\//);
    await expect(store).toHaveAttribute("rel", "noopener noreferrer");
    // No test reaches a real store.
    await page.context().route(/apps\.apple\.com|play\.google\.com/, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><h1>Store Fixture</h1>" }));
    const opened = page.waitForEvent("popup");
    await store.click();
    await (await opened).close();
    // The scan is still there, and the same code opens.
    await page.getByRole("link", { name: "Open Very.org app", exact: true }).click();
    expect(await appLinks()).toEqual(Array(2).fill("veros://verify?sessionId=fixture"));
    expect(f.intents()).toBe(1);
  });
}

for (const [label, deviceTest, ended, again] of [
  ["desktop", test, "Couldn’t load the code", "New code"],
  ["iPhone", iphoneTest, "Couldn’t load the code", "Open Very.org app"],
] as const) {
  deviceTest(`${label} code request that hangs can be cancelled, and ends after 20 seconds with ${again}`, async ({
    page,
  }) => {
    await page.clock.install();
    const f = await fixture(page);
    await page.goto(origin + "/wallet");
    const sheet = page.getByRole("dialog");
    const start = async () => {
      await claimWin(page);
      if (deviceTest === iphoneTest)
        await sheet.getByRole("button", { name: "Open Very.org app", exact: true }).click();
      await expect(
        deviceTest === iphoneTest
          ? sheet.getByRole("heading", { name: "Waiting for Very.org", exact: true })
          : sheet.getByRole("status", { name: "Loading QR code", exact: true }),
      ).toBeVisible();
    };

    const answerCancelled = f.holdNextCode();
    await start();
    await sheet
      .getByRole("button", { name: deviceTest === iphoneTest ? "Cancel" : "Close", exact: true })
      .click();
    await expect(sheet).toHaveCount(0);
    answerCancelled();

    const answerLate = f.holdNextCode();
    await start();
    expect(f.intents()).toBe(2);
    await page.clock.runFor(20_000);
    await expect(
      sheet.getByText(ended, { exact: true }),
    ).toBeVisible();
    answerLate();
    const renew = sheet.getByRole("button", { name: again, exact: true });
    await expect(renew).toBeEnabled();
    await expect(
      page.getByAltText("Scan with Very.org to verify this claim"),
    ).toHaveCount(0);
    expect(f.intents()).toBe(2);

    await renew.click();
    await expect(phoneCheck(page)).toBeVisible();
    expect(f.intents()).toBe(3);
  });
}

iphoneTest("ordinary browser without a veros:// handler leaves no about:blank tab and keeps the link in the wallet", async ({
  context,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  const verosUrl = "veros://verify?sessionId=fixture-no-handler&action=verify";
  const f = await fixture(page, false, false, false, verosUrl);
  await page.goto(origin + "/wallet");
  await claimWin(page);
  await expect(
    page.locator('[data-claim-sheet-state="prompt"]'),
  ).toBeVisible();

  await page.getByRole("button", { name: "Open Very.org app", exact: true }).click();
  await expect(
    page.locator('[data-claim-sheet-state="ready"]'),
  ).toBeVisible();
  await expect
    .poll(() => context.pages().length)
    .toBe(1);
  expect(context.pages().map((p) => p.url())).toEqual([page.url()]);
  expect(f.intents()).toBe(1);

  await expect(
    page.getByText("The app didn’t open", { exact: true }),
  ).toBeVisible();
  await expect(phoneCheck(page)).toBeVisible();
  const openLink = page.getByRole("link", { name: "Open again", exact: true });
  await expect(openLink).toHaveAttribute("href", verosUrl);
  expect(await openLink.getAttribute("target")).toBeNull();
  await expect(
    page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }),
  ).toBeEnabled();

  // Clicking Open again with a native veros:// URI must also not leave a blank tab open.
  await openLink.click();
  await expect
    .poll(() => context.pages().length)
    .toBe(1);

  // Reloading keeps the exact same intent with zero popups and still settles when verified.
  let reloadPopupOpened = false;
  context.on("page", () => {
    reloadPopupOpened = true;
  });
  await page.reload();
  await expect(
    page.locator('[data-claim-sheet-state="ready"]'),
  ).toBeVisible();
  await expect(phoneCheck(page)).toBeVisible();
  expect(reloadPopupOpened).toBe(false);
  expect(f.intents()).toBe(1);

  f.verify();
  await expect(
    page.getByText("Not paid yet", {
      exact: true,
    }),
  ).toBeVisible();
  expect(f.claims()).toBe(2);
  expect(pageErrors).toEqual([]);
});

iphoneTest("delayed post-verify credits read aborted by claim refresh keeps /wallet clean and avoids extra claim on reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  const f = await fixture(page);
  await page.goto(origin + "/wallet");
  await claimWin(page);
  // The page asks again three seconds after each answer. Wait for the answers.
  const asked = () => page.waitForResponse((response) => response.url().endsWith("/complete"));
  const first = asked();
  await page.getByRole("button", { name: "Open Very.org app", exact: true }).click();
  await expect(phoneCheck(page)).toBeVisible();
  await first;
  expect(f.polls()).toBe(1);

  // Hold the first post-verify credits read long enough for WalletWinnings's
  // resumed claim refresh to abort and supersede it.
  f.delayFirstVerifiedCredits(1200);
  const verified = asked();
  f.verify();
  await verified;

  await expect(
    page.getByText("Not paid yet", {
      exact: true,
    }),
  ).toBeVisible();
  expect(f.claims()).toBe(2);
  expect(f.polls()).toBe(2);
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(
    "/wallet",
  );
  await expect(page.getByText(/Couldn’t check/)).toHaveCount(0);

  // Wait past the 3s verification poll interval; no extra poll or restored ?claim= URL may occur.
  await page.waitForTimeout(4200);
  expect(f.polls()).toBe(2);
  expect(f.claims()).toBe(2);
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(
    "/wallet",
  );
  await expect(page.getByText(/Couldn’t check/)).toHaveCount(0);

  // Full reload must keep claim count at 2 (initial + 1 accepted, zero extra claim POST).
  await page.reload();
  await expect(
    page.getByText("Not paid yet", {
      exact: true,
    }),
  ).toBeVisible();
  expect(f.claims()).toBe(2);
  expect(f.polls()).toBe(2);
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(
    "/wallet",
  );
  expect(pageErrors).toEqual([]);
});

iphoneTest("410 reward_credit_expired during verification stops polling, drops expired credit, and restores /wallet with zero page errors", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  const f = await fixture(page);
  await page.goto(origin + "/wallet");
  await expect(page.getByText("You won $0.18", { exact: true })).toBeVisible();

  await claimWin(page);
  await page.getByRole("button", { name: "Open Very.org app", exact: true }).click();
  await expect(phoneCheck(page)).toBeVisible();
  expect(f.polls()).toBe(1);

  f.expire();
  await expect(
    page.getByText("This reward can no longer be claimed.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await expect(page.getByText("You won $0.18", { exact: true })).toHaveCount(0);
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(
    "/wallet",
  );
  const pollsAtExpiry = f.polls();
  await page.waitForTimeout(4200);
  expect(f.polls()).toBe(pollsAtExpiry);
  expect(pageErrors).toEqual([]);
});

iphoneTest("opening intent with null launch_url stops polling, says that the code didn’t load, and restores /wallet with zero page errors", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  const f = await fixture(page);
  f.setOpeningIntent(true);
  await page.goto(origin + "/wallet");
  await expect(page.getByText("You won $0.18", { exact: true })).toBeVisible();

  await claimWin(page);
  await page.getByRole("button", { name: "Open Very.org app", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Couldn’t load the code" });
  await expect(sheet.getByRole("button", { name: "Open Very.org app", exact: true })).toBeEnabled();
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(
    "/wallet",
  );
  expect(f.intents()).toBe(1);
  expect(f.polls()).toBe(0);

  await page.waitForTimeout(4200);
  expect(f.intents()).toBe(1);
  expect(f.polls()).toBe(0);
  expect(pageErrors).toEqual([]);
});
