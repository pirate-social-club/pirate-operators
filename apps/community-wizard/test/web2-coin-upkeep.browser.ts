// Browser checks for community coin upkeep in Settings (English LTR and Arabic RTL):
// 1. An upgraded launch site with no coin stays on the finished page and shows
//    only the new Coin row ("Not set up") in Settings.
// 2. A site without coin activities shows no Rewards group or Coin row at all.
// 3. On a live coin, the operator can pause payments, resume payments, and
//    check chain reconciliation in both English and Arabic, with clean layout.
// 4. After a return without coin state where the chain has a launch, Settings
//    surfaces "Coin found, its key is missing" with no second-launch action.
import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { CommunityError } from "../../../packages/community/common.ts";
import { createWizardServer } from "../server/http.ts";
import type { Web2CoinUpkeepView } from "../server/web2-coin-upkeep.ts";
import type { Web2ActionView, Web2WizardView } from "../server/web2-setup.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { liveView, openSettings, settingsRow } from "./web2-live.ts";

const liveCoin = {
  address: "0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1" as const,
  rewards: "0xc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2" as const,
  name: "Harbor Lights",
  symbol: "HARBOR",
  launchedAt: 1_793_552_400,
  perDay: 1000,
  streakEnabled: true,
};

const baseUpkeep = (part: Partial<Web2CoinUpkeepView> = {}): Web2CoinUpkeepView => ({
  available: true,
  network: "test",
  chainId: 6343,
  status: "live",
  coin: liveCoin,
  foundOnChain: null,
  returnCheck: "not-applicable",
  creationBlocked: false,
  deliveryPaused: false,
  deliveryHeld: false,
  deliveryHoldReason: null,
  copyNeededAfterLaunch: false,
  lastDelivery: { at: 1_793_640_000, waitingCount: 0, failedCount: 0 },
  ...part,
});

async function openWizard(
  page: Page,
  first: Web2WizardView,
  query = "",
  act?: (action: string) => Web2ActionView,
) {
  let view: Web2WizardView = first;
  const actions: string[] = [];
  const server = createWizardServer(
    undefined,
    fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false },
    {
      web2: {
        snapshot: () => view,
        async send(action: string) {
          actions.push(action);
          if (!act) throw new Error(`unexpected action ${action}`);
          const next = act(action);
          view = next;
          return next;
        },
      } as never,
      authorizeWeb2: async () => {},
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  await page.goto(`http://127.0.0.1:${address.port}/?setup=linux-web2${query}`);
  return {
    actions,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

test.use({ viewport: { width: 390, height: 844 } });

test("upgraded launch site stays on finished page and shows only the Coin row (Not set up) in Settings; coin-free site shows no Coin row", async ({ page }) => {
  // Site without coin activities: no Coin row.
  const withoutCoin = await openWizard(page, liveView());
  try {
    await openSettings(page);
    await expect(page.getByRole("button", { name: /^Coin/ })).toHaveCount(0);
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
  } finally {
    await withoutCoin.close();
  }

  // Upgraded launch site with coin service ready but no coin initialized yet.
  const upgraded = await openWizard(
    page,
    liveView({ coinUpkeep: baseUpkeep({ status: "not-set-up", coin: null, lastDelivery: null }) }),
  );
  try {
    await openSettings(page);
    const row = settingsRow(page, "Coin");
    await expect(row).toContainText("Not set up");
    await row.click();
    await expect(page.getByRole("heading", { level: 1, name: "Coin", exact: true })).toBeVisible();
    await expect(page.getByText("No coin is set up on this server yet.", { exact: false })).toBeVisible();
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    await page.getByRole("button", { name: "Back" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Settings", exact: true })).toBeVisible();
  } finally {
    await upgraded.close();
  }
});

for (const lang of ["en", "ar"] as const) {
  test(`operator pauses, reconciles, and resumes live coin payments in ${lang}`, async ({ page }) => {
    let coin = baseUpkeep();
    const w = await openWizard(
      page,
      liveView({ coinUpkeep: coin }),
      lang === "ar" ? "&lang=ar" : "",
      (action) => {
        if (action === "coin-delivery-pause") {
          coin = { ...coin, deliveryPaused: true };
          return { ...liveView({ coinUpkeep: coin }), outcome: { action: "coin-delivery-pause", state: "paused", deliveryPaused: true } };
        }
        if (action === "coin-delivery-resume") {
          coin = { ...coin, deliveryPaused: false };
          return { ...liveView({ coinUpkeep: coin }), outcome: { action: "coin-delivery-resume", state: "resumed", deliveryPaused: false } };
        }
        if (action === "coin-delivery-reconcile") {
          return {
            ...liveView({ coinUpkeep: coin }),
            outcome: {
              action: "coin-delivery-reconcile",
              state: "reconciled",
              signerAddress: "0x1212121212121212121212121212121212121212",
              onChainSigner: "0x1212121212121212121212121212121212121212",
              signerMatchesOnChain: true,
              openSends: 0,
              settledCount: 2,
            },
          };
        }
        throw new Error(`unexpected action ${action}`);
      },
    );
    try {
      await openSettings(page);
      const rowName = lang === "ar" ? "العملة" : "Coin";
      const row = settingsRow(page, rowName);
      await expect(row).toContainText("$HARBOR");
      await row.click();

      const pauseLabel = lang === "ar" ? "إيقاف المدفوعات مؤقتاً" : "Pause payments";
      const resumeLabel = lang === "ar" ? "استئناف المدفوعات" : "Resume payments";
      const checkLabel = lang === "ar" ? "التحقّق من السلسلة" : "Check chain";

      await expect(page.getByRole("button", { name: pauseLabel, exact: true })).toBeVisible();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

      await page.getByRole("button", { name: pauseLabel, exact: true }).click();
      await expect(page.getByRole("button", { name: resumeLabel, exact: true })).toBeVisible();
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

      await page.getByRole("button", { name: checkLabel, exact: true }).click();
      await expect(
        page.getByText(lang === "ar" ? "كل شيء متطابق" : "Everything matches", { exact: false }),
      ).toBeVisible();

      await page.getByRole("button", { name: resumeLabel, exact: true }).click();
      await expect(page.getByRole("button", { name: pauseLabel, exact: true })).toBeVisible();
      expect(w.actions).toEqual([
        "coin-delivery-pause",
        "coin-delivery-reconcile",
        "coin-delivery-resume",
      ]);
    } finally {
      await w.close();
    }
  });
}

test("returned site with coin found on chain and missing key opens Settings and shows clear operator state", async ({ page }) => {
  const keyMissing = baseUpkeep({
    status: "key-missing",
    error: "coin_key_missing_on_return",
    coin: null,
    foundOnChain: {
      address: liveCoin.address,
      rewards: liveCoin.rewards,
      starter: "0x85a24c57519ff931c7e3704d625b80db26ef2383",
      signer: "0x1212121212121212121212121212121212121212",
      name: liveCoin.name,
      symbol: liveCoin.symbol,
      launchedAt: liveCoin.launchedAt,
    },
    returnCheck: "coin-found-key-missing",
    creationBlocked: true,
    lastDelivery: null,
  });
  const w = await openWizard(page, liveView({ returned: true, coinUpkeep: keyMissing }));
  try {
    // ownerNeeds opens Settings automatically for key-missing.
    await expect(page.getByRole("heading", { level: 1, name: "Settings", exact: true })).toBeVisible();
    const row = settingsRow(page, "Coin");
    await expect(row).toContainText("Key missing");
    await row.click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Coin found, its key is missing", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Pause payments" })).toHaveCount(0);
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
  } finally {
    await w.close();
  }
});

test("Arabic coin upkeep error stays in Arabic (not English server correction), and Backup copy states uncopied coin truthfully", async ({ page }) => {
  // 1. Arabic action error must show Arabic copy even when the server sends an English correction.
  const failingAr = await openWizard(
    page,
    liveView({ coinUpkeep: baseUpkeep() }),
    "&lang=ar",
    () => {
      throw new CommunityError("coin_unavailable", 503);
    },
  );
  try {
    await openSettings(page);
    await settingsRow(page, "العملة").click();
    await page.getByRole("button", { name: "إيقاف المدفوعات مؤقتاً", exact: true }).click();
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("خدمة العملة غير متاحة الآن");
    await expect(alert).not.toContainText("coin service");
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
  } finally {
    await failingAr.close();
  }

  // 2. Backup copy with coinMissing says the latest backup does not include the coin yet, not "two days".
  const backupCoin = await openWizard(
    page,
    liveView({
      backupCopy: { at: Date.UTC(2026, 11, 25, 14, 30), overdue: true, coinMissing: true },
    }),
  );
  try {
    await expect(page.getByRole("heading", { level: 1, name: "Settings", exact: true })).toBeVisible();
    await settingsRow(page, "Backup copy").click();
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("The latest backup doesn’t include your coin yet.");
    await expect(alert).not.toContainText("two days");
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
  } finally {
    await backupCoin.close();
  }
});

test("returned site without coin files stays quiet in Settings during a chain outage and offers Try again on the Coin page", async ({ page }) => {
  let quiet = baseUpkeep({
    status: "not-set-up",
    hasLocalState: false,
    coin: null,
    returnCheck: "chain-unreachable",
    creationBlocked: true,
    lastDelivery: null,
  });
  const w = await openWizard(
    page,
    liveView({ returned: true, coinUpkeep: quiet }),
    "",
    (action) => {
      if (action === "coin-return-check") {
        quiet = baseUpkeep({
          status: "not-set-up",
          hasLocalState: false,
          coin: null,
          returnCheck: "confirmed-absent",
          creationBlocked: false,
          lastDelivery: null,
        });
        return {
          ...liveView({ returned: true, coinUpkeep: quiet }),
          outcome: {
            action: "coin-return-check",
            state: "confirmed-absent",
            returnCheck: "confirmed-absent",
            foundOnChain: null,
          },
        };
      }
      throw new Error(`unexpected action ${action}`);
    },
  );
  try {
    await openSettings(page);
    const row = settingsRow(page, "Coin");
    await expect(row).toContainText("Not set up");
    await row.click();
    await expect(page.getByRole("heading", { level: 1, name: "Coin", exact: true })).toBeVisible();
    await expect(page.getByText("No coin is set up on this server yet.", { exact: false })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Check chain" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(
      page.getByText("No earlier coin was found on the chain for this community.", { exact: true }),
    ).toBeVisible();
    expect(w.actions).toEqual(["coin-return-check"]);
  } finally {
    await w.close();
  }
});
