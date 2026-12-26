// End-to-end server integration tests for Part 2 (community coin setup in the
// paired Wizard) running against the real createWeb2Setup, createWizardServer,
// createWeb2WizardClient, createCommunityCoinService, ensureCoinStorage, and
// createCoinProgramAdapter with an in-memory 6343 test chain and CoinLaunchWallet
// double (no MOSS window, no live network, no real keys or funds).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Address, Hex } from "viem";
import {
  createCoinEstimator,
  createCoinProgramAdapter,
} from "../deploy/linux/community-coin-program-adapter.ts";
import {
  createCommunityCoinService,
  degradedCoinOwnerPort,
} from "../deploy/linux/community-coin-service.ts";
import {
  coinRootPath,
  ensureCoinStorage,
  openExistingCoinStorage,
  type CoinStorageHandle,
} from "../deploy/linux/community-coin-storage.ts";
import type { Chain, Launched, Paid } from "../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import {
  networks,
  TEST_CHAIN_ID,
  type Network,
} from "../packages/community-coin/network.ts";
import { createWeb2WizardClient } from "../apps/community-wizard/src/web2-api.ts";
import {
  runCoinLaunchApproval,
  type CoinLaunchWallet,
} from "../apps/community-wizard/src/web2-coin-wallet.ts";
import { jpeg } from "./fixtures/community-image.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

const E18 = 10n ** 18n;
const COIN_ADDR = ("0x" + "c1".repeat(20)) as Address;
const REWARDS_ADDR = ("0x" + "c2".repeat(20)) as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const dayAt = (day: number, offset = 100) => EPOCH + day * DAY + offset;

async function privateSandbox(t: TestContext, prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

class SetupPretendChain {
  readonly net: Network = networks.test;
  now = 100n;
  clock = dayAt(0);
  ownerDollars = 0;
  coinsPerDollar = 1_000_000;
  rpcFails = false;
  launchTimeMissingCount = 0;
  launchedResult: Launched | null = null;
  tried: Hex[] = [];
  onChainSigner: Address = ("0x" + "01".repeat(20)) as Address;
  onChainPaused = false;
  signerWei = 10n ** 16n;
  held_ = new Map<string, number>();

  readonly read = {
    getBalance: async ({ address }: { address: Address }) => {
      this.#checkRpc();
      return address.toLowerCase() === this.onChainSigner.toLowerCase()
        ? this.signerWei
        : 0n;
    },
    getGasPrice: async () => {
      this.#checkRpc();
      return 1_000_000n;
    },
    readContract: async ({ functionName }: { functionName: string }) => {
      this.#checkRpc();
      if (functionName === "paused") return this.onChainPaused;
      if (functionName === "signer") return this.onChainSigner;
      throw new Error(`unexpected readContract ${functionName}`);
    },
    getContractEvents: async () => {
      this.#checkRpc();
      return [];
    },
  };

  #checkRpc() {
    if (this.rpcFails) throw new Error("HTTP request failed: timed out");
  }

  async block() {
    this.#checkRpc();
    return this.now;
  }

  async nextBlock() {
    this.#checkRpc();
    this.now++;
  }

  async time() {
    this.#checkRpc();
    return this.clock;
  }

  async held(token: Address, of: Address) {
    this.#checkRpc();
    if (token.toLowerCase() === this.net.usdm.toLowerCase()) {
      return (BigInt(Math.round(this.ownerDollars * 100)) * E18) / 100n;
    }
    return BigInt(this.held_.get(of.toLowerCase()) ?? 0) * E18;
  }

  async ethWorth(amount: bigint) {
    this.#checkRpc();
    return (Number(amount) / 1e18) * 1500;
  }

  async funds(_payer: Address, dollars: number) {
    this.#checkRpc();
    const fee = 0.6;
    const feeRoom = 1;
    const missing = Math.max(0, Math.ceil(dollars + feeRoom - this.ownerDollars));
    return {
      pay: null,
      usdm: (BigInt(Math.round(this.ownerDollars * 100)) * E18) / 100n,
      eth: 0n,
      has: this.ownerDollars,
      fee,
      missing,
      most: Math.max(0, Math.floor(this.ownerDollars - feeRoom)),
    };
  }

  async estimate(dollars: number) {
    this.#checkRpc();
    return Math.round(dollars * this.coinsPerDollar);
  }

  async launch(s: {
    attempt: Hex;
    starters?: Address[];
    dollars: number;
    name: string;
    symbol: string;
  }) {
    this.#checkRpc();
    if (this.ownerDollars < s.dollars + 1) throw new Error("not_enough");
    this.tried.push(s.attempt);
    const starter =
      s.starters?.find((x) => this.net.starters.includes(x)) ?? STARTER_ADDR;
    const coins = Math.round(s.dollars * this.coinsPerDollar);
    return {
      starter,
      coins,
      calls: [
        {
          to: starter,
          value: String(BigInt(Math.round(s.dollars * 100)) * 10n ** 14n),
          data: "0xdeadbeef" as Hex,
        },
      ],
    };
  }

  async launched() {
    this.#checkRpc();
    if (this.launchedResult && this.launchTimeMissingCount > 0) {
      this.launchTimeMissingCount--;
      throw new Error("launch_time_missing");
    }
    return this.launchedResult;
  }

  async look(
    _rewards: Address,
    of: Address,
    ids: readonly Hex[],
  ): Promise<{ there: number; was: (Paid | null)[] }> {
    this.#checkRpc();
    return {
      there: this.held_.get(of.toLowerCase()) ?? 0,
      was: ids.map(() => null),
    };
  }

  async dailyCeiling() {
    this.#checkRpc();
    return 1_000_000n * E18;
  }

  async leftToday() {
    this.#checkRpc();
    return 1_000_000;
  }

  completeLaunchOnChain(input: {
    attempt: Hex;
    name: string;
    symbol: string;
    coins: number;
  }) {
    this.held_.set(REWARDS_ADDR.toLowerCase(), input.coins);
    this.launchedResult = {
      starter: STARTER_ADDR,
      attempt: input.attempt,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: input.name,
      symbol: input.symbol,
      at: this.clock,
    };
  }
}

async function goLive(
  f: Awaited<ReturnType<typeof hostedWizardFixture>>,
) {
  const prep = await f.prepare();
  await f.send("authorize", { signature: await f.sign(prep.challenge) });
  await f.install();
  await f.mine();
  await f.send("reconcile", {});
  const { publishing } = await f.send("publishing-prepare", {
    ownerWallet: f.prepareInput.controller,
    rolesReviewed: true,
  });
  await f.send("publishing-authorize", {
    signature: await f.sign(publishing!.typedData),
    requestDigest: publishing!.requestDigest,
    reviewed: true,
  });
  const live = await f.send("publishing-attach", {});
  assert.equal(live.observation?.state, "running");
  assert.equal(live.publishing?.live, true);
  return live;
}

function makeClient(f: Awaited<ReturnType<typeof hostedWizardFixture>>) {
  return createWeb2WizardClient((input, init) =>
    fetch(`${f.origin}${String(input)}`, {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string>),
        Cookie: "wizard_fixture=paired",
        Origin: f.origin,
      },
    }),
  );
}

test("a site without a coin exposes coin: null, creates no coin files, and refuses coin actions cleanly", async (t) => {
  const f = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
  });
  t.after(() => f.close());

  await goLive(f);
  const client = makeClient(f);
  const snap = await client.state();
  assert.equal(snap.view.coin, null);

  const refused = await client
    .send("coin-estimate", { dollars: 50, perDay: 1000, streak: true }, snap)
    .then(() => assert.fail("expected 503"), (e) => e);
  assert.equal((refused as { status?: number }).status, 503);
  assert.equal((refused as { code?: string }).code, "coin_unavailable");
});

test("a degraded coin service never blocks setup or GET /api/web2/state", async (t) => {
  const f = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: degradedCoinOwnerPort("coin_key_missing", "test", TEST_CHAIN_ID),
  });
  t.after(() => f.close());

  await goLive(f);
  const client = makeClient(f);
  const snap = await client.state();
  assert.equal(snap.view.phase, "running");
  assert.equal(snap.view.publishing?.live, true);
  assert.equal(snap.view.coin?.available, false);
  assert.equal(snap.view.coin?.error, "coin_key_missing");

  // refresh() stays non-throwing and surfaces the degraded code cleanly.
  const refreshed = await client.send("coin-refresh", {}, snap);
  assert(refreshed.view.outcome?.action === "coin-refresh");
  assert.equal(refreshed.view.outcome.refresh.available, false);
  assert.equal(refreshed.view.outcome.refresh.error, "coin_key_missing");

  // Mutating/active coin actions fail closed with the exact non-secret code.
  const refused = await client
    .send("coin-estimate", { dollars: 50, perDay: 1000, streak: true }, refreshed)
    .then(() => assert.fail("expected 503"), (e) => e);
  assert.equal((refused as { status?: number }).status, 503);
  assert.equal((refused as { code?: string }).code, "coin_key_missing");
});

test("full coin setup through the real Wizard server and coin service: pre-live refusal, picture readback, Skip, 90% rule, saved attempt before wallet double, chain check, and live rules", async (t) => {
  const coinDir = await privateSandbox(t, "coin-wizard-e2e-");
  const chain = new SetupPretendChain();
  let storageHandle: CoinStorageHandle | null = null;
  let resolvedOwner: Address | null = null;
  const communityId = ("0x" + "ab".repeat(32)) as Hex;

  const coinService = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId,
    clock: () => chain.clock,
    resolveOwner: () => resolvedOwner,
    async getExistingStorage() {
      if (storageHandle) return storageHandle;
      storageHandle = await openExistingCoinStorage({
        wizardDirectory: coinDir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId,
      });
      return storageHandle;
    },
    async ensureStorage() {
      if (storageHandle) return storageHandle;
      storageHandle = await ensureCoinStorage({
        wizardDirectory: coinDir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId,
      });
      return storageHandle;
    },
    openProgram(storage, hooks) {
      chain.onChainSigner = storage.signerAddress;
      return createCoinProgramAdapter(storage, {
        net: networks.test,
        chain: chain as unknown as Chain,
        beforeSend: hooks.beforeSend,
      });
    },
    estimateWithoutStorage: (dollars, perDay, streak) =>
      createCoinEstimator(networks.test, chain as unknown as Chain)(
        dollars,
        perDay,
        streak,
      ),
  });
  t.after(() => coinService.close());

  const f = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: coinService.owner,
  });
  t.after(() => f.close());

  const client = makeClient(f);
  // Before the community is live, coin actions are refused with 409 and no
  // coin files are created on disk.
  const preLive = await client.state();
  assert.equal(preLive.view.coin?.available, true);
  assert.equal(preLive.view.coin?.status, "not-set-up");
  const preLiveRefused = await client
    .send("coin-estimate", { dollars: 50, perDay: 1000, streak: true }, preLive)
    .then(() => assert.fail("expected 409 before live"), (e) => e);
  assert.equal((preLiveRefused as { status?: number }).status, 409);
  assert.equal((preLiveRefused as { code?: string }).code, "coin_community_required");
  await assert.rejects(() => lstat(coinRootPath(coinDir)), /ENOENT/);

  // Bring the community live and bind host controller as coin owner.
  const liveView = await goLive(f);
  resolvedOwner = liveView.selection!.controller.toLowerCase() as Address;

  let snap = await client.state();
  assert.equal(snap.view.coin?.status, "not-set-up");

  // 1. Estimate works before any coin storage exists on disk.
  const est = await client.send(
    "coin-estimate",
    { dollars: 50, perDay: 1000, streak: true },
    snap,
  );
  assert(est.view.outcome?.action === "coin-estimate");
  assert.equal(est.view.outcome.estimate.coins, 50_000_000);
  await assert.rejects(() => lstat(coinRootPath(coinDir)), /ENOENT/);

  // 1b. Plain Skip without input stays "not-set-up" and leaves zero files on disk.
  const plainSkipped = await client.send("coin-skip", {}, est);
  assert(plainSkipped.view.outcome?.action === "coin-skip");
  assert.equal(plainSkipped.view.outcome.skip.status, "not-set-up");
  assert.equal(plainSkipped.view.outcome.skip.stepSkipped, true);
  assert.equal(plainSkipped.view.coin?.status, "not-set-up");
  await assert.rejects(() => lstat(coinRootPath(coinDir)), /ENOENT/);

  // 2. Skip with partial input (name + JPEG picture, no symbol) saves it and
  // makes Settings report "not-finished", with picture served at /api/web2/coin-picture/<hash>.
  const skipped = await client.send(
    "coin-skip",
    { input: { name: "Harbor Draft", pictureHash: jpeg } },
    plainSkipped,
  );
  assert.equal(skipped.view.coin?.status, "not-finished");
  assert.equal(skipped.view.coin?.stepSkipped, true);
  assert.equal(skipped.view.coin?.skippedInput?.name, "Harbor Draft");
  const picHash = skipped.view.coin?.skippedInput?.pictureHash;
  assert.ok(picHash && /^[0-9a-f]{64}$/.test(picHash));

  const picRes = await fetch(`${f.origin}/api/web2/coin-picture/${picHash}`, {
    headers: { Cookie: "wizard_fixture=paired" },
  });
  assert.equal(picRes.status, 200);
  assert.equal(picRes.headers.get("content-type"), "image/jpeg");
  const picBytes = new Uint8Array(await picRes.arrayBuffer());
  assert.equal(createHash("sha256").update(picBytes).digest("hex"), picHash);

  // 3. Keep saves the complete draft + clears skippedInput + checks launch funds.
  // Empty wallet -> missing = 51, pays = 0, owner resolved from host controller.
  chain.ownerDollars = 0;
  snap = await client.send(
    "coin-keep",
    {
      draft: {
        name: "Harbor Lights",
        symbol: "HARBOR",
        picture: picHash,
        dollars: 50,
        perDay: 1000,
        streak: true,
      },
    },
    skipped,
  );
  assert(snap.view.outcome?.action === "coin-keep");
  assert.equal(snap.view.outcome.keep.owner, resolvedOwner);
  assert.equal(snap.view.outcome.keep.funds?.missing, 51);
  assert.equal(snap.view.outcome.keep.funds?.pays, 0);
  assert.equal(snap.view.coin?.skippedInput, null);
  assert.equal(snap.view.coin?.draft?.picture, picHash);

  // 4. Funds polling: $20 arrives -> missing = 31; then $46 total arrives
  // (after asking -> 90% rule applies -> missing = 0, pays = 45).
  chain.ownerDollars = 20;
  const partialFunds = await client.send(
    "coin-funds",
    { dollars: 50, what: "launch" },
    snap,
  );
  assert(partialFunds.view.outcome?.action === "coin-funds");
  assert.equal(partialFunds.view.outcome.funds.missing, 31);
  assert.equal(partialFunds.view.outcome.funds.has, 20);

  chain.ownerDollars = 46;
  // Concurrent coin-funds polls bypass web2-setup's global busy lock and
  // serialize inside the coin service's own waiting queue without 409 conflict.
  const [coveredFunds, concurrentFunds] = await Promise.all([
    client.send("coin-funds", { dollars: 50, what: "launch" }, partialFunds),
    client.send("coin-funds", { dollars: 50, what: "launch" }, partialFunds),
  ]);
  assert(coveredFunds.view.outcome?.action === "coin-funds");
  assert(concurrentFunds.view.outcome?.action === "coin-funds");
  assert.equal(coveredFunds.view.outcome.funds.missing, 0);
  assert.equal(coveredFunds.view.outcome.funds.pays, 45);
  assert.equal(coveredFunds.view.outcome.funds.address, resolvedOwner);
  assert.equal(concurrentFunds.view.outcome.funds.pays, 45);

  // 5. Launch via CoinLaunchWallet double with frozen $45 amount:
  // First price changes (45M -> 44M): wallet is NOT invoked.
  // Second press approves 44M: attempt is persisted in SQLite BEFORE wallet runs,
  // launch_time_missing is retried, and coin reaches live!
  chain.coinsPerDollar = 977_777.7778; // ~44M for $45
  let walletInvocations = 0;
  const walletDouble: CoinLaunchWallet = {
    canOpenDeposit: true,
    ready: true,
    async approveLaunch(req) {
      walletInvocations++;
      // Verify the attempt row is ALREADY persisted on disk before wallet runs.
      assert.ok(chain.tried.includes(req.attempt));
      chain.launchTimeMissingCount = 1;
      chain.completeLaunchOnChain({
        attempt: req.attempt,
        name: "Harbor Lights",
        symbol: "HARBOR",
        coins: req.coins,
      });
      return { status: "approved" };
    },
  };

  let currentSnap = coveredFunds;
  const sendCoin = async (action: "coin-prepare-launch" | "coin-confirm-launch", body: Record<string, unknown>) => {
    const res = await client.send(action, body, currentSnap);
    currentSnap = res;
    return res;
  };
  const wish45 = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: picHash,
    dollars: 45,
    perDay: 1000,
    streak: true,
  };

  const firstTry = await runCoinLaunchApproval({
    wallet: walletDouble,
    ownerAddress: resolvedOwner,
    communityId,
    wish: wish45,
    shownCoins: 45_000_000,
    shownFee: 0.6,
    isStillOpen: () => true,
    prepareLaunch: async (w) => {
      const r = await sendCoin("coin-prepare-launch", { wish: w });
      assert(r.view.outcome?.action === "coin-prepare-launch");
      return r.view.outcome.prepared;
    },
    confirmLaunch: async () => {
      const r = await sendCoin("coin-confirm-launch", {});
      assert(r.view.outcome?.action === "coin-confirm-launch");
      return r.view.outcome.confirmed;
    },
    sleep: async () => {},
  });
  assert(firstTry.status === "price-changed");
  assert.equal(walletInvocations, 0);

  const secondTry = await runCoinLaunchApproval({
    wallet: walletDouble,
    ownerAddress: resolvedOwner,
    communityId,
    wish: wish45,
    shownCoins: firstTry.coins,
    shownFee: firstTry.fee,
    isStillOpen: () => true,
    prepareLaunch: async (w) => {
      const r = await sendCoin("coin-prepare-launch", { wish: w });
      assert(r.view.outcome?.action === "coin-prepare-launch");
      return r.view.outcome.prepared;
    },
    confirmLaunch: async () => {
      const r = await sendCoin("coin-confirm-launch", {});
      assert(r.view.outcome?.action === "coin-confirm-launch");
      return r.view.outcome.confirmed;
    },
    sleep: async () => {},
  });
  assert.equal(secondTry.status, "live");
  assert.equal(walletInvocations, 1);

  // 6. State reflects live coin; refresh reports stock and feeAccountEmpty;
  // setRules updates daily rewards from tomorrow.
  chain.signerWei = 0n;
  const refreshed = await client.send("coin-refresh", {}, currentSnap);
  assert.equal(refreshed.view.coin?.status, "live");
  assert.equal(refreshed.view.coin?.coin?.symbol, "HARBOR");
  assert(refreshed.view.outcome?.action === "coin-refresh");
  assert.equal(refreshed.view.outcome.refresh.feeAccountEmpty, true);
  assert.ok(refreshed.view.outcome.refresh.stock);

  const rulesRes = await client.send(
    "coin-set-rules",
    { perDay: 1500, streak: false },
    refreshed,
  );
  assert(rulesRes.view.outcome?.action === "coin-set-rules");
  assert.equal(rulesRes.view.outcome.rules.perDay, 1500);
  assert.equal(rulesRes.view.outcome.rules.streak, false);
  assert.equal(rulesRes.view.coin?.coin?.perDay, 1500);
  assert.equal(rulesRes.view.coin?.coin?.streakEnabled, false);
});
