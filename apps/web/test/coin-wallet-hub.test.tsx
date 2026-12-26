// Component tests for community coin integration in MemberWallet,
// LiveRewardWallet, CoinDetailScreen, and CoinStreakScreen.
import { render, type JSX } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type {
  CoinTransferEntry,
  CoinWalletResponse,
  CommunityCoinCapability,
} from "../src/api-contract.ts";
import { LiveRewardWallet } from "../src/live/rewards.tsx";
import type { RewardsData } from "../src/live/rewards-data.ts";
import { MemberWallet } from "../src/wallet/member-wallet.tsx";
import { buildCoinWalletPresentation } from "../src/wallet/coin-wallet-model.ts";
import type { RewardWalletView } from "../../../packages/rewards/contracts.ts";

const ADDRESS = "0x" + "1".repeat(40);
const COIN_ADDR = "0x" + "c".repeat(40);
const REWARDS_ADDR = "0x" + "d".repeat(40);
const RECIPIENT = "0x" + "3".repeat(40);
const PICTURE_HASH = "e".repeat(64);

const liveCoin: CommunityCoinCapability = {
  name: "Test Wave",
  symbol: "WAVE",
  pictureHash: PICTURE_HASH,
  dailyMin: 500,
  dailyMax: 1_000,
  streakEnabled: true,
};

const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

function mount(ui: () => JSX.Element) {
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(ui, host));
  return host;
}

async function flushUi(turns = 8) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function sampleLiveWallet(
  overrides: Partial<Extract<CoinWalletResponse, { live: true }>> = {},
): Extract<CoinWalletResponse, { live: true }> {
  return {
    live: true,
    network: "test",
    chainId: 6343,
    coin: {
      address: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: "Test Wave",
      symbol: "WAVE",
      pictureHash: PICTURE_HASH,
      launchedAt: 1_793_552_450,
      perDay: 500,
      streakEnabled: true,
      dailyMin: 500,
      dailyMax: 1_000,
      leastSwap: 500,
      paused: false,
      deliveryPaused: false,
    },
    wallet: ADDRESS,
    checkedWallet: null,
    scanned: false,
    hasEarned: true,
    streak: {
      days: 4,
      doneToday: true,
      nextBonus: { day: 7, coins: 2_500 },
      week: [true, true, true, true, false, false, false],
    },
    history: [
      { day: 10, activity: "study", coins: 650, bonus: 0, ago: 0 },
      { day: 9, activity: "karaoke", coins: 600, bonus: 0, ago: 1 },
      { day: 8, activity: "dance", coins: 550, bonus: 0, ago: 2 },
    ],
    coins: 48_000,
    coinWorthUsd: 0.05,
    usdm: "12.4",
    eth: "0.002",
    ethWorthUsd: 3.05,
    ready: { coins: 48_000, moreTomorrow: false, reason: "ok" },
    ...overrides,
  };
}

test("buildCoinWalletPresentation enforces token visibility, coin-at-0 persistence, sub-cent copy, and chain-down fallback", () => {
  // All three balances > 0 (decimal strings matching /v1/member/view CONTRACT.md).
  const full = buildCoinWalletPresentation(sampleLiveWallet(), [], "en");
  expect(full.totalUsd).toBe("$15.50");
  expect(full.tokens.map((t) => t.symbol)).toEqual(["USDm", "ETH", "WAVE"]);
  expect(full.tokens[0]?.amount).toBe("12.40");
  expect(full.tokens[0]?.usdValue).toBe("$12.40");
  expect(full.tokens[1]?.amount).toBe("0.002");
  expect(full.tokens[1]?.usdValue).toBe("$3.05");
  expect(full.tokens[2]?.amount).toBe("48,000");

  // Whole-number decimal strings ("5", "1") parse as 5 USDm and 1 ETH, never wei.
  const wholeDecimals = buildCoinWalletPresentation(
    sampleLiveWallet({
      usdm: "5",
      eth: "1",
      ethWorthUsd: 1500,
      coins: 0,
      coinWorthUsd: 0,
      hasEarned: true,
    }),
    [],
    "en",
  );
  expect(wholeDecimals.totalUsd).toBe("$1,505.00");
  expect(wholeDecimals.tokens[0]?.amount).toBe("5.00");
  expect(wholeDecimals.tokens[0]?.usdValue).toBe("$5.00");
  expect(wholeDecimals.tokens[1]?.amount).toBe("1");
  expect(wholeDecimals.tokens[1]?.usdValue).toBe("$1,500.00");

  // Tiny non-zero decimals stay visible with compact "<0.01" / "<0.0001" display.
  const tiny = buildCoinWalletPresentation(
    sampleLiveWallet({
      usdm: "0.004",
      eth: "0.00001",
      ethWorthUsd: 0.002,
      coins: 0,
      coinWorthUsd: 0,
      hasEarned: false,
    }),
    [],
    "en",
  );
  expect(tiny.totalUsd).toBe("Less than $0.01");
  expect(tiny.tokens.map((t) => [t.symbol, t.amount, t.usdValue])).toEqual([
    ["USDm", "<0.01", "Less than $0.01"],
    ["ETH", "<0.0001", "Less than $0.01"],
  ]);

  // Coin stays at 0 once earned; USDm and ETH disappear at 0.
  const atZero = buildCoinWalletPresentation(
    sampleLiveWallet({
      usdm: "0",
      eth: "0",
      ethWorthUsd: 0,
      coins: 0,
      coinWorthUsd: 0,
      hasEarned: true,
    }),
    [],
    "en",
  );
  expect(atZero.totalUsd).toBe("$0.00");
  expect(atZero.tokens.map((t) => t.symbol)).toEqual(["WAVE"]);
  expect(atZero.tokens[0]?.amount).toBe("0");
  expect(atZero.tokens[0]?.usdValue).toBe("$0.00");

  // Coin disappears when never earned and balance is 0.
  const unearned = buildCoinWalletPresentation(
    sampleLiveWallet({
      usdm: "0",
      eth: "0",
      ethWorthUsd: 0,
      coins: 0,
      coinWorthUsd: 0,
      hasEarned: false,
    }),
    [],
    "en",
  );
  expect(unearned.tokens).toEqual([]);

  // Sub-cent formatting in English and Arabic.
  const subCentEn = buildCoinWalletPresentation(
    sampleLiveWallet({
      usdm: "0",
      eth: "0",
      ethWorthUsd: 0,
      coins: 100,
      coinWorthUsd: 0.004,
    }),
    [],
    "en",
  );
  expect(subCentEn.totalUsd).toBe("Less than $0.01");
  expect(subCentEn.tokens[0]?.usdValue).toBe("Less than $0.01");

  const subCentAr = buildCoinWalletPresentation(
    sampleLiveWallet({
      usdm: "0",
      eth: "0",
      ethWorthUsd: 0,
      coins: 100,
      coinWorthUsd: 0.004,
    }),
    [],
    "ar",
  );
  expect(subCentAr.totalUsd).toContain("أقل من");

  // Chain unavailable: balances show "—" while local earned coin row and history stay visible.
  const degraded = buildCoinWalletPresentation(
    sampleLiveWallet({
      usdm: null,
      eth: null,
      ethWorthUsd: null,
      coins: null,
      coinWorthUsd: null,
      hasEarned: true,
    }),
    [],
    "en",
  );
  expect(degraded.totalUsd).toBeNull();
  expect(degraded.tokens.map((t) => t.symbol)).toEqual(["WAVE"]);
  expect(degraded.tokens[0]?.amount).toBe("—");
  expect(degraded.tokens[0]?.usdValue).toBe("—");
  expect(degraded.hubActivity.length).toBe(3);
});

test("MemberWallet integrates coin rows, lazy transfers, Coin detail (no Send/Swap/palm), Streak 5x/20x bonuses, and Arabic RTL", async () => {
  const transfers: CoinTransferEntry[] = [
    {
      txHash: "0x" + "9".repeat(64),
      blockNumber: "105",
      to: RECIPIENT,
      coins: 500,
    },
  ];
  const calls: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    calls.push(url);
    if (url === "/api/coin/wallet") {
      return new Response(JSON.stringify(sampleLiveWallet()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/coin/transfers") {
      return new Response(JSON.stringify({ transfers }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });

  const host = mount(() => (
    <MemberWallet address={ADDRESS} coin={liveCoin} coinFetcher={fetcher} />
  ));
  await flushUi();

  // Only /api/coin/wallet fetched on hub load; /api/coin/transfers stays lazy.
  expect(calls).toEqual(["/api/coin/wallet"]);
  expect(host.textContent).toContain("$15.50");
  expect(host.textContent).toContain("USDm");
  expect(host.textContent).toContain("ETH");
  expect(host.textContent).toContain("WAVE");
  expect(host.textContent).toContain("48,000");

  // Activity tab shows earned history.
  const activityTab = [...host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Activity",
  );
  expect(activityTab).toBeDefined();
  activityTab!.click();
  await flushUi();
  expect(host.textContent).toContain("Study");
  expect(host.textContent).toContain("+650");
  expect(host.textContent).toContain("Today");

  // Switch back to Tokens and open Coin detail -> lazily loads /api/coin/transfers.
  const tokensTab = [...host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Tokens",
  );
  tokensTab!.click();
  await flushUi();

  const coinRow = [...host.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("WAVE"),
  );
  expect(coinRow).toBeDefined();
  coinRow!.click();
  await flushUi();

  expect(calls).toEqual(["/api/coin/wallet", "/api/coin/transfers"]);
  expect(host.textContent).toContain("48,000");
  expect(host.textContent).toContain("Receive");
  // Part 4a adds coin-only Send; Swap stays absent and palm prompt waits until Send needs delivery.
  expect(
    [...host.querySelectorAll("button")].some(
      (b) => b.textContent?.trim() === "Send",
    ),
  ).toBe(true);
  expect(
    [...host.querySelectorAll("button")].some(
      (b) => b.textContent?.trim() === "Swap",
    ),
  ).toBe(false);
  expect(host.textContent).not.toContain("Scan your palm");
  // Merged outgoing transfer + earned history.
  expect(host.textContent).toContain("Sent");
  expect(host.textContent).toContain("-500");
  expect(host.textContent).toContain("Study");
  expect(host.textContent).toContain("+650");

  // Open Streak page and verify scaled bonuses (dailyMin = 500 -> day 7 = 2.5k, day 30 = 10k).
  const streakBtn = [...host.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Streak"),
  );
  expect(streakBtn).toBeDefined();
  streakBtn!.click();
  await flushUi();
  expect(host.textContent).toContain("4");
  expect(host.textContent).toContain("500 to 1,000");
  expect(host.textContent).toContain("Day 72.5k $WAVE");
  expect(host.textContent).toContain("Day 3010k $WAVE");
  expect(host.textContent).not.toContain("Day 75k $WAVE");
  expect(host.textContent).not.toContain("20k $WAVE");

  // Back to Coin -> Back to Wallet hub.
  host.querySelector<HTMLButtonElement>('button[aria-label="Back"]')?.click();
  await flushUi();
  expect(host.textContent).toContain("48,000");
  host.querySelector<HTMLButtonElement>('button[aria-label="Back"]')?.click();
  await flushUi();
  expect(host.textContent).toContain("$15.50");

  // Arabic RTL rendering.
  const arHost = mount(() => (
    <MemberWallet
      address={ADDRESS}
      coin={liveCoin}
      coinFetcher={fetcher}
      locale="ar"
    />
  ));
  await flushUi();
  expect(arHost.querySelector('[dir="rtl"][lang="ar"]')).not.toBeNull();
  expect(arHost.textContent).toContain("المحفظة");
  expect(arHost.textContent).toContain("العملات");
  expect(arHost.textContent).toContain("النشاط");
});

test("MemberWallet without a coin makes zero requests and preserves the no-coin hub", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const host = mount(() => (
    <MemberWallet address={ADDRESS} coin={null} coinFetcher={fetcher} />
  ));
  await flushUi();
  expect(fetcher).not.toHaveBeenCalled();
  expect(host.textContent).toContain("—");
  expect(host.textContent).not.toContain("Tokens");
  expect(host.textContent).not.toContain("Activity");
});

test("LiveRewardWallet integrates community coin rows alongside Rewards without offering coin Send/Swap", async () => {
  const rewardView: RewardWalletView = {
    schema: "pirate.learner-wallet/1",
    accountId: "11111111-1111-4111-8111-111111111111",
    address: ADDRESS,
    chainId: 6343,
    token: "0x" + "2".repeat(40),
    decimals: 6,
    balanceAtomic: "12400000",
    operator: false,
    practiceOnly: false,
    drawings: [],
  } as RewardWalletView;
  const data = {
    wallet: vi.fn(async () => rewardView),
    credits: vi.fn(async () => []),
  } as unknown as RewardsData;

  const coinFetcher = vi.fn<typeof fetch>(async (input) => {
    if (String(input) === "/api/coin/wallet") {
      return new Response(JSON.stringify(sampleLiveWallet()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ transfers: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const host = mount(() => (
    <LiveRewardWallet
      coin={liveCoin}
      coinFetcher={coinFetcher}
      csrf="csrf-1"
      data={data}
      onExit={vi.fn()}
    />
  ));
  await flushUi(12);

  expect(host.textContent).toContain("$15.50");
  expect(host.textContent).toContain("WAVE");
  expect(host.textContent).toContain("48,000");

  // Open Coin detail -> coin Send is available, Swap stays absent.
  const coinBtn = [...host.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("WAVE"),
  );
  coinBtn!.click();
  await flushUi();
  expect(host.textContent).toContain("Receive");
  expect(
    [...host.querySelectorAll("button")].some(
      (b) => b.textContent?.trim() === "Swap",
    ),
  ).toBe(false);
  expect(
    [...host.querySelectorAll("button")].some(
      (b) => b.textContent?.trim() === "Send",
    ),
  ).toBe(true);

  // Without coin: zero /api/coin/* requests.
  const idleCoinFetch = vi.fn<typeof fetch>();
  mount(() => (
    <LiveRewardWallet
      coin={null}
      coinFetcher={idleCoinFetch}
      csrf="csrf-1"
      data={data}
      onExit={vi.fn()}
    />
  ));
  await flushUi(10);
  expect(idleCoinFetch).not.toHaveBeenCalled();
});
