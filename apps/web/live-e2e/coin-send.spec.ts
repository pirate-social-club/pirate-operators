// Live browser E2E for Part 4a community coin Send states (Earlier send,
// Checking this send, Sent, Not sent) on phone and desktop, English and Arabic
// RTL, with real localStorage seen/recovery persistence and zero ETH/USDm/Swap.
import { expect, test, type Page } from "@playwright/test";
import { serveCapabilities } from "./capabilities-fixture.ts";
import { noHorizontalOverflow } from "./community-controls.ts";
import { origin, policy, serveCommunity } from "./community-fixture.ts";

const address = "0x" + "2".repeat(40);
const coinAddress = "0x" + "c".repeat(40);
const rewardsAddress = "0x" + "d".repeat(40);
const contractAddress = "0x9e3ae9b3ab4ad142add0ad05d3a44cd715e7c830";
const recipientAddress = "0x7a3f00000000000000000000000000000000c21d";
const pictureHash = "f".repeat(64);
const lineHash = "0x" + "1".repeat(64);
const whatEarlier = "0x" + "a".repeat(64);
const whatChecking = "0x" + "b".repeat(64);
const txHash = "0x" + "e".repeat(64);

const coinCapability = {
  name: "Harbor Lights",
  symbol: "HARBOR",
  pictureHash,
  dailyMin: 1_000,
  dailyMax: 2_000,
  streakEnabled: true,
};

function makeWallet(coins = 48_000) {
  return {
    live: true,
    network: "test",
    chainId: 6343,
    coin: {
      address: coinAddress,
      rewards: rewardsAddress,
      name: "Harbor Lights",
      symbol: "HARBOR",
      pictureHash,
      launchedAt: 1_793_552_450,
      perDay: 1_000,
      streakEnabled: true,
      dailyMin: 1_000,
      dailyMax: 2_000,
      leastSwap: 10_000,
      paused: false,
      deliveryPaused: false,
    },
    wallet: address,
    checkedWallet: address,
    scanned: true,
    hasEarned: true,
    streak: {
      days: 4,
      doneToday: true,
      nextBonus: { day: 7, coins: 5_000 },
      week: [true, true, true, true, false, false, false],
    },
    history: [
      { day: 12, activity: "study", coins: 1_300, bonus: 0, ago: 0 },
    ],
    coins,
    coinWorthUsd: coins === 48_000 ? 0.05 : 0.04,
    usdm: "12.4",
    eth: "0.002",
    ethWorthUsd: 3.05,
    ready: { coins, moreTomorrow: false, reason: "ok" },
  };
}

const tinyJpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  "base64",
);

async function setupCoinPage(page: Page) {
  await serveCommunity(page, true, false, false, "strict-origin", {
    songs: true,
  });
  await serveCapabilities(page, origin, {
    schema: "pirate.community-capabilities/1",
    signIn: true,
    creatorConnection: false,
    upload: false,
    publication: false,
    policyVersion: policy,
    rewards: false,
    study: true,
    coin: coinCapability,
  });
}

for (const [width, height] of [
  [390, 844],
  [1280, 900],
] as const) {
  test(`coin Send states: Earlier send (Close keeps unseen, New send marks seen), Checking -> Sent with backdrop refresh (${width})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await setupCoinPage(page);

    let balance = 48_000;
    let phase: "earlier" | "checking" | "sent" = "earlier";
    const nowSec = Math.floor(Date.now() / 1000);
    const openPress = {
      press: "e2e-press-1",
      status: "checking",
      chainId: 6343,
      contract: contractAddress,
      line: lineHash,
      wallet: address,
      to: recipientAddress,
      amount: 5_000,
      before: whatEarlier,
      what: whatChecking,
      until: nowSec + 120,
      calls: [],
      txHash: null,
      sentAt: null,
      resultBlock: null,
      finalized: false,
      changedFrom: null,
    };

    await page.route(origin + "/api/coin/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/coin/wallet") {
        return route.fulfill({ json: makeWallet(balance) });
      }
      if (url.pathname === "/api/coin/transfers") {
        return route.fulfill({ json: { transfers: [] } });
      }
      if (url.pathname === `/api/coin/picture/${pictureHash}`) {
        return route.fulfill({
          status: 200,
          contentType: "image/jpeg",
          body: tinyJpeg,
        });
      }
      if (url.pathname === "/api/coin/send/status") {
        if (phase === "earlier") {
          return route.fulfill({
            json: {
              chainId: 6343,
              contract: contractAddress,
              line: lineHash,
              open: null,
              press: null,
              recent: [],
              lastHash: whatEarlier,
              last: {
                what: whatEarlier,
                to: recipientAddress,
                amount: 5_000,
                at: nowSec,
                txHash,
                blockNumber: "150",
              },
            },
          });
        }
        if (phase === "checking") {
          return route.fulfill({
            json: {
              chainId: 6343,
              contract: contractAddress,
              line: lineHash,
              open: openPress,
              press: openPress,
              recent: [openPress],
              lastHash: whatEarlier,
              last: null,
            },
          });
        }
        const donePress = {
          ...openPress,
          status: "sent",
          txHash,
          sentAt: nowSec,
          resultBlock: "151",
        };
        return route.fulfill({
          json: {
            chainId: 6343,
            contract: contractAddress,
            line: lineHash,
            open: null,
            press: donePress,
            recent: [donePress],
            lastHash: whatChecking,
            last: {
              what: whatChecking,
              to: recipientAddress,
              amount: 5_000,
              at: nowSec,
              txHash,
              blockNumber: "151",
            },
          },
        });
      }
      return route.fulfill({ status: 404, json: { error: "not_found" } });
    });

    await page.goto(origin + "/wallet");
    await page.getByRole("button", { name: /HARBOR/ }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "HARBOR", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Swap", exact: true }),
    ).toHaveCount(0);

    // Screen 1: Earlier send shown first.
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Sent earlier", exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText(/5,000 \$HARBOR to 0x7a3f…c21d · Today, /),
    ).toBeVisible();
    await noHorizontalOverflow(page);

    // Close does NOT mark seen -> reopening still shows Sent earlier.
    await dialog
      .locator('[data-coin-send-state="earlier"]')
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      dialog.getByRole("heading", { name: "Sent earlier", exact: true }),
    ).toBeVisible();

    // New send marks seen in localStorage and opens coin-only Send form (no USDm/ETH).
    await dialog.getByRole("button", { name: "New send", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    await expect(dialog.getByText("USDm")).toHaveCount(0);
    await expect(dialog.getByText("Choose token")).toHaveCount(0);

    // Close form, simulate open checking send from another device -> Checking this send.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    phase = "checking";
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      dialog.getByRole("heading", { name: "Checking this send", exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText("Takes up to 2 minutes. You can close this.", { exact: true }),
    ).toBeVisible();
    await expect(
      dialog
        .locator('[data-coin-send-state="checking"]')
        .getByRole("button", { name: "Close", exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Check again", exact: true }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "Cancel", exact: true }),
    ).toHaveCount(0);
    await noHorizontalOverflow(page);

    // Settle on-chain -> self-poll transitions to Sent and refreshes backdrop to 43,000.
    balance = 43_000;
    phase = "sent";
    await expect(
      dialog.getByRole("heading", { name: "Sent", exact: true }),
    ).toBeVisible({ timeout: 6_000 });
    await expect(
      dialog.getByText("5,000 $HARBOR to 0x7a3f…c21d", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("43,000", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
}

test("coin Send Not sent state renders in Arabic RTL with ?lang=ar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setupCoinPage(page);

  let statusCalls = 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const openPress = {
    press: "e2e-ar-1",
    status: "checking",
    chainId: 6343,
    contract: contractAddress,
    line: lineHash,
    wallet: address,
    to: recipientAddress,
    amount: 5_000,
    before: "0x" + "0".repeat(64),
    what: whatChecking,
    until: nowSec + 120,
    calls: [],
    txHash: null,
    sentAt: null,
    resultBlock: null,
    finalized: false,
    changedFrom: null,
  };

  await page.route(origin + "/api/coin/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/coin/wallet") {
      return route.fulfill({ json: makeWallet(48_000) });
    }
    if (url.pathname === "/api/coin/transfers") {
      return route.fulfill({ json: { transfers: [] } });
    }
    if (url.pathname === `/api/coin/picture/${pictureHash}`) {
      return route.fulfill({
        status: 200,
        contentType: "image/jpeg",
        body: tinyJpeg,
      });
    }
    if (url.pathname === "/api/coin/send/status") {
      statusCalls++;
      if (statusCalls === 1) {
        return route.fulfill({
          json: {
            chainId: 6343,
            contract: contractAddress,
            line: lineHash,
            open: openPress,
            press: openPress,
            recent: [openPress],
            lastHash: "0x" + "0".repeat(64),
            last: null,
          },
        });
      }
      return route.fulfill({
        json: {
          chainId: 6343,
          contract: contractAddress,
          line: lineHash,
          open: null,
          press: { ...openPress, status: "not_sent" },
          recent: [{ ...openPress, status: "not_sent" }],
          lastHash: "0x" + "0".repeat(64),
          last: null,
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: "not_found" } });
  });

  await page.goto(origin + "/wallet?lang=ar");
  await page.getByRole("button", { name: /HARBOR/ }).click();
  await page.getByRole("button", { name: "إرسال", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", {
      name: "جارٍ التحقّق من هذا الإرسال",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByText("يستغرق حتى دقيقتين. يمكنك إغلاق هذه النافذة.", {
      exact: true,
    }),
  ).toBeVisible();
  await noHorizontalOverflow(page);

  await expect(
    dialog.getByRole("heading", { name: "لم يتم الإرسال", exact: true }),
  ).toBeVisible({ timeout: 6_000 });
  await expect(
    dialog.getByText("لم يتحرّك رصيدك من \u20685,000 $HARBOR\u2069.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "حاول مرة أخرى", exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "إلغاء", exact: true }),
  ).toBeVisible();
  await noHorizontalOverflow(page);
});

for (const lang of ["en", "ar"] as const) {
  test(`coin Send unclear state renders in ${lang} at 390 px, keeps unseen on Escape, and unlocks on confirm`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setupCoinPage(page);

    const nowSec = Math.floor(Date.now() / 1000);
    const unclearPress = {
      press: `e2e-unclear-${lang}`,
      status: "unclear",
      chainId: 6343,
      contract: contractAddress,
      line: lineHash,
      wallet: address,
      to: recipientAddress,
      amount: 5_000,
      before: "0x" + "0".repeat(64),
      what: whatChecking,
      until: nowSec - 10,
      calls: [],
      txHash,
      sentAt: nowSec - 60,
      resultBlock: "155",
      finalized: true,
      changedFrom: null,
    };

    await page.route(origin + "/api/coin/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/coin/wallet") {
        return route.fulfill({ json: makeWallet(48_000) });
      }
      if (url.pathname === "/api/coin/transfers") {
        return route.fulfill({ json: { transfers: [] } });
      }
      if (url.pathname === `/api/coin/picture/${pictureHash}`) {
        return route.fulfill({
          status: 200,
          contentType: "image/jpeg",
          body: tinyJpeg,
        });
      }
      if (url.pathname === "/api/coin/send/status") {
        return route.fulfill({
          json: {
            chainId: 6343,
            contract: contractAddress,
            line: lineHash,
            open: null,
            press: null,
            recent: [unclearPress],
            lastHash: whatChecking,
            last: {
              what: whatChecking,
              to: null,
              amount: null,
              at: nowSec - 60,
              txHash,
              blockNumber: "155",
              unclear: true,
            },
          },
        });
      }
      return route.fulfill({ status: 404, json: { error: "not_found" } });
    });

    await page.goto(origin + (lang === "ar" ? "/wallet?lang=ar" : "/wallet"));
    await page.getByRole("button", { name: /HARBOR/ }).click();
    await page
      .getByRole("button", { name: lang === "ar" ? "إرسال" : "Send", exact: true })
      .click();

    const dialog = page.getByRole("dialog");
    const heading =
      lang === "ar" ? "تحقّق من سجل محفظتك" : "Check your wallet’s history";
    const txLine =
      lang === "ar"
        ? "المعاملة \u20680xeeee…eeee\u2069"
        : "Transaction 0xeeee…eeee";
    await expect(
      dialog.getByRole("heading", { name: heading, exact: true }),
    ).toBeVisible();
    await expect(dialog.getByText(txLine, { exact: true })).toBeVisible();
    await noHorizontalOverflow(page);

    // Escape dismisses without confirming -> reopening still shows unclear.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page
      .getByRole("button", { name: lang === "ar" ? "إرسال" : "Send", exact: true })
      .click();
    await expect(
      dialog.getByRole("heading", { name: heading, exact: true }),
    ).toBeVisible();

    // Confirming with New send marks seen and opens the Send form!
    await dialog
      .getByRole("button", {
        name: lang === "ar" ? "إرسال جديد" : "New send",
        exact: true,
      })
      .click();
    await expect(
      dialog.locator('[data-coin-send-state="details"]'),
    ).toBeVisible();
    await noHorizontalOverflow(page);
  });
}
