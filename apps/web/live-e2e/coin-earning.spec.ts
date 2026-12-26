// Live browser E2E for Part 3 community coin earning, Wallet integration,
// Coin detail, Streak page, Arabic RTL, and no-coin isolation against the built app.
import { expect, test } from "@playwright/test";
import {
  catalogPostId,
  communityId,
  origin,
  policy,
  serveCommunity,
} from "./community-fixture.ts";
import { serveCapabilities } from "./capabilities-fixture.ts";
import { noHorizontalOverflow } from "./community-controls.ts";

const address = "0x" + "2".repeat(40);
const coinAddress = "0x" + "c".repeat(40);
const rewardsAddress = "0x" + "d".repeat(40);
const recipientAddress = "0x" + "3".repeat(40);
const pictureHash = "f".repeat(64);

const coinCapability = {
  name: "Test Wave",
  symbol: "WAVE",
  pictureHash,
  dailyMin: 500,
  dailyMax: 1_000,
  streakEnabled: true,
};

const sampleWallet = {
  live: true,
  network: "test",
  chainId: 6343,
  coin: {
    address: coinAddress,
    rewards: rewardsAddress,
    name: "Test Wave",
    symbol: "WAVE",
    pictureHash,
    launchedAt: 1_793_552_450,
    perDay: 500,
    streakEnabled: true,
    dailyMin: 500,
    dailyMax: 1_000,
    leastSwap: 500,
    paused: false,
    deliveryPaused: false,
  },
  wallet: address,
  checkedWallet: null,
  scanned: false,
  hasEarned: true,
  streak: {
    days: 6,
    doneToday: true,
    nextBonus: { day: 7, coins: 2_500 },
    week: [true, true, true, true, true, true, false],
  },
  history: [
    { day: 12, activity: "study", coins: 750, bonus: 0, ago: 0 },
    { day: 11, activity: "karaoke", coins: 700, bonus: 0, ago: 1 },
  ],
  coins: 48_000,
  coinWorthUsd: 0.05,
  usdm: "12.4",
  eth: "0.002",
  ethWorthUsd: 3.05,
  ready: { coins: 48_000, moreTomorrow: false, reason: "ok" },
};

const tinyJpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  "base64",
);

for (const [width, height] of [
  [390, 844],
  [1280, 900],
] as const) {
  test(`wallet shows ETH, USDm, and coin, lazily fetches transfers on coin detail, and scales streak bonuses (${width})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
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
    const coinRequests: string[] = [];
    await page.route(origin + "/api/coin/**", async (route) => {
      const url = new URL(route.request().url());
      coinRequests.push(url.pathname);
      if (url.pathname === "/api/coin/wallet") {
        return route.fulfill({ json: sampleWallet });
      }
      if (url.pathname === "/api/coin/transfers") {
        return route.fulfill({
          json: {
            transfers: [
              {
                txHash: "0x" + "9".repeat(64),
                blockNumber: "100",
                to: recipientAddress,
                coins: 500,
              },
            ],
          },
        });
      }
      if (url.pathname === `/api/coin/picture/${pictureHash}`) {
        return route.fulfill({
          status: 200,
          contentType: "image/jpeg",
          body: tinyJpeg,
        });
      }
      return route.fulfill({ status: 404, json: { error: "not_found" } });
    });

    await page.goto(origin + "/wallet");
    await expect(
      page.getByRole("heading", { level: 1, name: "Wallet", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("$15.50", { exact: true })).toBeVisible();
    await expect(page.getByText("USDm", { exact: true })).toBeVisible();
    await expect(page.getByText("ETH", { exact: true })).toBeVisible();
    await expect(page.getByText("WAVE", { exact: true })).toBeVisible();
    await expect(page.getByText("48,000", { exact: true })).toBeVisible();
    await noHorizontalOverflow(page);

    // Lazy transfer rule: /api/coin/transfers must not have been requested yet.
    expect(coinRequests).not.toContain("/api/coin/transfers");

    // Activity tab shows earned history.
    await page.getByRole("button", { name: "Activity", exact: true }).click();
    await expect(page.getByText("Study", { exact: true })).toBeVisible();
    await expect(page.getByText("+750", { exact: true })).toBeVisible();

    // Open Coin detail page.
    await page.getByRole("button", { name: "Tokens", exact: true }).click();
    await page.getByRole("button", { name: /WAVE/ }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "WAVE", exact: true }),
    ).toBeVisible();
    await expect.poll(() => coinRequests).toContain("/api/coin/transfers");
    await expect(page.getByText("Sent", { exact: true })).toBeVisible();
    await expect(page.getByText("-500", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Receive", exact: true }),
    ).toBeVisible();
    // Part 4a adds coin-only Send; Swap stays off and palm prompt waits until Send needs delivery.
    await expect(
      page.getByRole("button", { name: "Send", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Swap", exact: true }),
    ).toHaveCount(0);
    await expect(page.getByText(/Scan your palm/i)).toHaveCount(0);
    await noHorizontalOverflow(page);

    // Open Streak page and verify scaled bonuses (dailyMin = 500 -> 2.5k and 10k).
    await page.getByRole("button", { name: /Streak/ }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Streak", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("500 to 1,000")).toBeVisible();
    await expect(page.getByText("2.5k $WAVE", { exact: true })).toBeVisible();
    await expect(page.getByText("10k $WAVE", { exact: true })).toHaveCount(3);
    await noHorizontalOverflow(page);
  });
}

test("wallet, coin detail, and streak render in Arabic RTL with ?lang=ar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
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
  await page.route(origin + "/api/coin/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/coin/wallet") {
      return route.fulfill({ json: sampleWallet });
    }
    if (url.pathname === "/api/coin/transfers") {
      return route.fulfill({ json: { transfers: [] } });
    }
    return route.fulfill({
      status: 200,
      contentType: "image/jpeg",
      body: tinyJpeg,
    });
  });

  await page.goto(origin + "/wallet?lang=ar");
  await expect(page.locator('[dir="rtl"][lang="ar"]').first()).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 1, name: "المحفظة", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: /WAVE/ }).click();
  await expect(page.getByText("السلسلة", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /السلسلة/ }).click();
  await expect(page.getByText("أيام متتالية", { exact: true })).toBeVisible();
  await noHorizontalOverflow(page);
});

test("post-activity Study flow shows result -> streak -> coins with day 7 bonus in Tomorrow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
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
    studyRuntime: "private-v5",
    learningServiceMode: "internal",
    coin: {
      ...coinCapability,
      dailyMin: 1_000,
      dailyMax: 2_000,
    },
  });

  const lessonId = "lesson-coin-e2e-1";
  const completedLesson = {
    schema: "pirate.study.lesson/1",
    kind: "say-it-back",
    lessonId,
    song: {
      chainId: 6343,
      postsContract: "0x" + "8".repeat(40),
      communityId,
      postId: catalogPostId,
      lyricRevision: 1,
    },
    startedAt: 1_793_552_500_000,
    expiresAt: Number.MAX_SAFE_INTEGER,
    completedAt: 1_793_552_600_000,
    status: "completed",
    completionReason: "all_resolved",
    current: null,
    lastAttempt: null,
    progress: {
      total: 4,
      resolved: 4,
      mastered: 4,
      presentations: 4,
      presentationCap: 12,
      firstPassGraded: 4,
      firstPassCorrect: 4,
    },
    qualification: "not_evaluated",
  };

  await page.route(origin + "/api/study/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/study/song") {
      return route.fulfill({ json: completedLesson.song });
    }
    if (url.pathname === `/api/study/lessons/${lessonId}`) {
      return route.fulfill({ json: completedLesson });
    }
    if (url.pathname === `/api/study/lessons/${lessonId}/publication`) {
      return route.fulfill({ json: { state: "private" } });
    }
    return route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  await page.route(origin + "/api/coin/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/coin/completion") {
      return route.fulfill({
        json: {
          status: "confirmed",
          result: {
            day: 5,
            first: true,
            coins: 1_500,
            bonus: 0,
            total: 1_500,
            streak: 6,
            tomorrow: 1_600,
            nextBonus: { day: 7, coins: 5_000 },
            empty: false,
            week: [true, true, true, true, true, true, false],
            coin: {
              name: "Test Wave",
              symbol: "WAVE",
              pictureHash,
            },
          },
        },
      });
    }
    if (url.pathname === `/api/coin/picture/${pictureHash}`) {
      return route.fulfill({
        status: 200,
        contentType: "image/jpeg",
        body: tinyJpeg,
      });
    }
    return route.fulfill({ status: 404, json: { error: "not_found" } });
  });

  await page.goto(
    `${origin}/?study=${catalogPostId}&lesson=${encodeURIComponent(lessonId)}`,
  );
  await expect(page.getByText("100%", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "6 day streak" }),
  ).toBeVisible();
  await expect(page.getByText("Day 7: 5k $WAVE", { exact: true })).toBeVisible();
  await noHorizontalOverflow(page);

  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "1,500 $WAVE earned" }),
  ).toBeVisible();
  await expect(page.getByText("Tomorrow: 6,600", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Study again", exact: true }),
  ).toBeVisible();
  await noHorizontalOverflow(page);
  await page.getByRole("button", { name: "Done", exact: true }).click();
});

test("site without a live coin makes zero /api/coin requests on Wallet", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await serveCommunity(page, true, false, false, "strict-origin", {
    songs: true,
  });
  await page.goto(origin + "/wallet");
  await expect(page.locator("[data-member-wallet]")).toBeVisible();
  await expect(page.getByText("—", { exact: true })).toBeVisible();
  expect(
    state.events.filter(({ path }) => path.startsWith("/api/coin")),
  ).toEqual([]);
});
