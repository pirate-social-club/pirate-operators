// End-to-end server integration tests for Part 2 (community coin setup in the
// paired Wizard) running against the real createWeb2Setup, createWizardServer,
// createWeb2WizardClient, createCommunityCoinService, ensureCoinStorage, and
// createCoinProgramAdapter with a realistic identity-aware, delayed,
// single-launch 6343 test chain double and CoinLaunchWallet double (no MOSS
// window, no live network, no real keys or funds).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { Address, Hex } from "viem";
import {
  createCoinEstimator,
  createCoinProgramAdapter,
} from "../deploy/linux/community-coin-program-adapter.ts";
import {
  createCommunityCoinService,
  degradedCoinOwnerPort,
  type Web2CoinView,
} from "../deploy/linux/community-coin-service.ts";
import {
  coinDbPath,
  coinRootPath,
  ensureCoinStorage,
  openExistingCoinStorage,
  type CoinStorageHandle,
} from "../deploy/linux/community-coin-storage.ts";
import { networks, TEST_CHAIN_ID } from "../packages/community-coin/network.ts";
import { createWeb2WizardClient } from "../apps/community-wizard/src/web2-api.ts";
import { readStoredCoinAttemptPicture } from "../apps/community-wizard/server/web2-coin-setup.ts";
import {
  clearPendingCoinAttempt,
  loadPendingCoinAttempt,
  retainPendingCoinAttempt,
  type KeyValueStorage,
} from "../apps/community-wizard/src/setup/coin-step.ts";
import {
  runCoinLaunchApproval,
  type CoinLaunchWallet,
} from "../apps/community-wizard/src/web2-coin-wallet.ts";
import { TestCoinChain } from "./fixtures/community-coin-test-chain.ts";
import { jpeg } from "./fixtures/community-image.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

const FALLBACK_COMMUNITY = ("0x" + "ab".repeat(32)) as Hex;
const OTHER_COMMUNITY = ("0x" + "de".repeat(32)) as Hex;
const OTHER_OWNER = "0x9999999999999999999999999999999999999999" as Address;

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
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => {
      m.set(k, v);
    },
    removeItem: (k) => {
      m.delete(k);
    },
  };
}

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function goLive(f: Awaited<ReturnType<typeof hostedWizardFixture>>) {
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

/** Polls GET /api/web2/state briefly until the non-blocking beside-setup coin
 * read settles (never blocks GET /api/web2/state itself). */
async function waitForCoinState(
  client: ReturnType<typeof createWeb2WizardClient>,
  deadlineMs = 2_500,
) {
  const stop = Date.now() + deadlineMs;
  let snap = await client.state();
  while (snap.view.coin === null && Date.now() < stop) {
    await new Promise((r) => setTimeout(r, 20));
    snap = await client.state();
  }
  return snap;
}

function createServiceHarness(
  t: TestContext,
  coinDir: string,
  chain: TestCoinChain,
  getOwner: () => Address | null,
  getCommunityId: () => Hex,
) {
  let storageHandle: CoinStorageHandle | null = null;
  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: getCommunityId(),
    clock: () => chain.clock,
    resolveOwner: () => getOwner(),
    async getExistingStorage() {
      if (storageHandle) return storageHandle;
      storageHandle = await openExistingCoinStorage({
        wizardDirectory: coinDir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: getCommunityId(),
      });
      return storageHandle;
    },
    async ensureStorage() {
      if (storageHandle) return storageHandle;
      storageHandle = await ensureCoinStorage({
        wizardDirectory: coinDir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: getCommunityId(),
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
  return service;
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

test("a degraded or silent coin service never blocks startup, pre-live setup, or live state reads", async (t) => {
  // 1. Degraded port surfaces error code cleanly.
  const fDegraded = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: degradedCoinOwnerPort("coin_key_missing", "test", TEST_CHAIN_ID),
  });
  t.after(() => fDegraded.close());

  await goLive(fDegraded);
  const cDegraded = makeClient(fDegraded);
  const snap = await waitForCoinState(cDegraded);
  assert.equal(snap.view.phase, "running");
  assert.equal(snap.view.publishing?.live, true);
  assert.equal(snap.view.coin?.available, false);
  assert.equal(snap.view.coin?.error, "coin_key_missing");
  assert.equal(snap.view.coinUpkeep?.available, false);
  assert.equal(snap.view.coinUpkeep?.status, "unknown");
  assert.equal(snap.view.coinUpkeep?.error, "coin_key_missing");

  const refreshed = await cDegraded.send("coin-refresh", {}, snap);
  assert(refreshed.view.outcome?.action === "coin-refresh");
  assert.equal(refreshed.view.outcome.refresh.available, false);
  assert.equal(refreshed.view.outcome.refresh.error, "coin_key_missing");

  const refused = await cDegraded
    .send("coin-estimate", { dollars: 50, perDay: 1000, streak: true }, refreshed)
    .then(() => assert.fail("expected 503"), (e) => e);
  assert.equal((refused as { status?: number }).status, 503);
  assert.equal((refused as { code?: string }).code, "coin_key_missing");

  // 2. Completely silent (hanging) port.read() never blocks startup, pre-live
  // state reads, or live state reads (served immediately from cache with
  // a single coalesced background refresh), and hung actions time out without
  // holding up shutdown.
  let silentReads = 0;
  const baseDegraded = degradedCoinOwnerPort("coin_unavailable", "test", TEST_CHAIN_ID);
  const silentPort = {
    ...baseDegraded,
    read: () => {
      silentReads++;
      return new Promise<Web2CoinView>(() => {});
    },
    estimate: () => new Promise<{ coins: number; days: number }>(() => {}),
  };
  const startMs = Date.now();
  const fSilent = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: silentPort,
    coinReadTimeoutMs: 300,
    coinActionTimeoutMs: 120,
  });
  let silentClosed = false;
  t.after(() => (silentClosed ? undefined : fSilent.close()));
  assert.ok(Date.now() - startMs < 5_000, "startup must not wait on silent coin read");
  assert.equal(silentReads, 0, "pre-live startup must not read coin service");

  const cSilent = makeClient(fSilent);
  const preStart = Date.now();
  const preState = await cSilent.state();
  assert.ok(Date.now() - preStart < 500, "pre-live state must answer immediately from cache");
  assert.equal(preState.view.phase, "empty");
  assert.equal(silentReads, 0, "pre-live GET /api/web2/state must not read coin service");

  await goLive(fSilent);
  // Let any read started by goLive finish its 300 ms deadline, then verify a
  // burst of concurrent GET /api/web2/state calls triggers ONE coalesced read.
  await new Promise((r) => setTimeout(r, 360));
  silentReads = 0;
  const liveStart = Date.now();
  const [immediateLive, concurrentLive] = await Promise.all([
    cSilent.state(),
    cSilent.state(),
  ]);
  assert.ok(Date.now() - liveStart < 500, "live state must answer immediately without awaiting silent read");
  assert.equal(immediateLive.view.coinUpkeep?.status, "unknown");
  assert.equal(immediateLive.view.coinUpkeep?.available, false);
  assert.equal(concurrentLive.view.coinUpkeep?.status, "unknown");
  assert.equal(silentReads, 1, "one coalesced read of coin state, not two");

  // Once the bounded 300 ms read deadline passes, both view.coin and
  // view.coinUpkeep settle to unavailable without blocking GET /api/web2/state.
  await new Promise((r) => setTimeout(r, 360));
  const afterTimeoutStart = Date.now();
  const liveState = await cSilent.state();
  assert.ok(Date.now() - afterTimeoutStart < 500, "post-timeout state must answer immediately from cache");
  assert.equal(liveState.view.coin?.available, false);
  assert.equal(liveState.view.coin?.error, "coin_unavailable");
  assert.equal(liveState.view.coinUpkeep?.status, "unknown");
  assert.equal(liveState.view.coinUpkeep?.error, "coin_unavailable");

  const actionStart = Date.now();
  const hungErr = await cSilent
    .send("coin-estimate", { dollars: 50, perDay: 1000, streak: true }, liveState)
    .then(() => assert.fail("expected timeout 503"), (e) => e);
  assert.ok(Date.now() - actionStart < 1_500, "hung coin action must end at action timeout");
  assert.equal((hungErr as { status?: number }).status, 503);
  assert.equal((hungErr as { code?: string }).code, "coin_unavailable");

  // Trigger another hung action and close immediately: shutdown must not hang.
  const pendingHung = cSilent
    .send("coin-estimate", { dollars: 50, perDay: 1000, streak: true }, liveState)
    .catch(() => {});
  const closeStart = Date.now();
  silentClosed = true;
  await fSilent.close();
  assert.ok(Date.now() - closeStart < 1_500, "wizard stopping must not wait on hung coin action");
  await pendingHung;
});

test("owner or community mismatch between coin service and signed installation is refused in web2-setup.ts", async (t) => {
  // 1. Coin service returning a different owner wallet is refused on keep, funds, and prepareLaunch.
  const wrongOwnerDir = await makeTempDir(t, "wizard-coin-wrong-owner-");
  const wrongOwnerChain = new TestCoinChain();
  wrongOwnerChain.setOwnerDollars(OTHER_OWNER, 100);
  let signedCommunity: Hex = FALLBACK_COMMUNITY;
  const wrongOwnerService = createServiceHarness(
    t,
    wrongOwnerDir,
    wrongOwnerChain,
    () => OTHER_OWNER,
    () => signedCommunity,
  );
  const fOwner = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: wrongOwnerService.owner,
  });
  t.after(() => fOwner.close());
  const liveOwner = await goLive(fOwner);
  signedCommunity = liveOwner.selection!.communityId.toLowerCase() as Hex;
  const cOwner = makeClient(fOwner);
  const sOwner = await cOwner.state();

  for (const [action, body] of [
    [
      "coin-keep",
      {
        draft: {
          name: "Harbor Lights",
          symbol: "HARBOR",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      },
    ],
    ["coin-funds", { dollars: 50, what: "launch" }],
    [
      "coin-prepare-launch",
      {
        wish: {
          name: "Harbor Lights",
          symbol: "HARBOR",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      },
    ],
  ] as const) {
    const err = await cOwner
      .send(action, body, sOwner)
      .then(() => assert.fail(`expected wrong_wallet on ${action}`), (e) => e);
    assert.equal((err as { status?: number }).status, 409);
    assert.equal((err as { code?: string }).code, "wrong_wallet");
  }

  // 2. Coin service bound to a different communityId is refused on prepareLaunch
  // by decoding CoinStarter.start calldata against the signed installation.
  const wrongCommDir = await makeTempDir(t, "wizard-coin-wrong-comm-");
  const wrongCommChain = new TestCoinChain();
  let matchingOwner: Address | null = null;
  const wrongCommService = createServiceHarness(
    t,
    wrongCommDir,
    wrongCommChain,
    () => matchingOwner,
    () => OTHER_COMMUNITY,
  );
  const fComm = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: wrongCommService.owner,
  });
  t.after(() => fComm.close());
  const liveComm = await goLive(fComm);
  matchingOwner = liveComm.selection!.controller.toLowerCase() as Address;
  wrongCommChain.setOwnerDollars(matchingOwner, 100);
  const cComm = makeClient(fComm);
  const sComm = await cComm.state();
  const commErr = await cComm
    .send(
      "coin-prepare-launch",
      {
        wish: {
          name: "Harbor Lights",
          symbol: "HARBOR",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      },
      sComm,
    )
    .then(() => assert.fail("expected community_mismatch"), (e) => e);
  assert.equal((commErr as { status?: number }).status, 400);
  assert.equal((commErr as { code?: string }).code, "community_mismatch");
});

test("full coin setup through real Wizard server + coin service + delayed single-launch chain: plain Skip restart persistence, emptied fields, picture readback, 90% rule, external SQLite attempt check, unconfirmed recovery, and live rules", async (t) => {
  const coinDir = await makeTempDir(t, "wizard-coin-e2e-");
  const chain = new TestCoinChain();
  chain.delayMs = 5;
  let resolvedOwner: Address | null = null;
  let resolvedCommunity: Hex = FALLBACK_COMMUNITY;

  const startService = () => createServiceHarness(
    t,
    coinDir,
    chain,
    () => resolvedOwner,
    () => resolvedCommunity,
  );

  const coinService = startService();
  const coinPort = { ...coinService.owner };
  const f = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: coinPort,
    readCoinAttemptPicture: readStoredCoinAttemptPicture(coinDir),
    readCoinChainTime: () => chain.time(),
  });
  t.after(() => f.close());

  const client = makeClient(f);
  // Pre-live: coin actions refused with 409 and zero coin files created.
  const preLive = await client.state();
  const preLiveRefused = await client
    .send("coin-estimate", { dollars: 50, perDay: 1000, streak: true }, preLive)
    .then(() => assert.fail("expected 409 before live"), (e) => e);
  assert.equal((preLiveRefused as { status?: number }).status, 409);
  assert.equal((preLiveRefused as { code?: string }).code, "coin_community_required");
  await assert.rejects(() => lstat(coinRootPath(coinDir)), /ENOENT/);

  // Bring the community live and bind signed installation owner + communityId.
  const liveView = await goLive(f);
  resolvedOwner = liveView.selection!.controller.toLowerCase() as Address;
  resolvedCommunity = liveView.selection!.communityId.toLowerCase() as Hex;

  let snap = await waitForCoinState(client);
  assert.equal(snap.view.coin?.available, true);
  assert.equal(snap.view.coin?.status, "not-set-up");
  assert.equal(snap.view.coin?.stepSkipped, false);
  assert.equal(snap.view.coinUpkeep?.available, true);
  assert.equal(snap.view.coinUpkeep?.status, "not-set-up");

  // 1. Estimate uses real days.ts math (190 days) without creating coin storage.
  const est = await client.send(
    "coin-estimate",
    { dollars: 50, perDay: 1000, streak: true },
    snap,
  );
  assert(est.view.outcome?.action === "coin-estimate");
  assert.equal(est.view.outcome.estimate.coins, 50_000_000);
  assert.equal(est.view.outcome.estimate.days, 190);
  await assert.rejects(() => lstat(coinRootPath(coinDir)), /ENOENT/);

  // 2. Plain Skip stays "not-set-up", leaves ZERO files under community-coin/,
  // AND holds stepSkipped: true across a full Wizard server restart.
  const plainSkipped = await client.send("coin-skip", {}, est);
  assert(plainSkipped.view.outcome?.action === "coin-skip");
  assert.equal(plainSkipped.view.outcome.skip.status, "not-set-up");
  assert.equal(plainSkipped.view.outcome.skip.stepSkipped, true);
  assert.equal(plainSkipped.view.coin?.status, "not-set-up");
  assert.equal(plainSkipped.view.coin?.stepSkipped, true);
  await assert.rejects(() => lstat(coinRootPath(coinDir)), /ENOENT/);

  await f.restart(async () => {
    // Like the installed host, reopen the coin service pinned to the
    // community assigned during enrollment, before any setup writes.
    await coinService.close();
    Object.assign(coinPort, startService().owner);
  });
  const afterRestartClient = makeClient(f);
  const afterRestart = await waitForCoinState(afterRestartClient);
  assert.equal(afterRestart.view.coin?.status, "not-set-up");
  assert.equal(afterRestart.view.coin?.stepSkipped, true);
  await assert.rejects(() => lstat(coinRootPath(coinDir)), /ENOENT/);

  // 3. Skip with partial input (name + JPEG picture) saves it, serves picture
  // via real service.owner.readPicture, and then emptying fields on Skip keeps them empty.
  const skipped = await afterRestartClient.send(
    "coin-skip",
    { input: { name: "Harbor Draft", symbol: "HARBOR", pictureHash: jpeg } },
    afterRestart,
  );
  assert.equal(skipped.view.coin?.status, "not-finished");
  assert.equal(skipped.view.coin?.stepSkipped, true);
  const picHash = skipped.view.coin?.skippedInput?.pictureHash;
  assert.ok(picHash && /^[0-9a-f]{64}$/.test(picHash));

  const picRes = await fetch(`${f.origin}/api/web2/coin-picture/${picHash}`, {
    headers: { Cookie: "wizard_fixture=paired" },
  });
  assert.equal(picRes.status, 200);
  assert.equal(picRes.headers.get("content-type"), "image/jpeg");
  const picBytes = new Uint8Array(await picRes.arrayBuffer());
  assert.equal(createHash("sha256").update(picBytes).digest("hex"), picHash);

  const clearedSkip = await afterRestartClient.send(
    "coin-skip",
    {
      input: {
        name: "Harbor Draft",
        symbol: "",
        pictureHash: "",
        dollars: "$50",
        perDay: "1,000",
        streak: true,
      },
    },
    skipped,
  );
  assert.equal(clearedSkip.view.coin?.skippedInput?.symbol, "");
  assert.equal(clearedSkip.view.coin?.skippedInput?.pictureHash, "");

  // 4. Keep saves complete draft + clears skippedInput + checks launch funds.
  chain.setOwnerDollars(resolvedOwner, 0);
  snap = await afterRestartClient.send(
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
    clearedSkip,
  );
  assert(snap.view.outcome?.action === "coin-keep");
  assert.equal(snap.view.outcome.keep.owner.toLowerCase(), resolvedOwner);
  assert.equal(snap.view.outcome.keep.funds?.missing, 51);
  assert.equal(snap.view.coin?.stepSkipped, false);

  // 5. Partial funding -> 90% rule freezes $45 when $46 arrives after asking.
  chain.setOwnerDollars(resolvedOwner, 20);
  snap = await afterRestartClient.send(
    "coin-funds",
    { dollars: 50, what: "launch" },
    snap,
  );
  assert(snap.view.outcome?.action === "coin-funds");
  assert.equal(snap.view.outcome.funds.missing, 31);

  chain.setOwnerDollars(resolvedOwner, 46);
  const [fundsSnap, stateSnap] = await Promise.all([
    afterRestartClient.send("coin-funds", { dollars: 50, what: "launch" }, snap),
    afterRestartClient.state(),
  ]);
  assert(fundsSnap.view.outcome?.action === "coin-funds");
  assert.equal(fundsSnap.view.outcome.funds.missing, 0);
  assert.equal(fundsSnap.view.outcome.funds.pays, 45);
  assert.equal(stateSnap.view.phase, "running");
  snap = fundsSnap;

  // 6. Launch approval with late inclusion: verify persisted attempt in SQLite
  // BEFORE wallet signs, simulate lost wallet answer BEFORE tx mines on chain
  // -> stays unconfirmed -> tx is mined late with Started indexing lag ->
  // Check again confirms live with exactly one launch on the single-launch chain.
  const attemptStore = memoryStorage();
  let sqliteAttemptRow: { attempt: string; data: string } | undefined;
  let capturedCalls: readonly import("../packages/community-coin/chain.ts").Call[] = [];
  let clockMs = 0;

  const wallet: CoinLaunchWallet = {
    canOpenDeposit: false,
    ready: true,
    async approveLaunch(req) {
      // Independent external read of coin.sqlite BEFORE any wallet signature!
      const ro = new DatabaseSync(coinDbPath(coinDir, "test"), { readOnly: true });
      try {
        sqliteAttemptRow = ro
          .prepare("select attempt, data from attempts where attempt = ?")
          .get(req.attempt) as { attempt: string; data: string } | undefined;
      } finally {
        ro.close();
      }
      capturedCalls = req.calls;
      // Lost wallet answer BEFORE the tx is even included on chain (late inclusion).
      return { status: "failed", code: "popup_lost" };
    },
  };

  const testLock = createTestLock();
  const lostOutcome = await runCoinLaunchApproval({
    wallet,
    ownerAddress: resolvedOwner,
    communityId: resolvedCommunity,
    wish: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: picHash,
      dollars: 45,
      perDay: 1000,
      streak: true,
    },
    shownCoins: 45_000_000,
    shownFee: 0.6,
    acquireLock: testLock,
    isStillOpen: () => true,
    prepareLaunch: async (wish) => {
      snap = await afterRestartClient.send("coin-prepare-launch", { wish }, snap);
      assert(snap.view.outcome?.action === "coin-prepare-launch");
      assert.equal(snap.view.outcome.prepared.picture, picHash);
      assert.equal(snap.view.outcome.prepared.chainTime, chain.clock);
      return snap.view.outcome.prepared;
    },
    confirmLaunch: async () => {
      snap = await afterRestartClient.send("coin-confirm-launch", {}, snap);
      assert(snap.view.outcome?.action === "coin-confirm-launch");
      return snap.view.outcome.confirmed;
    },
    onAttemptPrepared: (a) => retainPendingCoinAttempt(a, attemptStore),
    readPendingAttempt: () =>
      loadPendingCoinAttempt(
        { communityId: resolvedCommunity, ownerAddress: resolvedOwner! },
        attemptStore,
      ),
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: resolvedCommunity, ownerAddress: resolvedOwner! },
        attemptStore,
      ),
    nowMs: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
    },
    confirmPollMs: 1000,
    lostAnswerTimeoutMs: 2000,
  });

  assert.ok(sqliteAttemptRow?.attempt, "SQLite attempts row must exist before wallet signs");
  const persisted = JSON.parse(sqliteAttemptRow!.data) as {
    owner: string;
    name: string;
    symbol: string;
    dollars: number;
    picture: string;
  };
  assert.equal(persisted.owner.toLowerCase(), resolvedOwner);
  assert.equal(persisted.name, "Harbor Lights");
  assert.equal(persisted.symbol, "HARBOR");
  assert.equal(persisted.dollars, 45);
  assert.equal(persisted.picture, picHash);
  assert.equal(lostOutcome.status, "unconfirmed");
  assert.equal(chain.executedLaunchCount, 0);
  const retained = loadPendingCoinAttempt(
    { communityId: resolvedCommunity, ownerAddress: resolvedOwner },
    attemptStore,
  );
  assert.equal(retained?.attempt, sqliteAttemptRow!.attempt);
  assert.equal(retained?.preparedChainTime, chain.clock);

  // Now the previously sent tx lands LATE on chain (first hitting launch_time_missing
  // indexing lag, then confirming live on Check again!).
  await chain.executeLaunchCalls(capturedCalls, resolvedOwner);
  assert.ok(chain.getOwnerDollars(resolvedOwner) < 1);
  chain.launchTimeMissingRemaining = 1;
  clockMs = 0;
  const confirmed = await runCoinLaunchApproval({
    wallet,
    ownerAddress: resolvedOwner,
    communityId: resolvedCommunity,
    wish: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: picHash,
      dollars: 45,
      perDay: 1000,
      streak: true,
    },
    shownCoins: 45_000_000,
    shownFee: 0.6,
    acquireLock: testLock,
    existingPendingAttempt: retained,
    isStillOpen: () => true,
    prepareLaunch: async () => assert.fail("must not prepare a second launch"),
    confirmLaunch: async () => {
      snap = await afterRestartClient.send("coin-confirm-launch", {}, snap);
      assert(snap.view.outcome?.action === "coin-confirm-launch");
      return snap.view.outcome.confirmed;
    },
    onAttemptSettled: () =>
      clearPendingCoinAttempt(
        { communityId: resolvedCommunity, ownerAddress: resolvedOwner! },
        attemptStore,
      ),
    nowMs: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
    },
    confirmPollMs: 1000,
    lostAnswerTimeoutMs: 5000,
  });
  assert.equal(confirmed.status, "live");
  assert.equal(chain.executedLaunchCount, 1);
  assert.equal(
    loadPendingCoinAttempt(
      { communityId: resolvedCommunity, ownerAddress: resolvedOwner },
      attemptStore,
    ),
    null,
  );

  // 7. Live refresh with empty signer fee account + rule update effective tomorrow.
  chain.signerWei = 0n;
  const refreshed = await afterRestartClient.send("coin-refresh", {}, snap);
  assert(refreshed.view.outcome?.action === "coin-refresh");
  assert.equal(refreshed.view.outcome.refresh.status, "live");
  assert.equal(refreshed.view.outcome.refresh.feeAccountEmpty, true);
  assert.equal(refreshed.view.outcome.refresh.stock?.left, 45_000_000);

  const rules = await afterRestartClient.send(
    "coin-set-rules",
    { perDay: 1500, streak: false },
    refreshed,
  );
  assert(rules.view.outcome?.action === "coin-set-rules");
  assert.equal(rules.view.outcome.rules.perDay, 1500);
  assert.equal(rules.view.outcome.rules.streak, false);
  assert.equal(rules.view.coin?.coin?.perDay, 1500);
  assert.equal(rules.view.coin?.coin?.streakEnabled, false);
  assert.equal(rules.view.coinUpkeep?.coin?.perDay, 1500);
  assert.equal(rules.view.coinUpkeep?.coin?.streakEnabled, false);
});

test("single coin state read feeds both view.coin and view.coinUpkeep, coin-free asks nothing, and returned server blocks creation before touching disk", async (t) => {
  // 1. Coin-free non-returned site with hasCoinStateOnDisk() === false never calls port.read()
  //    yet populates both view.coin and view.coinUpkeep cleanly.
  const freeDir = await makeTempDir(t, "wizard-coin-single-read-free-");
  const freeChain = new TestCoinChain();
  let freeOwner: Address | null = null;
  let freeCommunity: Hex = FALLBACK_COMMUNITY;
  const freeService = createServiceHarness(
    t,
    freeDir,
    freeChain,
    () => freeOwner,
    () => freeCommunity,
  );
  let freeReadCalls = 0;
  const countingFreePort = {
    ...freeService.owner,
    read: () => {
      freeReadCalls++;
      return freeService.owner.read();
    },
  };
  const fFree = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: countingFreePort,
    hasCoinStateOnDisk: async () => false,
  });
  t.after(() => fFree.close());
  const freeLive = await goLive(fFree);
  freeOwner = freeLive.selection!.controller.toLowerCase() as Address;
  freeCommunity = freeLive.selection!.communityId.toLowerCase() as Hex;
  const freeClient = makeClient(fFree);
  const freeSnap = await waitForCoinState(freeClient);
  assert.equal(freeSnap.view.coin?.available, true);
  assert.equal(freeSnap.view.coin?.status, "not-set-up");
  assert.equal(freeSnap.view.coinUpkeep?.available, true);
  assert.equal(freeSnap.view.coinUpkeep?.status, "not-set-up");
  assert.equal(freeReadCalls, 0, "coin-free site must not call port.read()");

  // 1b. Non-empty site (hasCoinStateOnDisk() === true) calls port.read() ONCE
  //     per GET /api/web2/state refresh cycle to populate BOTH view.coin and
  //     view.coinUpkeep (never two reads).
  const oneReadDir = await makeTempDir(t, "wizard-coin-single-read-one-");
  const oneReadChain = new TestCoinChain();
  let oneReadOwner: Address | null = null;
  let oneReadCommunity: Hex = FALLBACK_COMMUNITY;
  const oneReadService = createServiceHarness(
    t,
    oneReadDir,
    oneReadChain,
    () => oneReadOwner,
    () => oneReadCommunity,
  );
  let oneReadCalls = 0;
  let releaseRead: (() => void) | null = null;
  let gateNextRead = false;
  const countingOnePort = {
    ...oneReadService.owner,
    read: async () => {
      oneReadCalls++;
      if (gateNextRead) {
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
      }
      return oneReadService.owner.read();
    },
  };
  const fOne = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    coin: countingOnePort,
    hasCoinStateOnDisk: async () => true,
  });
  t.after(() => fOne.close());
  const oneLive = await goLive(fOne);
  oneReadOwner = oneLive.selection!.controller.toLowerCase() as Address;
  oneReadCommunity = oneLive.selection!.communityId.toLowerCase() as Hex;
  const oneClient = makeClient(fOne);
  await waitForCoinState(oneClient);
  // Let the fast local read settle so inFlight is idle before the burst.
  await new Promise((r) => setTimeout(r, 30));
  oneReadCalls = 0;
  gateNextRead = true;
  try {
    const [burstA, burstB] = await Promise.all([oneClient.state(), oneClient.state()]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(oneReadCalls, 1, "GET /api/web2/state must trigger one coin read, not two");
    assert.equal(burstA.view.coin?.available, true);
    assert.equal(burstA.view.coinUpkeep?.available, true);
    assert.equal(burstB.view.coin?.status, "not-set-up");
  } finally {
    gateNextRead = false;
    const done = releaseRead as (() => void) | null;
    done?.();
  }

  // 2. Returned server where chain already has a launch blocks coin-keep, coin-funds,
  //    coin-prepare-launch, and coin-skip with input without writing coin files on disk,
  //    while plain Skip still succeeds cleanly.
  const retDir = await makeTempDir(t, "wizard-coin-returned-guard-");
  const retChain = new TestCoinChain();
  let retOwner: Address | null = null;
  let retCommunity: Hex = FALLBACK_COMMUNITY;
  const retService = createServiceHarness(
    t,
    retDir,
    retChain,
    () => retOwner,
    () => retCommunity,
  );
  let retReadCalls = 0;
  const countingRetPort = {
    ...retService.owner,
    read: () => {
      retReadCalls++;
      return retService.owner.read();
    },
  };
  const fRet = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    returned: true,
    coin: countingRetPort,
    hasCoinStateOnDisk: async () =>
      lstat(coinRootPath(retDir)).then(
        () => true,
        (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
      ),
    checkReturnedCoinLaunch: async () => ({
      address: "0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1",
      rewards: "0xc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2",
      starter: networks.test.starters[0]!,
      signer: "0x1212121212121212121212121212121212121212",
      name: "Harbor Lights",
      symbol: "HARBOR",
      launchedAt: 1_793_552_400,
    }),
  });
  t.after(() => fRet.close());
  const retLive = await goLive(fRet);
  retOwner = retLive.selection!.controller.toLowerCase() as Address;
  retCommunity = retLive.selection!.communityId.toLowerCase() as Hex;
  const retClient = makeClient(fRet);
  const retSnap = await waitForCoinState(retClient);
  assert.equal(retSnap.view.coinUpkeep?.status, "key-missing");
  assert.equal(retSnap.view.coinUpkeep?.creationBlocked, true);
  assert.equal(retReadCalls, 0, "returned site without coin files must not call port.read()");

  for (const [action, payload] of [
    [
      "coin-keep",
      {
        draft: {
          name: "Second Coin",
          symbol: "SECOND",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      },
    ],
    ["coin-funds", { dollars: 50, what: "launch" }],
    [
      "coin-prepare-launch",
      {
        wish: {
          name: "Second Coin",
          symbol: "SECOND",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      },
    ],
    ["coin-skip", { input: { name: "Second Draft" } }],
  ] as const) {
    const err = await retClient
      .send(action, payload, retSnap)
      .then(() => assert.fail(`expected refusal on ${action}`), (e) => e);
    assert.equal((err as { status?: number }).status, 409);
    assert.equal((err as { code?: string }).code, "coin_key_missing_on_return");
  }
  await assert.rejects(() => lstat(coinRootPath(retDir)), /ENOENT/);

  // Plain Skip (no input) remains allowed and still creates zero coin files.
  const plainRetSkip = await retClient.send("coin-skip", {}, retSnap);
  assert.equal(plainRetSkip.view.coin?.stepSkipped, true);
  await assert.rejects(() => lstat(coinRootPath(retDir)), /ENOENT/);

  // 3. Returned server from a copy made BETWEEN saving the draft and launching
  //    (matching signer key, draft present, attempts table empty): existing
  //    recognition (coin.ts:102-108) takes over the live coin automatically so
  //    nobody is stuck.
  const draftOrigDir = await makeTempDir(t, "wizard-coin-draft-orig-");
  const draftReturnedDir = await makeTempDir(t, "wizard-coin-draft-returned-");
  const draftChain = new TestCoinChain();
  let draftOwner: Address | null = null;
  let draftCommunity: Hex = FALLBACK_COMMUNITY;
  let returnedCopyService: ReturnType<typeof createCommunityCoinService> | null = null;
  let draftCoinLaunchedOnChain = false;
  const fDraftRet = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    returned: true,
    coin: {
      read: () => returnedCopyService!.owner.read(),
      readPicture: (h) => returnedCopyService!.owner.readPicture(h),
      refresh: () => returnedCopyService!.owner.refresh(),
      estimate: (i) => returnedCopyService!.owner.estimate(i),
      keep: (i) => returnedCopyService!.owner.keep(i),
      skip: (i) => returnedCopyService!.owner.skip(i),
      funds: (i) => returnedCopyService!.owner.funds(i),
      forget: (i) => returnedCopyService!.owner.forget(i),
      prepareLaunch: (i) => returnedCopyService!.owner.prepareLaunch(i),
      confirmLaunch: () => returnedCopyService!.owner.confirmLaunch(),
      setRules: (i) => returnedCopyService!.owner.setRules(i),
      prepareAddMore: (i) => returnedCopyService!.owner.prepareAddMore(i),
      acknowledgeAdded: (i) => returnedCopyService!.owner.acknowledgeAdded(i),
      setDeliveryPaused: (i) => returnedCopyService!.owner.setDeliveryPaused(i),
      deliverNow: () => returnedCopyService!.owner.deliverNow(),
      reconcile: () => returnedCopyService!.owner.reconcile(),
    },
    hasCoinStateOnDisk: async () => Boolean(returnedCopyService),
    isLiveCoinCopied: async () => true,
    checkReturnedCoinLaunch: async () =>
      draftCoinLaunchedOnChain
        ? {
            address: "0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1",
            rewards: "0xc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2",
            starter: networks.test.starters[0]!,
            signer: draftChain.onChainSigner,
            name: "Harbor Lights",
            symbol: "HARBOR",
            launchedAt: draftChain.clock,
          }
        : null,
  });
  t.after(() => fDraftRet.close());
  const draftLive = await goLive(fDraftRet);
  draftOwner = draftLive.selection!.controller.toLowerCase() as Address;
  draftCommunity = draftLive.selection!.communityId.toLowerCase() as Hex;
  draftChain.setOwnerDollars(draftOwner, 60);

  // Step A: Original server saves the draft (no attempt yet) and gets copied.
  const stepAService = createServiceHarness(
    t,
    draftOrigDir,
    draftChain,
    () => draftOwner,
    () => draftCommunity,
  );
  await stepAService.owner.keep({
    draft: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: "",
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  const savedSigner = (await stepAService.owner.read()).signerAddress!;
  await stepAService.close();
  await cp(coinRootPath(draftOrigDir), coinRootPath(draftReturnedDir), {
    recursive: true,
  });

  // Step B: Original server later prepares & launches the coin on chain.
  const stepBService = createServiceHarness(
    t,
    draftOrigDir,
    draftChain,
    () => draftOwner,
    () => draftCommunity,
  );
  const launchedPrep = await stepBService.owner.prepareLaunch({
    wish: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: "",
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  await draftChain.executeLaunchCalls(launchedPrep.calls, draftOwner);
  draftCoinLaunchedOnChain = true;
  await stepBService.close();

  // Step C: Returned server boots with the pre-launch draft copy (same signer,
  // zero attempts rows): coin-return-check takes it over into live via coin.ts:102-108!
  returnedCopyService = createServiceHarness(
    t,
    draftReturnedDir,
    draftChain,
    () => draftOwner,
    () => draftCommunity,
  );
  const preTakeoverView = await returnedCopyService.owner.read();
  assert.equal(preTakeoverView.status, "not-finished");
  assert.equal(preTakeoverView.signerAddress, savedSigner);

  const draftRetClient = makeClient(fDraftRet);
  const draftInitial = await draftRetClient.state();
  const takenOver = await draftRetClient.send("coin-return-check", {}, draftInitial);
  assert.equal(takenOver.view.coinUpkeep?.status, "live");
  assert.equal(takenOver.view.coinUpkeep?.creationBlocked, false);
  assert.equal(takenOver.view.coinUpkeep?.returnCheck, "not-applicable");
  assert.equal(takenOver.view.coin?.status, "live");
  assert.equal(takenOver.view.coin?.coin?.symbol, "HARBOR");

  // 4. Returned server without coin files during an outage remembers the outage
  //    automatically, and recovers cleanly via explicit coin-return-check
  //    ("Try again") without needing a server restart.
  const outageDir = await makeTempDir(t, "wizard-coin-return-outage-");
  const outageChain = new TestCoinChain();
  let outageOwner: Address | null = null;
  let outageCommunity: Hex = FALLBACK_COMMUNITY;
  const outageService = createServiceHarness(
    t,
    outageDir,
    outageChain,
    () => outageOwner,
    () => outageCommunity,
  );
  let returnChainUp = false;
  let returnChainLooks = 0;
  const fOutage = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: false,
    returned: true,
    coin: outageService.owner,
    hasCoinStateOnDisk: async () => false,
    checkReturnedCoinLaunch: async () => {
      returnChainLooks++;
      if (!returnChainUp) throw new Error("rpc_down");
      return null;
    },
  });
  t.after(() => fOutage.close());
  const outageLive = await goLive(fOutage);
  outageOwner = outageLive.selection!.controller.toLowerCase() as Address;
  outageCommunity = outageLive.selection!.communityId.toLowerCase() as Hex;
  const outageClient = makeClient(fOutage);
  const outageSnap = await waitForCoinState(outageClient);
  assert.equal(outageSnap.view.coinUpkeep?.returnCheck, "chain-unreachable");
  assert.equal(outageSnap.view.coinUpkeep?.creationBlocked, true);
  assert.equal(returnChainLooks, 1);

  returnChainUp = true;
  const retriedSnap = await outageClient.send("coin-return-check", {}, outageSnap);
  assert.equal(retriedSnap.view.coinUpkeep?.returnCheck, "confirmed-absent");
  assert.equal(retriedSnap.view.coinUpkeep?.creationBlocked, false);
  assert.equal(returnChainLooks, 2);
});
