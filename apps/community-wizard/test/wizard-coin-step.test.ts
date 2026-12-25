// Behavioral tests for community coin setup decisions, English/Arabic copy,
// CoinLaunchWallet coordination (attempt saved before wallet opens, closed
// sheet abort, price-changed second press, launch_time_missing retry, chain
// check before asking again, installed-site unready refusal), and the Wizard
// HTTP layer (coin-picture serving, non-collision with busy, safe error codes).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address, Hex } from "viem";
import { CommunityError } from "../../../packages/community/common.ts";
import type {
  LiveCoinSummary,
  Web2CoinView,
} from "../../../deploy/linux/community-coin-port.ts";
import { createWizardServer } from "../server/http.ts";
import {
  createWeb2CoinSetup,
  type Web2CoinOwnerPort,
  type Web2CoinPrepareLaunchResult,
} from "../server/web2-coin-setup.ts";
import type { Web2Setup, Web2WizardView } from "../server/web2-setup.ts";
import {
  coinMessage,
  coinNetworkLabel,
  formatCoinDuration,
  formatCoinEstimateHeadline,
  formatCoinFee,
  formatCoinMillions,
  formatCoinUsd,
} from "../src/setup/coin-locale.ts";
import {
  clearPendingCoinAttempt,
  coinApprovalCount,
  coinBonusAmounts,
  coinFormFromView,
  coinPictureUrl,
  coinSettingsValue,
  hasLaunchPriceChanged,
  loadPendingCoinAttempt,
  offersCoinStep,
  opensCoinFirst,
  parseCoinDollars,
  parseCoinPerDay,
  resumesAtFunding,
  retainPendingCoinAttempt,
  suggestCoinSymbol,
  validateCoinIdentity,
  validateCoinRewards,
} from "../src/setup/coin-step.ts";
import { isWeb2SessionEnded } from "../src/setup/setup-failure.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";
import {
  runCoinLaunchApproval,
  UNREADY_COIN_LAUNCH_WALLET,
  type CoinLaunchApprovalRequest,
  type CoinLaunchWallet,
} from "../src/web2-coin-wallet.ts";

const OWNER = "0x4444444444444444444444444444444444444444" as Address;
const STARTER = "0x85a24c57519ff931c7e3704d625b80db26ef2383" as Address;
const COIN_ADDR = "0xcccccccccccccccccccccccccccccccccccccccc" as Address;
const REWARDS_ADDR = "0xdddddddddddddddddddddddddddddddddddddddd" as Address;
const ATTEMPT_1 = ("0x" + "11".repeat(32)) as Hex;
const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
const PIC_HASH = "a".repeat(64);

function makeCoinView(part: Partial<Web2CoinView> = {}): Web2CoinView {
  return {
    available: true,
    network: "test",
    chainId: 6343,
    status: "not-set-up",
    stepSkipped: false,
    signerAddress: null,
    ownerAddress: null,
    draft: null,
    skippedInput: null,
    coin: null,
    deliveryPaused: false,
    lastDelivery: null,
    ...part,
  };
}

function makeLiveCoin(part: Partial<LiveCoinSummary> = {}): LiveCoinSummary {
  return {
    address: COIN_ADDR,
    rewards: REWARDS_ADDR,
    starter: STARTER,
    owner: OWNER,
    name: "Harbor Lights",
    symbol: "HARBOR",
    pictureHash: PIC_HASH,
    dollars: 50,
    perDay: 1000,
    streakEnabled: true,
    dailyMin: 1000,
    dailyMax: 2000,
    leastSwap: 10_000,
    coins: 50_000_000,
    launchedAt: 1_793_552_500,
    ...part,
  };
}

function makePrepared(
  part: Partial<Web2CoinPrepareLaunchResult> = {},
): Web2CoinPrepareLaunchResult {
  return {
    network: "test",
    chainId: 6343,
    starter: STARTER,
    attempt: ATTEMPT_1,
    coins: 50_000_000,
    days: 185,
    dollars: 50,
    fee: 0.6,
    calls: [{ to: STARTER, value: "1000000000000000", data: "0x1234" }],
    ...part,
  };
}

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

test("coin setup validation, formatting, and English/Arabic copy cover all states", () => {
  assert.equal(suggestCoinSymbol("Harbor Lights"), "HARBOR");
  assert.equal(suggestCoinSymbol("A Club"), "ACLUB");
  assert.equal(suggestCoinSymbol("أهلاً"), "");

  assert.equal(parseCoinDollars("$50"), 50);
  assert.equal(parseCoinDollars("1,250.50"), 1250.5);
  assert.equal(parseCoinDollars("$0"), null);
  assert.equal(parseCoinDollars("50.123"), null);
  assert.equal(parseCoinDollars("10001"), null);

  assert.equal(parseCoinPerDay("1,000"), 1000);
  assert.equal(parseCoinPerDay("0"), null);
  assert.equal(parseCoinPerDay("1000.5"), null);
  assert.equal(parseCoinPerDay("1000001"), null);

  assert.deepEqual(validateCoinIdentity({ name: "", symbol: "H" }), {
    nameError: "empty",
    symbolError: "invalid",
  });
  assert.deepEqual(
    validateCoinIdentity({ name: "x".repeat(41), symbol: "HARBOR" }),
    { nameError: "long" },
  );
  assert.deepEqual(
    validateCoinIdentity({ name: "Harbor Lights", symbol: "harbor1" }),
    {},
  );
  assert.equal(validateCoinRewards({ dollars: "$0", perDay: "1,000" }), "amount");
  assert.equal(validateCoinRewards({ dollars: "$50", perDay: "0" }), "perDay");
  assert.equal(validateCoinRewards({ dollars: "$50", perDay: "1,000" }), undefined);
  assert.deepEqual(coinBonusAmounts(1000), { day7: 5000, day30: 20_000 });
  assert.deepEqual(coinBonusAmounts(250), { day7: 1250, day30: 5000 });

  assert.equal(formatCoinUsd(50), "$50.00");
  assert.equal(formatCoinFee(0.004, "en"), "Less than $0.01");
  assert.equal(formatCoinFee(0.6, "en"), "About $0.60");
  assert.equal(formatCoinFee(0.004, "ar"), "أقل من \u2068$0.01\u2069");
  assert.equal(formatCoinMillions(50_000_000, "en"), "50 million");
  assert.equal(formatCoinMillions(1_500_000, "en"), "1.5 million");
  assert.equal(formatCoinMillions(48_000, "en"), "48,000");
  assert.equal(
    formatCoinEstimateHeadline(50_000_000, "harbor", "en"),
    "50 million $HARBOR",
  );
  assert.equal(
    formatCoinDuration(185, "en"),
    "Lasts 100 daily members about 6 months",
  );
  assert.equal(formatCoinDuration(45, "en"), "Lasts 100 daily members 45 days");
  assert.equal(formatCoinDuration(1, "en"), "Lasts 100 daily members 1 day");
  assert.equal(coinNetworkLabel("test", "en"), "MegaETH testnet");
  assert.equal(coinNetworkLabel("test", "ar"), "شبكة MegaETH التجريبية");
  assert.equal(coinApprovalCount(true, "en"), "5 of 5");
  assert.equal(coinApprovalCount(false, "en"), "4 of 4");
  assert.equal(
    coinMessage("en", "errorNotReady"),
    "This step isn’t ready yet. Nothing can be paid.",
  );
  assert.equal(
    coinMessage("ar", "errorNotReady"),
    "هذه الخطوة غير جاهزة بعد. لم يُدفع شيء.",
  );
  assert.equal(coinPictureUrl(PIC_HASH), `/api/web2/coin-picture/${PIC_HASH}`);
  assert.equal(coinPictureUrl(""), undefined);
});

test("coin step visibility, Settings values, and draft hydration distinguish absent, degraded, skipped, unfinished, and live", () => {
  // Absent coin service: never offered.
  assert.equal(offersCoinStep({ coin: null, skipped: false }), false);
  // Degraded coin service: never blocks setup, Settings shows Needs attention.
  const degraded = makeCoinView({ available: false, error: "coin_key_missing" });
  assert.equal(offersCoinStep({ coin: degraded, skipped: false }), false);
  assert.deepEqual(coinSettingsValue(degraded, "en"), {
    text: "Needs attention",
    warning: true,
  });

  // Fresh setup: offered until skipped or live; not offered on returned site without draft.
  const fresh = makeCoinView();
  assert.equal(offersCoinStep({ coin: fresh, skipped: false }), true);
  assert.equal(offersCoinStep({ coin: fresh, skipped: true }), false);
  assert.equal(
    offersCoinStep({ coin: fresh, skipped: false, returned: true }),
    false,
  );
  assert.deepEqual(coinSettingsValue(fresh, "en"), { text: "Not set up" });
  assert.deepEqual(coinSettingsValue(fresh, "ar"), { text: "غير مُعدّة" });

  // Partial skipped input preserves what was entered without jumping straight to funding.
  const partialSkipped = makeCoinView({
    status: "not-finished",
    stepSkipped: true,
    skippedInput: { name: "Harbor Half", pictureHash: PIC_HASH },
  });
  assert.equal(
    opensCoinFirst({
      coin: partialSkipped,
      skipped: true,
      hasPendingAttempt: false,
    }),
    false,
  );
  assert.equal(resumesAtFunding(partialSkipped, false), false);
  assert.deepEqual(coinSettingsValue(partialSkipped, "en"), {
    text: "Not finished",
  });
  const hydratedPartial = coinFormFromView(partialSkipped, "Ignored Name");
  assert.equal(hydratedPartial.name, "Harbor Half");
  assert.equal(hydratedPartial.picture, PIC_HASH);
  assert.equal(hydratedPartial.pictureSrc, `/api/web2/coin-picture/${PIC_HASH}`);

  // Saved draft (skipped on Add money) resumes directly at funding check.
  const withDraft = makeCoinView({
    status: "not-finished",
    stepSkipped: true,
    draft: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: PIC_HASH,
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  assert.equal(resumesAtFunding(withDraft, false), true);
  assert.equal(
    opensCoinFirst({ coin: withDraft, skipped: true, hasPendingAttempt: true }),
    true,
  );

  const live = makeCoinView({ status: "live", coin: makeLiveCoin() });
  assert.equal(offersCoinStep({ coin: live, skipped: false }), false);
  assert.deepEqual(coinSettingsValue(live, "en"), { text: "Live" });
  assert.deepEqual(coinSettingsValue(live, "ar"), { text: "نشطة" });

  // Pending attempt storage stores only non-secret identifiers and round-trips cleanly.
  const store = memoryStorage();
  retainPendingCoinAttempt(
    {
      attempt: ATTEMPT_1,
      communityId: COMMUNITY_ID,
      dollars: 50,
      coins: 50_000_000,
      symbol: "HARBOR",
    },
    store,
  );
  assert.deepEqual(loadPendingCoinAttempt(store), {
    attempt: ATTEMPT_1,
    communityId: COMMUNITY_ID,
    dollars: 50,
    coins: 50_000_000,
    symbol: "HARBOR",
  });
  clearPendingCoinAttempt(store);
  assert.equal(loadPendingCoinAttempt(store), null);
});

test("installed-site CoinLaunchWallet refuses payment with not-ready and never creates an attempt", async () => {
  let prepareCalls = 0;
  let confirmCalls = 0;
  const result = await runCoinLaunchApproval({
    wallet: UNREADY_COIN_LAUNCH_WALLET,
    ownerAddress: OWNER,
    wish: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: "",
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
    shownCoins: 50_000_000,
    shownFee: 0.6,
    isStillOpen: () => true,
    prepareLaunch: async () => {
      prepareCalls++;
      return makePrepared();
    },
    confirmLaunch: async () => {
      confirmCalls++;
      return { live: false, coin: null };
    },
  });
  assert.deepEqual(result, { status: "not-ready" });
  assert.equal(UNREADY_COIN_LAUNCH_WALLET.canOpenDeposit, false);
  assert.equal(confirmCalls, 1);
  assert.equal(prepareCalls, 0);
});

test("launch approval persists attempt before wallet opens, respects closed page, re-asks on price change, and retries launch_time_missing", async () => {
  const wish = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: PIC_HASH,
    dollars: 50,
    perDay: 1000,
    streak: true,
  };

  // 1. Happy path with wallet double: prepareLaunch runs BEFORE approveLaunch,
  // then confirmLaunch tolerates launch_time_missing before returning live.
  const order: string[] = [];
  let walletSeen: CoinLaunchApprovalRequest | null = null;
  let confirmAttempt = 0;
  let now = 1_000;
  const walletDouble: CoinLaunchWallet = {
    canOpenDeposit: true,
    ready: true,
    async approveLaunch(req) {
      order.push("wallet");
      walletSeen = req;
      return { status: "approved", transactionHash: ("0x" + "22".repeat(32)) as Hex };
    },
  };
  const liveCoin = makeLiveCoin();
  const happy = await runCoinLaunchApproval({
    wallet: walletDouble,
    ownerAddress: OWNER,
    communityId: COMMUNITY_ID,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    isStillOpen: () => true,
    prepareLaunch: async () => {
      order.push("prepare");
      return makePrepared();
    },
    onAttemptPrepared: () => order.push("recorded"),
    onAttemptSettled: () => order.push("settled"),
    confirmLaunch: async () => {
      confirmAttempt++;
      if (confirmAttempt === 1) return { live: false, coin: null };
      if (confirmAttempt === 2) throw new CommunityError("launch_time_missing", 503);
      return { live: true, coin: liveCoin };
    },
    sleep: async (ms) => {
      now += ms;
    },
    nowMs: () => now,
    confirmPollMs: 500,
    confirmTimeoutMs: 5_000,
  });
  assert.deepEqual(happy, { status: "live", coin: liveCoin });
  assert.deepEqual(order, ["prepare", "recorded", "wallet", "settled"]);
  const seen = walletSeen as CoinLaunchApprovalRequest | null;
  assert.ok(seen);
  assert.equal(seen.ownerAddress, OWNER);
  assert.equal(seen.attempt, ATTEMPT_1);
  assert.equal(seen.calls.length, 1);

  // 2. Price moved between shown estimate (50M) and prepareLaunch (49M):
  // wallet MUST NOT open; caller displays updated amount and waits for a second press.
  assert.equal(
    hasLaunchPriceChanged({
      shownCoins: 50_000_000,
      preparedCoins: 49_000_000,
      shownFee: 0.6,
      preparedFee: 0.6,
    }),
    true,
  );
  let walletOpenedOnPriceChange = false;
  const priceChanged = await runCoinLaunchApproval({
    wallet: {
      canOpenDeposit: false,
      ready: true,
      async approveLaunch() {
        walletOpenedOnPriceChange = true;
        return { status: "approved" };
      },
    },
    ownerAddress: OWNER,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    isStillOpen: () => true,
    prepareLaunch: async () => makePrepared({ coins: 49_000_000, fee: 0.62 }),
    confirmLaunch: async () => ({ live: false, coin: null }),
  });
  assert.deepEqual(priceChanged, {
    status: "price-changed",
    coins: 49_000_000,
    fee: 0.62,
  });
  assert.equal(walletOpenedOnPriceChange, false);

  // 3. Sheet/page closed while prepareLaunch was in flight: wallet MUST NOT open.
  let open = true;
  let walletOpenedAfterClose = false;
  const closedDuringPrepare = await runCoinLaunchApproval({
    wallet: {
      canOpenDeposit: false,
      ready: true,
      async approveLaunch() {
        walletOpenedAfterClose = true;
        return { status: "approved" };
      },
    },
    ownerAddress: OWNER,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    isStillOpen: () => open,
    prepareLaunch: async () => {
      open = false;
      return makePrepared();
    },
    confirmLaunch: async () => ({ live: false, coin: null }),
  });
  assert.deepEqual(closedDuringPrepare, { status: "left" });
  assert.equal(walletOpenedAfterClose, false);

  // 4. Earlier attempt already succeeded on chain: confirmLaunch resolves to live
  // BEFORE prepareLaunch or wallet is ever called again (nothing paid twice).
  let secondPrepareCalled = false;
  let secondWalletCalled = false;
  const alreadyLive = await runCoinLaunchApproval({
    wallet: {
      canOpenDeposit: false,
      ready: true,
      async approveLaunch() {
        secondWalletCalled = true;
        return { status: "approved" };
      },
    },
    ownerAddress: OWNER,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    isStillOpen: () => true,
    prepareLaunch: async () => {
      secondPrepareCalled = true;
      return makePrepared();
    },
    confirmLaunch: async () => ({ live: true, coin: liveCoin }),
  });
  assert.deepEqual(alreadyLive, { status: "live", coin: liveCoin });
  assert.equal(secondPrepareCalled, false);
  assert.equal(secondWalletCalled, false);

  // 5. Lost answer from wallet ("failed") checks chain first and discovers live launch.
  let checkCount = 0;
  const recoveredLostAnswer = await runCoinLaunchApproval({
    wallet: {
      canOpenDeposit: false,
      ready: true,
      async approveLaunch() {
        return { status: "failed", code: "web2_wallet_unavailable" };
      },
    },
    ownerAddress: OWNER,
    wish,
    shownCoins: 50_000_000,
    shownFee: 0.6,
    isStillOpen: () => true,
    prepareLaunch: async () => makePrepared(),
    confirmLaunch: async () => {
      checkCount++;
      return checkCount === 1
        ? { live: false, coin: null }
        : { live: true, coin: liveCoin };
    },
  });
  assert.deepEqual(recoveredLostAnswer, { status: "live", coin: liveCoin });
});

test("Wizard HTTP server serves coin pictures by hash, validates coin payloads strictly, and returns coded coin errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-coin-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sampleJpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const pictures = new Map<string, Uint8Array>([[PIC_HASH, sampleJpegBytes]]);

  const coinPort: Web2CoinOwnerPort = {
    async read() {
      return makeCoinView();
    },
    async refresh() {
      return {
        ...makeCoinView(),
        stock: null,
        came: 0,
        note: null,
        onChainPaused: null,
        onChainSigner: null,
        signerMatchesOnChain: null,
        signerEth: null,
        feeAccountEmpty: null,
        ownerFunds: null,
      };
    },
    async estimate({ dollars }) {
      return { coins: dollars * 1_000_000, days: 180 };
    },
    async keep({ draft }) {
      return {
        draft: { ...draft, picture: PIC_HASH },
        owner: OWNER,
        signerAddress: "0x1111111111111111111111111111111111111111" as Address,
        network: "test",
        chainId: 6343,
        funds: { came: 0, note: null, has: 0, fee: 0.6, missing: 51, pays: 0 },
      };
    },
    async skip() {
      return { status: "not-finished", stepSkipped: true };
    },
    async funds() {
      throw new CommunityError("no_connection", 503);
    },
    async forget() {
      return { ok: true };
    },
    async prepareLaunch() {
      return makePrepared();
    },
    async confirmLaunch() {
      return { live: false, coin: null };
    },
    async setRules({ perDay, streak }) {
      return { effectiveFromDay: 2, perDay, streak };
    },
    async prepareAddMore() {
      throw new CommunityError("coin_not_live", 409);
    },
    async acknowledgeAdded() {
      return { ok: true };
    },
    async setDeliveryPaused() {
      return { deliveryPaused: false };
    },
    async deliverNow() {
      return { started: false, running: false, lastDelivery: null };
    },
    async reconcile() {
      return {
        signerAddress: null,
        onChainSigner: null,
        signerMatchesOnChain: null,
        openSends: 0,
        settledCount: 0,
      };
    },
    async readPicture(hash) {
      return pictures.get(hash) ?? null;
    },
  };

  const coinSetup = createWeb2CoinSetup(coinPort);
  const baseView = {
    schema: "pirate.web2-wizard-view/1",
    revision: 1,
    phase: "running",
    busy: false,
    recipients: [],
    coin: makeCoinView(),
  } as unknown as Web2WizardView;
  const web2 = {
    snapshot: () => baseView,
    readCoinPicture: (hash: string) => coinSetup.readPicture(hash),
    async send(action: string, payload: unknown) {
      const outcome = await coinSetup.act(action, payload);
      return Object.assign(baseView, { outcome });
    },
    async settled() {},
  } as unknown as Web2Setup;

  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    { web2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const client = createWeb2WizardClient((input, init) =>
    fetch(`${origin}${String(input)}`, {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), Origin: origin },
    }),
  );

  // Stored picture serves raw JPEG with nosniff; unknown or invalid hashes return 404.
  const picRes = await fetch(`${origin}/api/web2/coin-picture/${PIC_HASH}`);
  assert.equal(picRes.status, 200);
  assert.equal(picRes.headers.get("content-type"), "image/jpeg");
  assert.equal(picRes.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await picRes.arrayBuffer()), sampleJpegBytes);
  assert.equal(
    (await fetch(`${origin}/api/web2/coin-picture/${"0".repeat(64)}`)).status,
    404,
  );
  assert.equal(
    (await fetch(`${origin}/api/web2/coin-picture/not-a-hash`)).status,
    404,
  );

  const snap = await client.state();
  const est = await client.send(
    "coin-estimate",
    { dollars: 50, perDay: 1000, streak: true },
    snap,
  );
  assert.deepEqual(est.view.outcome, {
    action: "coin-estimate",
    state: "estimated",
    estimate: { coins: 50_000_000, days: 180 },
  });

  // Browser cannot supply an owner address in coin payloads (strict exact schema).
  const rejectedOwner = await client
    .send("coin-funds", { dollars: 50, what: "launch", owner: OWNER }, snap)
    .then(() => assert.fail("browser owner field must be rejected"), (e) => e);
  assert.equal(isWeb2SessionEnded(rejectedOwner), false);
  assert.equal((rejectedOwner as { status?: number }).status, 400);

  // Coin 503 error returns coded message and never triggers session-ended.
  const noConn = await client
    .send("coin-funds", { dollars: 50, what: "launch" }, snap)
    .then(() => assert.fail("expected 503"), (e) => e);
  assert.equal(isWeb2SessionEnded(noConn), false);
  assert.equal((noConn as { status?: number }).status, 503);
  assert.equal((noConn as { code?: string }).code, "no_connection");
});
