// Unit, coordinator, and HTTP tests for community coin setup (Part 2).
// Server/HTTP tests run against the real createCommunityCoinService + SQLite
// and an identity-aware, delayed, single-launch chain double (no static toy
// port, no MOSS window, no live network or money).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import {
  createCoinEstimator,
  createCoinProgramAdapter,
} from "../../../deploy/linux/community-coin-program-adapter.ts";
import { createCommunityCoinService } from "../../../deploy/linux/community-coin-service.ts";
import {
  coinDbPath,
  coinRootPath,
  ensureCoinStorage,
  openExistingCoinStorage,
  type CoinStorageHandle,
} from "../../../deploy/linux/community-coin-storage.ts";
import type { Web2CoinView } from "../../../deploy/linux/community-coin-port.ts";
import { networks, TEST_CHAIN_ID } from "../../../packages/community-coin/network.ts";
import {
  TestCoinChain,
  TEST_STARTER_ADDR,
} from "../../../test/fixtures/community-coin-test-chain.ts";
import { jpeg } from "../../../test/fixtures/community-image.ts";
import { createWizardServer } from "../server/http.ts";
import {
  createWeb2CoinSetup,
  readStoredCoinAttemptPicture,
  verifyPreparedLaunchIdentity,
} from "../server/web2-coin-setup.ts";
import type { Web2ActionView, Web2Setup, Web2WizardView } from "../server/web2-setup.ts";
import {
  coinMessage,
  coinNetworkLabel,
  formatCoinDuration,
  formatCoinEstimateHeadline,
  formatCoinFee,
  formatCoinLabel,
  formatCoinMillions,
  formatCoinUsd,
} from "../src/setup/coin-locale.ts";
import {
  COIN_PENDING_NO_DEADLINE_WAIT_SECONDS,
  clearLocalCoinSkipped,
  clearPendingCoinAttempt,
  coinApprovalCount,
  coinFormFromView,
  coinPictureUrl,
  coinSettingsValue,
  evaluatePendingCoinExpiry,
  hasLaunchPriceChanged,
  hasSharedBrowserLock,
  isKnownCoinFee,
  loadLocalCoinSkipped,
  loadPendingCoinAttempt,
  offersCoinStep,
  opensCoinFirst,
  parseCoinDollars,
  parseCoinPerDay,
  resumesAtFunding,
  retainLocalCoinSkipped,
  retainPendingCoinAttempt,
  suggestCoinSymbol,
  validateCoinIdentity,
  validateCoinRewards,
  withCoinLaunchLock,
  type KeyValueStorage,
} from "../src/setup/coin-step.ts";
import {
  UNREADY_COIN_LAUNCH_WALLET,
  extractCoinCallDeadline,
  pollCoinLaunchConfirmation,
  runCoinLaunchApproval,
  type CoinLaunchWallet,
} from "../src/web2-coin-wallet.ts";

const COMMUNITY_A = ("0x" + "aa".repeat(32)) as Hex;
const COMMUNITY_B = ("0x" + "bb".repeat(32)) as Hex;
const OWNER_A = "0x1111111111111111111111111111111111111111" as Address;
const OWNER_B = "0x2222222222222222222222222222222222222222" as Address;
const ATTEMPT_1 = ("0x" + "77".repeat(32)) as Hex;

function createTestLock() {
  let held = false;
  return async <T>(
    fn: () => Promise<T>,
  ): Promise<
    | { acquired: true; value: T }
    | { acquired: false; reason: "busy" | "no-browser-lock" }
  > => {
    if (held) return { acquired: false, reason: "busy" };
    held = true;
    try {
      return { acquired: true, value: await fn() };
    } finally {
      held = false;
    }
  };
}

function memoryStorage(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function baseCoinView(overrides: Partial<Web2CoinView> = {}): Web2CoinView {
  return {
    available: true,
    network: "test",
    chainId: TEST_CHAIN_ID,
    status: "not-set-up",
    stepSkipped: false,
    signerAddress: null,
    ownerAddress: null,
    draft: null,
    skippedInput: null,
    coin: null,
    deliveryPaused: false,
    lastDelivery: null,
    ...overrides,
  };
}

test("coin form validation, parsing, formatting, and unknown-fee guards in English and Arabic", () => {
  assert.equal(suggestCoinSymbol("Harbor Lights"), "HARBOR");
  assert.equal(suggestCoinSymbol("A B"), "AB");
  assert.equal(suggestCoinSymbol("X"), "");

  assert.equal(parseCoinDollars("$50"), 50);
  assert.equal(parseCoinDollars("1,250.50"), 1250.5);
  assert.equal(parseCoinDollars("$0"), null);
  assert.equal(parseCoinDollars("10001"), null);
  assert.equal(parseCoinDollars("50.123"), null);

  assert.equal(parseCoinPerDay("1,000"), 1000);
  assert.equal(parseCoinPerDay("0"), null);
  assert.equal(parseCoinPerDay("1,000,001"), null);
  assert.equal(parseCoinPerDay("10.5"), null);

  assert.deepEqual(validateCoinIdentity({ name: "  ", symbol: "H" }), {
    nameError: "empty",
    symbolError: "invalid",
  });
  assert.deepEqual(
    validateCoinIdentity({ name: "a".repeat(41), symbol: "HARBOR" }),
    { nameError: "long" },
  );
  assert.deepEqual(
    validateCoinIdentity({ name: "Harbor Lights", symbol: "harbor" }),
    {},
  );
  assert.equal(validateCoinRewards({ dollars: "$0", perDay: "1,000" }), "amount");
  assert.equal(validateCoinRewards({ dollars: "$50", perDay: "0" }), "perDay");
  assert.equal(validateCoinRewards({ dollars: "$50", perDay: "1,000" }), undefined);

  assert.equal(formatCoinUsd(50), "$50.00");
  assert.equal(isKnownCoinFee(0.6), true);
  assert.equal(isKnownCoinFee(0.004), true);
  assert.equal(isKnownCoinFee(0), false);
  assert.equal(isKnownCoinFee(null), false);
  assert.equal(formatCoinFee(0, "en"), "Couldn’t check");
  assert.equal(formatCoinFee(null, "en"), "Couldn’t check");
  assert.equal(formatCoinFee(0, "ar"), "تعذّر التحقّق");
  assert.equal(formatCoinFee(0.004, "en"), "Less than $0.01");
  assert.equal(formatCoinFee(0.6, "en"), "About $0.60");
  assert.equal(formatCoinMillions(50_000_000, "en"), "50 million");
  assert.equal(formatCoinMillions(49_800_000, "en"), "49.8 million");
  assert.equal(formatCoinMillions(1_500_000, "en"), "1.5 million");
  assert.equal(formatCoinEstimateHeadline(50_000_000, "harbor", "en"), "50 million $HARBOR");
  assert.equal(formatCoinDuration(1, "en"), "Lasts 100 daily members 1 day");
  assert.equal(formatCoinDuration(45, "en"), "Lasts 100 daily members 45 days");
  assert.equal(formatCoinDuration(190, "en"), "Lasts 100 daily members about 6 months");
  assert.equal(formatCoinDuration(500, "en"), "Lasts 100 daily members about 16 months");
  assert.equal(coinNetworkLabel("test", "en"), "MegaETH testnet");
  assert.equal(coinNetworkLabel("main", "en"), "MegaETH");
  assert.equal(coinNetworkLabel("test", "ar"), "شبكة MegaETH التجريبية");
  assert.equal(coinApprovalCount(true, "en"), "5 of 5");
  assert.equal(coinApprovalCount(false, "en"), "4 of 4");

  // Approval permanence sentence names all five fixed items in EN and AR.
  const enLine = coinMessage("en", "createCoinLine");
  assert.match(enLine, /Name, symbol, picture, first purchase and owner/);
  const arLine = coinMessage("ar", "createCoinLine");
  assert.match(arLine, /الاسم/);
  assert.match(arLine, /المالك/);
  assert.equal(coinMessage("ar", "yourCoinTitle"), "عملتك");
  assert.equal(coinMessage("ar", "approve"), "موافقة");
  assert.equal(coinMessage("ar", "checkAgain"), "تحقّق مرة أخرى");
});

test("step visibility, Settings values, emptied-field Skip preservation, and scoped pending attempt storage", async () => {
  assert.equal(offersCoinStep({ coin: null, skipped: false }), false);
  assert.equal(offersCoinStep({ coin: baseCoinView({ available: false }), skipped: false }), false);
  assert.equal(offersCoinStep({ coin: baseCoinView({ status: "live" }), skipped: false }), false);
  assert.equal(offersCoinStep({ coin: baseCoinView(), skipped: false }), true);
  assert.equal(offersCoinStep({ coin: baseCoinView(), skipped: true }), false);
  assert.equal(offersCoinStep({ coin: baseCoinView(), skipped: false, returned: true }), false);
  assert.equal(
    offersCoinStep({ coin: baseCoinView({ status: "not-finished" }), skipped: false, returned: true }),
    true,
  );
  assert.equal(
    opensCoinFirst({ coin: baseCoinView({ stepSkipped: true }), skipped: true, hasPendingAttempt: true }),
    false,
  );
  assert.equal(
    opensCoinFirst({ coin: baseCoinView(), skipped: false, hasPendingAttempt: true }),
    false,
  );
  assert.equal(resumesAtFunding(baseCoinView(), false), false);
  assert.equal(
    resumesAtFunding(
      baseCoinView({
        status: "not-finished",
        draft: { name: "Harbor", symbol: "HARBOR", picture: "", dollars: 50, perDay: 1000, streak: true },
      }),
      false,
    ),
    true,
  );
  assert.equal(resumesAtFunding(baseCoinView(), true), true);

  assert.deepEqual(coinSettingsValue(baseCoinView(), "en"), { text: "Not set up" });
  assert.deepEqual(coinSettingsValue(baseCoinView({ status: "not-finished" }), "en"), { text: "Not finished" });
  assert.deepEqual(coinSettingsValue(baseCoinView({ status: "not-finished" }), "en", true), { text: "Checking" });
  assert.deepEqual(coinSettingsValue(baseCoinView({ status: "not-finished" }), "ar", true), { text: "جارٍ التحقّق" });
  assert.deepEqual(coinSettingsValue(baseCoinView({ status: "live" }), "en"), { text: "Live" });
  assert.deepEqual(coinSettingsValue(baseCoinView({ available: false }), "en"), {
    text: "Needs attention",
    warning: true,
  });
  assert.deepEqual(coinSettingsValue(baseCoinView({ status: "live" }), "ar"), { text: "نشطة" });

  // Emptied fields after a saved draft MUST stay empty when restored via skippedInput.
  const pictureHash = "a".repeat(64);
  assert.equal(coinPictureUrl(pictureHash), `/api/web2/coin-picture/${pictureHash}`);
  const restoredCleared = coinFormFromView(
    baseCoinView({
      status: "not-finished",
      draft: {
        name: "Harbor Lights",
        symbol: "HARBOR",
        picture: pictureHash,
        dollars: 50,
        perDay: 1000,
        streak: true,
      },
      skippedInput: {
        name: "",
        symbol: "",
        pictureHash: "",
        dollars: "$25",
        perDay: "500",
        streak: false,
      },
    }),
    "Fallback Name",
  );
  assert.equal(restoredCleared.name, "");
  assert.equal(restoredCleared.symbol, "");
  assert.equal(restoredCleared.picture, "");
  assert.equal(restoredCleared.pictureSrc, undefined);
  assert.equal(restoredCleared.dollars, "$25");
  assert.equal(restoredCleared.perDay, "500");
  assert.equal(restoredCleared.streak, false);

  // Exact comparison catches 50M -> 49.8M, $0.60 -> $0.64, unknown fees, and any draft mismatch.
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 50_000_000,
      shownFee: 0.6,
      preparedFee: 0.6,
      shownName: "Harbor Lights",
      preparedName: "Harbor Lights",
      shownSymbol: "HARBOR",
      preparedSymbol: "HARBOR",
      shownPicture: pictureHash,
      preparedPicture: pictureHash,
      shownDollars: 50,
      preparedDollars: 50,
    }),
    false,
  );
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 49_800_000,
      shownFee: 0.6,
      preparedFee: 0.6,
    }),
    true,
  );
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 50_000_000,
      shownFee: 0.6,
      preparedFee: 0.64,
    }),
    true,
  );
  // Exact fee unit comparison catches $0.600 -> $0.604 even though both format to $0.60.
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 50_000_000,
      shownFee: 0.6,
      preparedFee: 0.604,
    }),
    true,
  );
  // Arabic coin label explicitly isolates LTR direction on $SYMBOL so $ stays in front.
  assert.equal(
    formatCoinLabel("Harbor Lights", "HARBOR", "en"),
    "Harbor Lights · $HARBOR",
  );
  assert.equal(
    formatCoinLabel("أضواء الميناء", "HARBOR", "ar"),
    "\u2068أضواء الميناء\u2069 · \u2066$HARBOR\u2069",
  );
  // Shared browser lock requires Web Locks API (never silently falls back per window).
  assert.equal(hasSharedBrowserLock({}), false);
  const noLock = await withCoinLaunchLock(
    { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
    async () => "never",
    {},
  );
  assert.deepEqual(noLock, { acquired: false, reason: "no-browser-lock" });

  // Pending attempt expiry rules: call-embedded deadline OR 5 min by chain block time.
  const basePending = {
    attempt: ATTEMPT_1,
    communityId: COMMUNITY_A,
    ownerAddress: OWNER_A,
    dollars: 50,
    coins: 50_000_000,
    symbol: "HARBOR",
    preparedChainTime: 1_700_000_000,
  };
  assert.deepEqual(evaluatePendingCoinExpiry(basePending, null), { expired: false });
  assert.deepEqual(
    evaluatePendingCoinExpiry(basePending, 1_700_000_000 + COIN_PENDING_NO_DEADLINE_WAIT_SECONDS - 1),
    { expired: false },
  );
  assert.deepEqual(
    evaluatePendingCoinExpiry(basePending, 1_700_000_000 + COIN_PENDING_NO_DEADLINE_WAIT_SECONDS),
    { expired: true, mayStillGoThrough: true },
  );
  assert.deepEqual(
    evaluatePendingCoinExpiry(
      { ...basePending, preparedChainTime: undefined },
      1_700_000_500,
    ),
    { expired: false, anchorChainTime: 1_700_000_500 },
  );
  const withDeadline = { ...basePending, callDeadline: 1_700_000_120 };
  assert.deepEqual(evaluatePendingCoinExpiry(withDeadline, 1_700_000_120), {
    expired: false,
  });
  assert.deepEqual(evaluatePendingCoinExpiry(withDeadline, 1_700_000_121), {
    expired: true,
    mayStillGoThrough: false,
  });
  const routerDeadlineAbi = parseAbi([
    "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])",
  ]);
  const deadlineCallData = encodeFunctionData({
    abi: routerDeadlineAbi,
    functionName: "multicall",
    args: [1_700_000_120n, []],
  });
  assert.equal(
    extractCoinCallDeadline([
      { to: TEST_STARTER_ADDR, value: "0", data: deadlineCallData },
    ]),
    1_700_000_120,
  );
  assert.equal(
    extractCoinCallDeadline([{ to: TEST_STARTER_ADDR, value: "0", data: "0x1234" }]),
    null,
  );
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 50_000_000,
      shownFee: 0.6,
      preparedFee: 0.6,
      shownName: "Harbor Lights",
      preparedName: "Other Coin",
    }),
    true,
  );
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 50_000_000,
      shownFee: 0.6,
      preparedFee: 0.6,
      shownDollars: 50,
      preparedDollars: 45,
    }),
    true,
  );
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 50_000_000,
      shownFee: 0.6,
      preparedFee: 0,
    }),
    true,
  );
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 50_000_000,
      shownFee: null,
      preparedFee: 0.6,
    }),
    true,
  );

  // Pending attempt storage is strictly scoped per (communityId, ownerAddress).
  const storage = memoryStorage();
  retainPendingCoinAttempt(
    {
      attempt: ATTEMPT_1,
      communityId: COMMUNITY_A,
      ownerAddress: OWNER_A,
      dollars: 50,
      coins: 50_000_000,
      symbol: "HARBOR",
    },
    storage,
  );
  assert.equal(
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, storage)?.attempt,
    ATTEMPT_1,
  );
  assert.equal(
    loadPendingCoinAttempt({ communityId: COMMUNITY_B, ownerAddress: OWNER_A }, storage),
    null,
  );
  assert.equal(
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_B }, storage),
    null,
  );
  clearPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, storage);
  assert.equal(
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, storage),
    null,
  );

  // Local plain-skip mirror is scoped per communityId.
  retainLocalCoinSkipped(COMMUNITY_A, storage);
  assert.equal(loadLocalCoinSkipped(COMMUNITY_A, storage), true);
  assert.equal(loadLocalCoinSkipped(COMMUNITY_B, storage), false);
  clearLocalCoinSkipped(COMMUNITY_A, storage);
  assert.equal(loadLocalCoinSkipped(COMMUNITY_A, storage), false);
});

test("pollCoinLaunchConfirmation retries transient transport/service errors and launch_time_missing before returning unconfirmed", async () => {
  let now = 0;
  let calls = 0;
  const liveCoin = {
    address: ("0x" + "12".repeat(20)) as Address,
    rewards: ("0x" + "34".repeat(20)) as Address,
    starter: TEST_STARTER_ADDR,
    owner: OWNER_A,
    name: "Harbor",
    symbol: "HARBOR",
    pictureHash: "",
    dollars: 50,
    perDay: 1000,
    streakEnabled: true,
    dailyMin: 1,
    dailyMax: 1_000_000,
    leastSwap: 1,
    coins: 50_000_000,
    launchedAt: 1700000000,
  };
  const recovered = await pollCoinLaunchConfirmation({
    confirmLaunch: async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error("coin_unavailable"), { code: "coin_unavailable" });
      if (calls === 2) throw Object.assign(new Error("coin_stopping"), { code: "coin_stopping" });
      if (calls === 3) throw new Error("fetch failed"); // transport error without .code
      if (calls === 4) throw Object.assign(new Error("launch_time_missing"), { code: "launch_time_missing" });
      return { live: true, coin: liveCoin };
    },
    isStillOpen: () => true,
    nowMs: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    pollMs: 1000,
    timeoutMs: 10_000,
  });
  assert.equal(recovered.status, "live");
  assert.equal(calls, 5);

  // Timeout on error returns unconfirmed; clean { live: false } returns not-found.
  now = 0;
  const timedOut = await pollCoinLaunchConfirmation({
    confirmLaunch: async () => {
      throw Object.assign(new Error("coin_unavailable"), { code: "coin_unavailable" });
    },
    isStillOpen: () => true,
    nowMs: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    pollMs: 1000,
    timeoutMs: 3000,
  });
  assert.equal(timedOut.status, "unconfirmed");
  assert.equal(timedOut.code, "coin_unavailable");

  now = 0;
  const cleanNotFound = await pollCoinLaunchConfirmation({
    confirmLaunch: async () => ({ live: false, coin: null }),
    isStillOpen: () => true,
    nowMs: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    pollMs: 1000,
    timeoutMs: 2000,
  });
  assert.equal(cleanNotFound.status, "not-found");

  // Explicit Check again (`stopOnCleanNotFound: true`) exits immediately on a
  // clean `{ live: false }` answer without waiting out the timeout window.
  let immediateCalls = 0;
  now = 0;
  const immediateNotFound = await pollCoinLaunchConfirmation({
    confirmLaunch: async () => {
      immediateCalls++;
      return { live: false, coin: null };
    },
    isStillOpen: () => true,
    stopOnCleanNotFound: true,
    nowMs: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    pollMs: 1000,
    timeoutMs: 5000,
  });
  assert.equal(immediateNotFound.status, "not-found");
  assert.equal(immediateCalls, 1);
  assert.equal(now, 0);
});

test("runCoinLaunchApproval against real service + delayed single-launch chain: unconfirmed lost answers, second-window lock, fee changes, unknown fee, and external SQLite attempt verification", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "wizard-coin-unit-")));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const chain = new TestCoinChain();
  chain.delayMs = 5;
  chain.setOwnerDollars(OWNER_A, 100);
  let storageHandle: CoinStorageHandle | null = null;
  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_A,
    clock: () => chain.clock,
    resolveOwner: () => OWNER_A,
    async getExistingStorage() {
      if (storageHandle) return storageHandle;
      storageHandle = await openExistingCoinStorage({
        wizardDirectory: dir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_A,
      });
      return storageHandle;
    },
    async ensureStorage() {
      if (storageHandle) return storageHandle;
      storageHandle = await ensureCoinStorage({
        wizardDirectory: dir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_A,
      });
      return storageHandle;
    },
    openProgram(storage, hooks) {
      chain.onChainSigner = storage.signerAddress;
      return createCoinProgramAdapter(storage, {
        net: networks.test,
        chain: chain.asChain(),
        beforeSend: hooks.beforeSend,
      });
    },
    estimateWithoutStorage: (dollars, perDay, streak) =>
      createCoinEstimator(networks.test, chain.asChain())(dollars, perDay, streak),
  });
  t.after(() => service.close());

  // Real days.ts estimate: 50M coins at 1,000/day with streaks ON = 190 days.
  const est = await service.owner.estimate({
    dollars: 50,
    perDay: 1000,
    streak: true,
  });
  assert.equal(est.coins, 50_000_000);
  assert.equal(est.days, 190);

  const coinSetup = createWeb2CoinSetup(service.owner, {
    readAttemptPicture: readStoredCoinAttemptPicture(dir),
    readChainTime: async () => chain.time(),
  });
  const sharedLock = createTestLock();
  const initialWish = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: "",
    dollars: 50,
    perDay: 1000,
    streak: true,
  };
  const prepareViaSetup = async (w: typeof initialWish) => {
    const out = await coinSetup.act(
      "coin-prepare-launch",
      { wish: w },
      { owner: OWNER_A, communityId: COMMUNITY_A },
    );
    assert(out.action === "coin-prepare-launch");
    return out.prepared;
  };
  const confirmViaSetup = async () => {
    const out = await coinSetup.act(
      "coin-confirm-launch",
      {},
      { owner: OWNER_A, communityId: COMMUNITY_A },
    );
    assert(out.action === "coin-confirm-launch");
    return out.confirmed;
  };

  // 0. Without a browser-wide Web Lock, approval is refused before touching the server or wallet.
  let noLockPrepares = 0;
  const noBrowserLock = await runCoinLaunchApproval({
    wallet: {
      canOpenDeposit: false,
      ready: true,
      approveLaunch: async () => ({ status: "approved" }),
    },
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish: initialWish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    acquireLock: (fn) =>
      withCoinLaunchLock(
        { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
        fn,
        {},
      ),
    isStillOpen: () => true,
    prepareLaunch: async (w) => {
      noLockPrepares++;
      return prepareViaSetup(w);
    },
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(noBrowserLock.status, "browser-unsupported");
  assert.equal(noLockPrepares, 0);
  await assert.rejects(() => lstat(coinRootPath(dir)), /ENOENT/);

  // 1. Installed-site UNREADY wallet refuses payment and creates zero files on disk.
  let notReadyPrepares = 0;
  const notReady = await runCoinLaunchApproval({
    wallet: UNREADY_COIN_LAUNCH_WALLET,
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish: initialWish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: async (w) => {
      notReadyPrepares++;
      return prepareViaSetup(w);
    },
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(notReady.status, "not-ready");
  assert.equal(notReadyPrepares, 0);
  await assert.rejects(() => lstat(coinRootPath(dir)), /ENOENT/);

  const keptDraft = await service.owner.keep({
    draft: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: jpeg,
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  const storedPicHash = keptDraft.draft.picture;
  const wish = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: storedPicHash,
    dollars: 50,
    perDay: 1000,
    streak: true,
  };

  // 2. Fee rising from $0.600 to $0.604 (sub-cent drift!) stops before wallet handoff.
  chain.feeDollars = 0.604;
  let walletCalls = 0;
  const walletDouble = (
    behavior: (req: Parameters<CoinLaunchWallet["approveLaunch"]>[0]) => ReturnType<CoinLaunchWallet["approveLaunch"]>,
  ): CoinLaunchWallet => ({
    canOpenDeposit: false,
    ready: true,
    approveLaunch(req) {
      walletCalls++;
      return behavior(req);
    },
  });
  const subCentFeeChanged = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(subCentFeeChanged.status, "price-changed");
  if (subCentFeeChanged.status === "price-changed") {
    assert.equal(subCentFeeChanged.fee, 0.604);
  }
  assert.equal(walletCalls, 0);

  chain.feeDollars = 0.64;
  const feeChanged = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(feeChanged.status, "price-changed");
  if (feeChanged.status === "price-changed") {
    assert.equal(feeChanged.fee, 0.64);
  }
  assert.equal(walletCalls, 0);

  // 3. Unknown fee from failed fee lookup inside prepareLaunch blocks wallet handoff.
  chain.feeLookupFails = true;
  const unknownFee = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(unknownFee.status, "terms-unknown");
  assert.equal(walletCalls, 0);
  chain.feeLookupFails = false;

  // 3b. Exact 6-field verification: 50M -> 49.8M stops before wallet opens;
  // omitted picture fails closed (never echoed from request); mismatched dollars/picture returns draft-mismatch.
  chain.coinsPerDollar = 996_000; // 50 * 996,000 = 49,800,000
  const slightCoinShift = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(slightCoinShift.status, "price-changed");
  assert.equal(walletCalls, 0);
  chain.coinsPerDollar = 1_000_000;

  // Omitting picture on prepared (no stored attempt hash) fails closed.
  const noStoredPictureSetup = createWeb2CoinSetup(service.owner);
  await assert.rejects(
    () =>
      noStoredPictureSetup.act(
        "coin-prepare-launch",
        { wish },
        { owner: OWNER_A, communityId: COMMUNITY_A },
      ),
    (err: { code?: string; status?: number }) =>
      err.code === "coin_draft_mismatch" && err.status === 409,
  );
  const missingPictureInBrowser = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: (w) => service.owner.prepareLaunch({ wish: w }),
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(missingPictureInBrowser.status, "terms-unknown");
  assert.equal(walletCalls, 0);

  const draftMismatch = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: async (w) => ({
      ...(await prepareViaSetup(w)),
      dollars: 49,
    }),
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(draftMismatch.status, "draft-mismatch");
  assert.equal(walletCalls, 0);

  // 3c. Closed-page guard (restored): leaving the approval page while
  // prepareLaunch is in flight stops before opening wallet or persisting attempt.
  let pageOpen = true;
  const closedStore = memoryStorage();
  const closedResult = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => pageOpen,
    prepareLaunch: async (w) => {
      const prepared = await prepareViaSetup(w);
      pageOpen = false;
      return prepared;
    },
    confirmLaunch: confirmViaSetup,
    onAttemptPrepared: (a) => retainPendingCoinAttempt(a, closedStore),
  });
  assert.equal(closedResult.status, "left");
  assert.equal(walletCalls, 0);
  assert.equal(
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, closedStore),
    null,
  );

  // 3d. Unwritable storage refuses to open the wallet so no payment goes untracked.
  const brokenStorage: KeyValueStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {},
  };
  const storageBlocked = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
    onAttemptPrepared: (a) => retainPendingCoinAttempt(a, brokenStorage),
  });
  assert.equal(storageBlocked.status, "unavailable");
  if (storageBlocked.status === "unavailable") {
    assert.equal(storageBlocked.code, "storage_unavailable");
  }
  assert.equal(walletCalls, 0);

  // 3e. Clear refusal in the wallet ends the attempt at once even if
  // confirmLaunch transiently fails, AND even when the page was already left.
  const cancelStore = memoryStorage();
  let confirmShouldFail = false;
  const cancelledOutcome = await runCoinLaunchApproval({
    wallet: walletDouble(async () => {
      confirmShouldFail = true;
      return { status: "cancelled" };
    }),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: async () => {
      if (confirmShouldFail) {
        throw Object.assign(new Error("coin_unavailable"), { code: "coin_unavailable" });
      }
      return confirmViaSetup();
    },
    onAttemptPrepared: (a) => retainPendingCoinAttempt(a, cancelStore),
    readPendingAttempt: () =>
      loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, cancelStore),
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
        cancelStore,
      ),
  });
  assert.equal(cancelledOutcome.status, "not-approved");
  assert.equal(
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, cancelStore),
    null,
  );
  assert.equal(walletCalls, 1);

  // Clear refusal after the owner leaves the page still clears the pending attempt.
  let leftDuringWallet = true;
  const leftCancelStore = memoryStorage();
  const leftCancelOutcome = await runCoinLaunchApproval({
    wallet: walletDouble(async () => {
      leftDuringWallet = false;
      return { status: "cancelled" };
    }),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => leftDuringWallet,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
    onAttemptPrepared: (a) => retainPendingCoinAttempt(a, leftCancelStore),
    readPendingAttempt: () =>
      loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, leftCancelStore),
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
        leftCancelStore,
      ),
  });
  assert.equal(leftCancelOutcome.status, "left");
  assert.equal(
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, leftCancelStore),
    null,
  );
  assert.equal(walletCalls, 2);

  // 3e-bis. Wallet that never answers: browser lock is given back after
  // walletTimeoutMs while the attempt stays "being checked"; a late clear
  // refusal still clears it.
  const hangStore = memoryStorage();
  let resolveHungWallet!: (res: { status: "cancelled" }) => void;
  const hungOutcome = await runCoinLaunchApproval({
    wallet: walletDouble(
      () =>
        new Promise<{ status: "cancelled" }>((resolve) => {
          resolveHungWallet = resolve;
        }),
    ),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    walletTimeoutMs: 40,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
    onAttemptPrepared: (a) => retainPendingCoinAttempt(a, hangStore),
    readPendingAttempt: () =>
      loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, hangStore),
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
        hangStore,
      ),
  });
  assert.equal(hungOutcome.status, "unconfirmed");
  if (hungOutcome.status === "unconfirmed") {
    assert.equal(hungOutcome.code, "wallet_timeout");
  }
  assert.ok(
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, hangStore),
    "attempt must stay pending after wallet timeout",
  );
  // Confirm the shared browser lock was given back!
  const reacquired = await sharedLock(async () => "free");
  assert.deepEqual(reacquired, { acquired: true, value: "free" });
  // Late clear refusal from the slow wallet still clears the retained attempt.
  resolveHungWallet({ status: "cancelled" });
  const lateDeadline = Date.now() + 1000;
  while (
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, hangStore) !==
      null &&
    Date.now() < lateDeadline
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(
    loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, hangStore),
    null,
  );
  assert.equal(walletCalls, 3);

  // 3f. Two concurrent windows BEFORE execution: shared browser lock admits
  // only Window 1; Window 2 returns unconfirmed immediately with 0 prepares
  // and 0 wallet opens.
  let releaseWindow1Prepare!: () => void;
  let window1InPrepare!: () => void;
  const window1Entered = new Promise<void>((r) => {
    window1InPrepare = r;
  });
  const window1Hold = new Promise<void>((r) => {
    releaseWindow1Prepare = r;
  });
  let window2Prepares = 0;
  const concurrentStore = memoryStorage();
  const win1Promise = runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "cancelled" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: async (w) => {
      window1InPrepare();
      await window1Hold;
      return prepareViaSetup(w);
    },
    confirmLaunch: confirmViaSetup,
    onAttemptPrepared: (a) => retainPendingCoinAttempt(a, concurrentStore),
    readPendingAttempt: () =>
      loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, concurrentStore),
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
        concurrentStore,
      ),
  });
  await window1Entered;
  const win2Result = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: async (w) => {
      window2Prepares++;
      return prepareViaSetup(w);
    },
    confirmLaunch: confirmViaSetup,
  });
  assert.equal(win2Result.status, "unconfirmed");
  assert.equal(window2Prepares, 0);
  releaseWindow1Prepare();
  const win1Result = await win1Promise;
  assert.equal(win1Result.status, "not-approved");
  assert.equal(walletCalls, 4);

  // 4. Lost wallet answer after prepareLaunch persists the attempt in SQLite
  // (verified externally via node:sqlite), enters unconfirmed (never failed!),
  // records preparedChainTime, and keeps the scoped pending attempt so a second
  // window cannot approve again.
  const sharedStorage = memoryStorage();
  let sqliteAttemptSeenBeforeWallet: string | null = null;
  let clockMs = 0;
  const lostOutcome = await runCoinLaunchApproval({
    wallet: walletDouble(async (req) => {
      // Read the persisted attempt from outside the service BEFORE signing.
      const ro = new DatabaseSync(coinDbPath(dir, "test"), { readOnly: true });
      try {
        const row = ro
          .prepare("select attempt, data from attempts where attempt = ?")
          .get(req.attempt) as { attempt?: string; data?: string } | undefined;
        sqliteAttemptSeenBeforeWallet = row?.attempt ?? null;
        if (row?.data) {
          const parsed = JSON.parse(row.data) as {
            owner?: string;
            symbol?: string;
            dollars?: number;
          };
          assert.equal(parsed.owner?.toLowerCase(), OWNER_A.toLowerCase());
          assert.equal(parsed.symbol, "HARBOR");
          assert.equal(parsed.dollars, 50);
        }
      } finally {
        ro.close();
      }
      // Verify real CoinStarter.start calldata targets OWNER_A + COMMUNITY_A.
      verifyPreparedLaunchIdentity(
        {
          network: req.network,
          chainId: req.chainId,
          owner: req.ownerAddress,
          communityId: COMMUNITY_A,
          starter: req.starter,
          attempt: req.attempt,
          coins: req.coins,
          days: 190,
          dollars: req.dollars,
          fee: req.fee,
          calls: [...req.calls],
        },
        { owner: OWNER_A, communityId: COMMUNITY_A },
      );
      // Simulate tx submitted on chain with indexing lag, while popup answer is lost.
      await chain.executeLaunchCalls(req.calls, OWNER_A);
      chain.launchTimeMissingRemaining = 10;
      return { status: "failed", code: "popup_closed" };
    }),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
    onAttemptPrepared: (a) => retainPendingCoinAttempt(a, sharedStorage),
    readPendingAttempt: () =>
      loadPendingCoinAttempt({ communityId: COMMUNITY_A, ownerAddress: OWNER_A }, sharedStorage),
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
        sharedStorage,
      ),
    nowMs: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
    },
    confirmPollMs: 1000,
    lostAnswerTimeoutMs: 2000,
  });
  assert.ok(sqliteAttemptSeenBeforeWallet, "attempt must be persisted in coin.sqlite before wallet opens");
  assert.equal(lostOutcome.status, "unconfirmed");
  const retained = loadPendingCoinAttempt(
    { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
    sharedStorage,
  );
  assert.equal(retained?.attempt, sqliteAttemptSeenBeforeWallet);
  assert.equal(retained?.preparedChainTime, chain.clock);

  // 5. A second window seeing the retained attempt refuses to prepare or approve again.
  let prepareCallsSecondWindow = 0;
  clockMs = 0;
  const secondWindow = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    existingPendingAttempt: retained,
    isStillOpen: () => true,
    prepareLaunch: async (w) => {
      prepareCallsSecondWindow++;
      return prepareViaSetup(w);
    },
    confirmLaunch: confirmViaSetup,
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
        sharedStorage,
      ),
    nowMs: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
    },
    confirmPollMs: 1000,
    lostAnswerTimeoutMs: 1000,
  });
  assert.equal(secondWindow.status, "unconfirmed");
  assert.equal(prepareCallsSecondWindow, 0);
  assert.equal(walletCalls, 5);

  // 6. Once Started event finishes indexing, confirmLaunch settles to live and
  // clears the retained pending attempt with exactly one chain launch total.
  chain.launchTimeMissingRemaining = 0;
  const settled = await runCoinLaunchApproval({
    wallet: walletDouble(async () => ({ status: "approved" })),
    ownerAddress: OWNER_A,
    communityId: COMMUNITY_A,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.64,
    acquireLock: sharedLock,
    existingPendingAttempt: retained,
    isStillOpen: () => true,
    prepareLaunch: prepareViaSetup,
    confirmLaunch: confirmViaSetup,
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
        sharedStorage,
      ),
  });
  assert.equal(settled.status, "live");
  assert.equal(chain.executedLaunchCount, 1);
  assert.equal(
    loadPendingCoinAttempt(
      { communityId: COMMUNITY_A, ownerAddress: OWNER_A },
      sharedStorage,
    ),
    null,
  );
});

test("server coin adapter validates payloads strictly, bounds silent reads to timeout, and serves real stored JPEGs", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "wizard-coin-http-")));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const chain = new TestCoinChain();
  chain.setOwnerDollars(OWNER_A, 100);
  let storageHandle: CoinStorageHandle | null = null;
  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_A,
    clock: () => chain.clock,
    resolveOwner: () => OWNER_A,
    async getExistingStorage() {
      if (storageHandle) return storageHandle;
      storageHandle = await openExistingCoinStorage({
        wizardDirectory: dir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_A,
      });
      return storageHandle;
    },
    async ensureStorage() {
      if (storageHandle) return storageHandle;
      storageHandle = await ensureCoinStorage({
        wizardDirectory: dir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_A,
      });
      return storageHandle;
    },
    openProgram(storage, hooks) {
      chain.onChainSigner = storage.signerAddress;
      return createCoinProgramAdapter(storage, {
        net: networks.test,
        chain: chain.asChain(),
        beforeSend: hooks.beforeSend,
      });
    },
    estimateWithoutStorage: (dollars, perDay, streak) =>
      createCoinEstimator(networks.test, chain.asChain())(dollars, perDay, streak),
  });
  t.after(() => service.close());

  // Bounded readSafe degrades cleanly when port.read() hangs forever.
  const hangingSetup = createWeb2CoinSetup(
    {
      ...service.owner,
      read: () => new Promise<Web2CoinView>(() => {}),
    },
    { readTimeoutMs: 50 },
  );
  const started = Date.now();
  const degraded = await hangingSetup.readSafe();
  assert.ok(Date.now() - started < 1000);
  assert.equal(degraded?.available, false);
  assert.equal(degraded?.error, "coin_unavailable");

  // Strict payload validation rejects browser-supplied owner/communityId.
  const coinSetup = createWeb2CoinSetup(service.owner);
  await assert.rejects(
    () =>
      coinSetup.act("coin-funds", {
        dollars: 50,
        what: "launch",
        owner: OWNER_B,
      }),
    (err: { code?: string; status?: number }) =>
      err.code === "invalid_fields" && err.status === 400,
  );
  await assert.rejects(
    () => coinSetup.act("coin-funds", { dollars: 50, what: "add" }),
    (err: { code?: string; status?: number }) =>
      err.code === "invalid_json" && err.status === 400,
  );
  await assert.rejects(
    () =>
      coinSetup.act("coin-prepare-launch", {
        wish: {
          name: "Harbor",
          symbol: "HARBOR",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
        owner: OWNER_B,
      }),
    (err: { code?: string; status?: number }) =>
      err.code === "invalid_fields" && err.status === 400,
  );

  // Store real JPEG via coin-keep and verify GET /api/web2/coin-picture/<hash>
  // reads it back through the real service.owner.readPicture.
  const kept = await coinSetup.act("coin-keep", {
    draft: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: jpeg,
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  assert(kept.action === "coin-keep");
  const storedHash = kept.keep.draft.picture;
  assert.match(storedHash, /^[0-9a-f]{64}$/);

  let authorizedReads = 0;
  const web2 = {
    snapshot: () => ({ phase: "running" }) as unknown as Web2WizardView,
    triggerCoinUpkeepRefresh: () => {},
    readCoinPicture: (hash: string) => coinSetup.readPicture(hash),
    send: async () => ({}) as unknown as Web2ActionView,
    settled: async () => {},
  } as unknown as Web2Setup;

  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    {
      web2,
      authorizeWeb2: async (_req, mode) => {
        if (mode === "read") authorizedReads++;
      },
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  const hit = await fetch(`${origin}/api/web2/coin-picture/${storedHash}`);
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("content-type"), "image/jpeg");
  assert.equal(hit.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    hit.headers.get("cache-control"),
    "private, max-age=31536000, immutable",
  );
  const body = new Uint8Array(await hit.arrayBuffer());
  assert.equal(createHash("sha256").update(body).digest("hex"), storedHash);
  assert.equal(authorizedReads, 1);

  const missing = await fetch(`${origin}/api/web2/coin-picture/${"f".repeat(64)}`);
  assert.equal(missing.status, 404);
});
