// Ways community coin upkeep can fail the operator:
// 1. Update, restore, or return-in-progress guards fail to hold deliveries, or
//    web2-return-hold.json wrongly holds coin payments.
// 2. Calling pause on a site without a live coin materializes coin files.
// 3. A live coin does not warn that the latest backup doesn't include it yet.
// 4. After a return, any non-live state (no files, bare key, draft, or attempt)
//    skips chain discovery, creates a second key, or wrongly calls a matching
//    existing key missing.
// 5. A silent or broken coin service delays GET /api/web2/state, hangs past 3 s,
//    collapses "unknown" into "not-set-up", or a coin-free site asks anything.
// 6. English server errors override Arabic text, or BackupCopy shows "two days"
//    when the real reason is an uncopied coin.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address } from "viem";
import { CommunityError } from "../../../packages/community/common.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../../../packages/community/owner-policy.ts";
import type {
  CommunityCoinOwnerPort,
  Web2CoinView,
} from "../../../deploy/linux/community-coin-port.ts";
import { RETURN_GUARD } from "../../../deploy/linux/maintenance-guard.ts";
import type { Web2ChainAuthority } from "../../../deploy/linux/web2-profile-authority.ts";
import { RETURN_HOLD } from "../../../services/return-hold-file.ts";
import { wizardInputs } from "../../../test/fixtures/web2-wizard-inputs.ts";
import { createWizardServer } from "../server/http.ts";
import {
  createWeb2CoinUpkeep,
  readCoinDeliveryHold,
  type Web2CoinReturnedFound,
} from "../server/web2-coin-upkeep.ts";
import {
  createWeb2Setup,
  type Web2Setup,
  type Web2WizardView,
} from "../server/web2-setup.ts";
import {
  coinUpkeepErrorMessage,
  coinUpkeepMessage,
  formatCoinChainSummary,
} from "../src/setup/coin-upkeep-locale.ts";
import { ownerNeeds } from "../src/setup/owner-needs.ts";
import { backupCopyProblem, coinUpkeepValue } from "../src/setup/settings-values.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

const SIGNER = "0x1212121212121212121212121212121212121212" as Address;
const OTHER_SIGNER = "0x3434343434343434343434343434343434343434" as Address;
const OWNER = "0x4444444444444444444444444444444444444444" as Address;
const COIN = "0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1" as Address;
const REWARDS = "0xc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2" as Address;
const STARTER = "0x85a24c57519ff931c7e3704d625b80db26ef2383" as Address;

const liveCoinSummary: NonNullable<Web2CoinView["coin"]> = {
  address: COIN,
  rewards: REWARDS,
  starter: STARTER,
  owner: OWNER,
  name: "Harbor Lights",
  symbol: "HARBOR",
  pictureHash: "",
  dollars: 50,
  perDay: 1000,
  streakEnabled: true,
  dailyMin: 1000,
  dailyMax: 2000,
  leastSwap: 10_000,
  coins: 50_000_000,
  launchedAt: 1_793_552_400,
};

function coinDouble(
  initial: Partial<Web2CoinView> = {},
  options: { confirmPromotesToLive?: boolean; fundsPromotesToLive?: boolean } = {},
) {
  let state: Web2CoinView = {
    available: true,
    network: "test",
    chainId: 6343,
    status: "not-set-up",
    stepSkipped: false,
    signerAddress: null,
    ownerAddress: OWNER,
    draft: null,
    skippedInput: null,
    coin: null,
    deliveryPaused: false,
    lastDelivery: null,
    ...initial,
  };
  let readCalls = 0;
  let setPausedCalls = 0;
  let deliverCalls = 0;
  let readThrows: Error | null = null;
  let readHangs = false;
  const fail = async (): Promise<never> => {
    throw new Error("unexpected_call");
  };
  const port: CommunityCoinOwnerPort = {
    read: async () => {
      readCalls++;
      if (readHangs) return new Promise<Web2CoinView>(() => {});
      if (readThrows) throw readThrows;
      return structuredClone(state);
    },
    readPicture: async () => null,
    refresh: fail,
    estimate: fail,
    keep: fail,
    skip: fail,
    funds: options.fundsPromotesToLive
      ? async () => {
          state = { ...state, status: "live", coin: liveCoinSummary };
          return {
            came: liveCoinSummary.coins,
            note: null,
            has: 0,
            fee: 0,
            missing: 0,
            pays: 0,
            address: OWNER,
            communityId: `0x${"bb".repeat(32)}` as const,
            network: "test",
            chainId: 6343,
          };
        }
      : fail,
    forget: fail,
    prepareLaunch: fail,
    confirmLaunch: async () => {
      if (options.confirmPromotesToLive) {
        state = { ...state, status: "live", coin: liveCoinSummary };
        return { live: true, coin: liveCoinSummary };
      }
      return { live: false, coin: null };
    },
    setRules: fail,
    prepareAddMore: fail,
    acknowledgeAdded: fail,
    setDeliveryPaused: async ({ paused }) => {
      setPausedCalls++;
      if (readHangs) return new Promise<{ deliveryPaused: boolean }>(() => {});
      state = { ...state, deliveryPaused: Boolean(paused) };
      return { deliveryPaused: state.deliveryPaused };
    },
    deliverNow: async () => {
      deliverCalls++;
      return { started: true, running: true, lastDelivery: state.lastDelivery };
    },
    reconcile: async () => ({
      signerAddress: state.signerAddress,
      onChainSigner: state.signerAddress,
      signerMatchesOnChain: state.signerAddress !== null,
      openSends: 0,
      settledCount: 1,
    }),
  };
  return {
    port,
    setState: (patch: Partial<Web2CoinView>) => {
      state = { ...state, ...patch };
    },
    setReadThrows: (error: Error | null) => {
      readThrows = error;
    },
    setReadHangs: (hangs: boolean) => {
      readHangs = hangs;
    },
    counts: () => ({ readCalls, setPausedCalls, deliverCalls }),
  };
}

test("disk delivery holds honor update, restore, and return-in-progress guards, but NOT web2-return-hold.json", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-coin-holds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plans = join(dir, "plans");
  const maintenance = join(dir, "maintenance");
  await mkdir(plans, { mode: 0o700 });
  await mkdir(maintenance, { mode: 0o700 });
  const roots = { configurationRoot: plans, maintenanceRoot: maintenance };

  assert.equal(await readCoinDeliveryHold(roots), null);

  await writeFile(
    join(plans, RETURN_HOLD),
    JSON.stringify({ schema: "pirate.community-return-hold/1", copySha256: "a".repeat(64), returnId: "b".repeat(64) }),
  );
  assert.equal(await readCoinDeliveryHold(roots), null);

  for (const phase of ["starting_predecessor", "prepared", "staged", "stopping", "rolling_back"]) {
    await writeFile(join(plans, "web2-upgrade-journal.json"), JSON.stringify({ phase }));
    assert.equal(await readCoinDeliveryHold(roots), null, phase);
  }
  for (const raw of [JSON.stringify({ phase: "stopped" }), JSON.stringify({ phase: "committed" }), "{bad"]) {
    await writeFile(join(plans, "web2-upgrade-journal.json"), raw);
    assert.equal(await readCoinDeliveryHold(roots), "upgrade");
  }
  await rm(join(plans, "web2-upgrade-journal.json"));

  await writeFile(join(plans, "web2-restore-journal.json"), JSON.stringify({ phase: "restoring" }));
  assert.equal(await readCoinDeliveryHold(roots), "restore");
  await rm(join(plans, "web2-restore-journal.json"));

  await writeFile(
    join(maintenance, "maintenance-guard.json"),
    JSON.stringify({ schema: RETURN_GUARD, copySha256: "c".repeat(64) }),
  );
  assert.equal(await readCoinDeliveryHold(roots), "return");
  await writeFile(join(maintenance, "maintenance-guard.json"), "{corrupt");
  assert.equal(await readCoinDeliveryHold(roots), "upgrade");
  await rm(join(maintenance, "maintenance-guard.json"));
  assert.equal(await readCoinDeliveryHold(roots), null);
});

test("pause/resume refuses when no coin is live (never materializing files), enforces holds on deliverNow, and tracks post-launch copy", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-coin-pause-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plans = join(dir, "plans");
  const maintenance = join(dir, "maintenance");
  await mkdir(plans, { mode: 0o700 });
  await mkdir(maintenance, { mode: 0o700 });

  const dbl = coinDouble({ status: "not-set-up" });
  let copied = false;
  const upkeep = createWeb2CoinUpkeep({
    coin: dbl.port,
    holdRoots: { configurationRoot: plans, maintenanceRoot: maintenance },
    isLiveCoinCopied: async () => copied,
  });

  // Initial snapshot before any refresh settles is explicitly "unknown", not "not-set-up".
  assert.equal(upkeep.snapshot().status, "unknown");

  await assert.rejects(upkeep.setPaused(true), (e: unknown) => e instanceof CommunityError && e.code === "coin_not_live");
  assert.equal(dbl.counts().setPausedCalls, 0);

  dbl.setState({ status: "live", signerAddress: SIGNER, coin: liveCoinSummary });
  const beforeCopy = await upkeep.refresh();
  assert.equal(beforeCopy.copyNeededAfterLaunch, true);
  assert.equal(beforeCopy.deliveryPaused, false);

  copied = true;
  const afterCopy = await upkeep.refresh();
  assert.equal(afterCopy.copyNeededAfterLaunch, false);

  assert.deepEqual(await upkeep.setPaused(true), { deliveryPaused: true });
  assert.equal(upkeep.snapshot().deliveryPaused, true);
  await assert.rejects(upkeep.deliverNow(), (e: unknown) => e instanceof CommunityError && e.code === "coin_delivery_paused");
  assert.equal(dbl.counts().deliverCalls, 0);

  assert.deepEqual(await upkeep.setPaused(false), { deliveryPaused: false });
  assert.equal(upkeep.snapshot().deliveryPaused, false);

  await writeFile(join(maintenance, "maintenance-guard.json"), JSON.stringify({ schema: RETURN_GUARD, copySha256: "a".repeat(64) }));
  await assert.rejects(upkeep.deliverNow(), (e: unknown) => e instanceof CommunityError && e.code === "coin_delivery_held");
  await rm(join(maintenance, "maintenance-guard.json"));
  await writeFile(join(plans, RETURN_HOLD), JSON.stringify({ schema: "pirate.community-return-hold/1", copySha256: "a".repeat(64), returnId: "b".repeat(64) }));
  await upkeep.deliverNow();
  assert.equal(dbl.counts().deliverCalls, 1);
});

test("after a return, EVERY non-live state checks the chain and compares any existing key before calling it missing", async () => {
  const foundCoin: Web2CoinReturnedFound = {
    address: COIN,
    rewards: REWARDS,
    starter: STARTER,
    signer: SIGNER,
    name: "Harbor Lights",
    symbol: "HARBOR",
    launchedAt: 1_793_552_400,
  };

  // 1. Pre-coin copy (no local key) + launch on chain -> key-missing, creation blocked.
  const dblMissing = coinDouble({ status: "not-set-up", signerAddress: null });
  const upkeepMissing = createWeb2CoinUpkeep({
    coin: dblMissing.port,
    returned: true,
    checkReturnedCoinLaunch: async () => foundCoin,
  });
  const viewMissing = await upkeepMissing.refresh();
  assert.equal(viewMissing.status, "key-missing");
  assert.equal(viewMissing.returnCheck, "coin-found-key-missing");
  assert.equal(viewMissing.error, "coin_key_missing_on_return");
  assert.equal(viewMissing.creationBlocked, true);
  await assert.rejects(
    upkeepMissing.assertCreationAllowed(),
    (e: unknown) => e instanceof CommunityError && e.code === "coin_key_missing_on_return",
  );

  // 2. Returned copy with a saved draft AND matching signer key -> NOT called key-missing!
  const dblDraftMatch = coinDouble({
    status: "not-finished",
    signerAddress: SIGNER,
    draft: { name: "Harbor Lights", symbol: "HARBOR", picture: "", dollars: 50, perDay: 1000, streak: true },
  });
  const upkeepDraftMatch = createWeb2CoinUpkeep({
    coin: dblDraftMatch.port,
    returned: true,
    checkReturnedCoinLaunch: async () => foundCoin,
  });
  const viewDraftMatch = await upkeepDraftMatch.refresh();
  assert.equal(viewDraftMatch.status, "not-finished");
  assert.equal(viewDraftMatch.returnCheck, "coin-found-key-matches");
  assert.equal(viewDraftMatch.creationBlocked, true);
  assert.deepEqual(viewDraftMatch.foundOnChain, foundCoin);
  await assert.rejects(
    upkeepDraftMatch.assertCreationAllowed(),
    (e: unknown) => e instanceof CommunityError && e.code === "coin_already_live",
  );

  // 2b. Returned copy made between saving the draft and launching (matching
  //     signer, draft present, no attempts row): existing coin.ts:102-108
  //     recognition via funds(draft.dollars, "launch") promotes directly to live!
  const dblDraftTakeover = coinDouble(
    {
      status: "not-finished",
      signerAddress: SIGNER,
      draft: { name: "Harbor Lights", symbol: "HARBOR", picture: "", dollars: 50, perDay: 1000, streak: true },
    },
    { fundsPromotesToLive: true },
  );
  const upkeepDraftTakeover = createWeb2CoinUpkeep({
    coin: dblDraftTakeover.port,
    returned: true,
    isLiveCoinCopied: async () => true,
    checkReturnedCoinLaunch: async () => foundCoin,
  });
  const viewDraftTakeover = await upkeepDraftTakeover.refresh();
  assert.equal(viewDraftTakeover.status, "live");
  assert.equal(viewDraftTakeover.returnCheck, "not-applicable");
  assert.equal(viewDraftTakeover.creationBlocked, false);

  // 3. Returned copy with bare initialized key (no draft) AND matching signer -> NOT called key-missing!
  const dblBareKeyMatch = coinDouble({ status: "not-set-up", signerAddress: SIGNER });
  const upkeepBareKeyMatch = createWeb2CoinUpkeep({
    coin: dblBareKeyMatch.port,
    returned: true,
    checkReturnedCoinLaunch: async () => foundCoin,
  });
  const viewBareKeyMatch = await upkeepBareKeyMatch.refresh();
  assert.equal(viewBareKeyMatch.returnCheck, "coin-found-key-matches");
  assert.notEqual(viewBareKeyMatch.status, "key-missing");

  // 4. Returned copy with matching key + prepared attempt -> confirmLaunch promotes directly to live!
  const dblAttemptMatch = coinDouble(
    { status: "not-finished", signerAddress: SIGNER },
    { confirmPromotesToLive: true },
  );
  const upkeepAttemptMatch = createWeb2CoinUpkeep({
    coin: dblAttemptMatch.port,
    returned: true,
    isLiveCoinCopied: async () => true,
    checkReturnedCoinLaunch: async () => foundCoin,
  });
  const viewPromoted = await upkeepAttemptMatch.refresh();
  assert.equal(viewPromoted.status, "live");
  assert.equal(viewPromoted.returnCheck, "not-applicable");

  // 5. Returned copy with a DIFFERENT key on disk -> truly key-missing!
  const dblWrongKey = coinDouble({ status: "not-finished", signerAddress: OTHER_SIGNER });
  const upkeepWrongKey = createWeb2CoinUpkeep({
    coin: dblWrongKey.port,
    returned: true,
    checkReturnedCoinLaunch: async () => foundCoin,
  });
  const viewWrongKey = await upkeepWrongKey.refresh();
  assert.equal(viewWrongKey.status, "key-missing");
  assert.equal(viewWrongKey.returnCheck, "coin-found-key-missing");

  // 6. Chain does not answer on a returned site WITH local coin state -> explicit
  //    "unknown" state and Check chain warning, nothing created until chain answers,
  //    and retries automatically with ordinary spacing (once a minute) instead of
  //    caching the failed look permanently.
  let chainUp = false;
  let draftChainCalls = 0;
  let clock = 1_000_000;
  const dblSilentChain = coinDouble({ status: "not-finished", signerAddress: SIGNER });
  const upkeepSilentChain = createWeb2CoinUpkeep({
    coin: dblSilentChain.port,
    returned: true,
    now: () => clock,
    checkReturnedCoinLaunch: async () => {
      draftChainCalls++;
      if (!chainUp) throw new Error("timeout");
      return null;
    },
  });
  const viewSilentChain = await upkeepSilentChain.refresh();
  assert.equal(viewSilentChain.status, "unknown");
  assert.equal(viewSilentChain.returnCheck, "chain-unreachable");
  assert.equal(viewSilentChain.creationBlocked, true);
  assert.equal(draftChainCalls, 1);
  assert.deepEqual(coinUpkeepValue(viewSilentChain, false), { text: "Check chain", warning: true });

  // Inside the 60 s retry spacing window, refresh does not hammer the chain.
  clock += 30_000;
  const stillWaiting = await upkeepSilentChain.refresh();
  assert.equal(draftChainCalls, 1);
  assert.equal(stillWaiting.returnCheck, "chain-unreachable");

  // Once the spacing window passes, a returned site WITH local coin files retries automatically.
  clock += 30_000;
  const retriedStillDown = await upkeepSilentChain.refresh();
  assert.equal(draftChainCalls, 2);
  assert.equal(retriedStillDown.returnCheck, "chain-unreachable");

  // Explicit creation guard still rejects while the chain is unreachable.
  await assert.rejects(
    upkeepSilentChain.assertCreationAllowed(),
    (e: unknown) => e instanceof CommunityError && e.code === "no_connection",
  );
  assert.equal(draftChainCalls, 3);

  // When the chain recovers and spacing passes, an automatic refresh settles it without manual restart.
  chainUp = true;
  clock += 60_000;
  const settledOnRetry = await upkeepSilentChain.refresh();
  assert.equal(draftChainCalls, 4);
  assert.equal(settledOnRetry.returnCheck, "confirmed-absent");
  assert.equal(settledOnRetry.foundOnChain, null);
  assert.equal(settledOnRetry.status, "not-finished");
  assert.equal(settledOnRetry.creationBlocked, false);

  // Once settled, subsequent automatic refreshes do not query the chain again.
  clock += 120_000;
  await upkeepSilentChain.refresh();
  assert.equal(draftChainCalls, 4);
  await upkeepSilentChain.assertCreationAllowed();
});

test("returned site without coin files looks at the chain once per start apart from the coin service, with no Settings warning for an unselected coin", async () => {
  const foundCoin: Web2CoinReturnedFound = {
    address: COIN,
    rewards: REWARDS,
    starter: STARTER,
    signer: SIGNER,
    name: "Harbor Lights",
    symbol: "HARBOR",
    launchedAt: 1_793_552_400,
  };

  // 1. Chain outage on a returned site without coin files: coin service is NEVER called,
  //    failed look is remembered for the whole start (even past retry spacing), creation
  //    stays blocked, and Settings shows "Not set up" with NO warning about a coin nobody chose.
  let outageChainCalls = 0;
  let outageClock = 1_000_000;
  const hungService = coinDouble();
  hungService.setReadHangs(true);
  const upkeepOutage = createWeb2CoinUpkeep({
    coin: hungService.port,
    returned: true,
    now: () => outageClock,
    hasCoinStateOnDisk: async () => false,
    checkReturnedCoinLaunch: async () => {
      outageChainCalls++;
      throw new Error("rpc_down");
    },
    readLimitMs: 120,
  });
  const firstOutage = await upkeepOutage.refresh();
  outageClock += 120_000;
  const secondOutage = await upkeepOutage.refresh();
  assert.equal(hungService.counts().readCalls, 0, "must stay completely apart from the coin service");
  assert.equal(outageChainCalls, 1, "failed look is remembered on a site without coin files");
  assert.equal(firstOutage.returnCheck, "chain-unreachable");
  assert.equal(secondOutage.returnCheck, "chain-unreachable");
  assert.equal(firstOutage.hasLocalState, false);
  assert.equal(firstOutage.creationBlocked, true);
  assert.deepEqual(ownerNeeds({ coinUpkeep: firstOutage } as never), []);
  assert.deepEqual(coinUpkeepValue(firstOutage, false), { text: "Not set up" });
  assert.deepEqual(coinUpkeepValue(firstOutage, true), { text: "غير مُعدّة" });
  await assert.rejects(
    upkeepOutage.assertCreationAllowed(),
    (e: unknown) => e instanceof CommunityError && e.code === "no_connection",
  );

  // 2. Chain answers cleanly with null: coin service never called, chain checked once.
  let absentChainCalls = 0;
  const upkeepAbsent = createWeb2CoinUpkeep({
    coin: hungService.port,
    returned: true,
    hasCoinStateOnDisk: async () => false,
    checkReturnedCoinLaunch: async () => {
      absentChainCalls++;
      return null;
    },
  });
  const absentView = await upkeepAbsent.refresh();
  await upkeepAbsent.refresh();
  assert.equal(hungService.counts().readCalls, 0);
  assert.equal(absentChainCalls, 1);
  assert.equal(absentView.status, "not-set-up");
  assert.equal(absentView.creationBlocked, false);
  assert.deepEqual(coinUpkeepValue(absentView, false), { text: "Not set up" });

  // 3. Chain finds a real launch without local files: coin service never called,
  //    Settings warns Key missing because this community DID launch a coin.
  const upkeepFound = createWeb2CoinUpkeep({
    coin: hungService.port,
    returned: true,
    hasCoinStateOnDisk: async () => false,
    checkReturnedCoinLaunch: async () => foundCoin,
  });
  const foundView = await upkeepFound.refresh();
  assert.equal(hungService.counts().readCalls, 0);
  assert.equal(foundView.status, "key-missing");
  assert.deepEqual(ownerNeeds({ coinUpkeep: foundView } as never), ["coin-upkeep"]);
  assert.deepEqual(coinUpkeepValue(foundView, false), { text: "Key missing", warning: true });
});

test("real createWeb2Setup + createWizardServer never waits for a silent coin service on GET /api/web2/state, times out to unknown, and coin-free asks nothing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-coin-silent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Coin-free non-returned site asks nothing of the coin service or chain.
  let chainAsked = 0;
  const silentCoinFree = coinDouble();
  silentCoinFree.setReadHangs(true);
  const coinFreeUpkeep = createWeb2CoinUpkeep({
    coin: silentCoinFree.port,
    hasCoinStateOnDisk: async () => false,
    checkReturnedCoinLaunch: async () => {
      chainAsked++;
      return null;
    },
    readLimitMs: 100,
  });
  const coinFreeView = await coinFreeUpkeep.refresh();
  assert.equal(coinFreeView.available, true);
  assert.equal(coinFreeView.status, "not-set-up");
  assert.equal(silentCoinFree.counts().readCalls, 0);
  assert.equal(chainAsked, 0);

  // 2. Real createWeb2Setup (exposing both triggerCoinUpkeepRefresh and refreshCoinUpkeep)
  //    mounted on the real createWizardServer with a completely silent (never-resolving)
  //    coin service: GET /api/web2/state returns immediately without waiting for the 1.5 s
  //    deadline, proving http.ts uses the non-blocking refresh path.
  const wizardDir = join(dir, "wizard-live");
  await mkdir(wizardDir, { mode: 0o700 });
  const communityId = `0x${"bb".repeat(32)}` as const;
  const selectionDigest = `0x${"aa".repeat(32)}` as const;
  const sidecar = {
    schema: "pirate.web2-signing-sidecar/1",
    selection: {
      grant: { schema: "pirate.owner-budget-grant/1" },
      selectionDigest,
      scope: { chainId: 6343, communityId, ownerWallet: OWNER },
    },
    custodyBindingDigest: `0x${"cc".repeat(32)}`,
    authorization: {
      schema: "pirate.owner-publishing-authorization/2",
      communityId,
      ownerWallet: OWNER,
      policy: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      validFrom: 1,
      expiresAt: 9_999_999_999,
    },
    accepted: null,
    attachmentPending: false,
    attachment: null,
  };
  await writeFile(join(wizardDir, "web2-signing-selection.json"), JSON.stringify(sidecar) + "\n", { mode: 0o600 });
  await writeFile(join(wizardDir, "web2-signing-sidecar.json"), JSON.stringify(sidecar) + "\n", { mode: 0o600 });

  const silentLive = coinDouble({ status: "live", signerAddress: SIGNER, coin: liveCoinSummary });
  silentLive.setReadHangs(true);
  const baseInputs = await wizardInputs();
  const chainAuthority: Web2ChainAuthority = {
    client: {} as Web2ChainAuthority["client"],
    deployment: {
      ...baseInputs.policy.deployment,
      deploymentBlock: String(baseInputs.policy.deployment.deploymentBlock),
    },
    registrar: baseInputs.policy.registrar,
    registrarRevision: 3n,
    maxSafeBlockAgeSeconds: 600n,
    now: () => BigInt(Math.floor(Date.now() / 1000)),
    send: async () => {
      throw new Error("unexpected_rpc");
    },
  };
  const realWeb2 = await createWeb2Setup(wizardDir, {
    ...baseInputs,
    publishing: { chain: chainAuthority, grants: {} as never },
    coin: silentLive.port,
    hasCoinStateOnDisk: async () => true,
    coinReadLimitMs: 1_500,
  });
  assert.equal(realWeb2.snapshot().publishing?.live, true);

  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    { web2: realWeb2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const client = createWeb2WizardClient((input, init) =>
    fetch(origin + String(input), {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), origin },
    }),
  );

  // GET /api/web2/state must return immediately without awaiting the 1.5 s hung coin read.
  const started = Date.now();
  const immediate = await client.state();
  const elapsedMs = Date.now() - started;
  assert.ok(elapsedMs < 500, `GET /api/web2/state waited ${elapsedMs}ms for a silent coin service`);
  assert.equal(immediate.view.coinUpkeep?.status, "unknown");
  assert.equal(immediate.view.coinUpkeep?.available, false);
  assert.ok(silentLive.counts().readCalls >= 1, "beside-it refresh must have started against the silent service");

  // A bounded beside-it refresh and operator actions time out cleanly to explicit "unknown" / coin_unavailable.
  const fastTimeout = createWeb2CoinUpkeep({
    coin: silentLive.port,
    hasCoinStateOnDisk: async () => true,
    readLimitMs: 80,
  });
  const settled = await fastTimeout.refresh();
  assert.equal(settled.status, "unknown");
  assert.equal(settled.available, false);
  assert.equal(settled.error, "coin_unavailable");
  await assert.rejects(
    fastTimeout.setPaused(true),
    (e: unknown) => e instanceof CommunityError && e.code === "coin_unavailable",
  );
});

test("HTTP coin upkeep routes work end-to-end and degrade cleanly on service error", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-coin-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dbl = coinDouble({ status: "live", signerAddress: SIGNER, coin: liveCoinSummary });
  const upkeep = createWeb2CoinUpkeep({
    coin: dbl.port,
    isLiveCoinCopied: async () => true,
  });
  await upkeep.refresh();

  const makeView = (): Web2WizardView =>
    ({
      schema: "pirate.web2-wizard-view/1",
      revision: 1,
      phase: "running",
      busy: false,
      recipients: [],
      coinUpkeep: upkeep.snapshot(),
    }) as unknown as Web2WizardView;

  const web2 = {
    snapshot: () => makeView(),
    triggerCoinUpkeepRefresh: () => upkeep.triggerRefresh(),
    send: async (action: string) => {
      if (action === "coin-delivery-pause") {
        const res = await upkeep.setPaused(true);
        return { ...makeView(), outcome: { action: "coin-delivery-pause", state: "paused", deliveryPaused: res.deliveryPaused } };
      }
      if (action === "coin-delivery-resume") {
        const res = await upkeep.setPaused(false);
        return { ...makeView(), outcome: { action: "coin-delivery-resume", state: "resumed", deliveryPaused: res.deliveryPaused } };
      }
      if (action === "coin-delivery-reconcile") {
        const res = await upkeep.reconcile();
        return { ...makeView(), outcome: { action: "coin-delivery-reconcile", state: "reconciled", ...res } };
      }
      throw new CommunityError("unknown_web2_action", 404);
    },
  } as unknown as Web2Setup;

  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    { web2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const client = createWeb2WizardClient((input, init) =>
    fetch(origin + String(input), {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), origin },
    }),
  );

  const first = await client.state();
  assert.equal(first.view.coinUpkeep?.status, "live");
  assert.equal(first.view.coinUpkeep?.deliveryPaused, false);

  const paused = await client.send("coin-delivery-pause", {}, first);
  assert.equal(paused.view.coinUpkeep?.deliveryPaused, true);
  assert.equal(paused.view.outcome?.action, "coin-delivery-pause");

  const reconciled = await client.send("coin-delivery-reconcile", {}, paused);
  assert.equal(reconciled.view.outcome?.action, "coin-delivery-reconcile");
  if (reconciled.view.outcome?.action === "coin-delivery-reconcile") {
    assert.equal(reconciled.view.outcome.signerMatchesOnChain, true);
    assert.equal(reconciled.view.outcome.settledCount, 1);
  }

  const resumed = await client.send("coin-delivery-resume", {}, reconciled);
  assert.equal(resumed.view.coinUpkeep?.deliveryPaused, false);

  dbl.setReadThrows(new CommunityError("coin_key_missing", 503));
  await upkeep.refresh();
  const degraded = await client.state();
  assert.equal(degraded.view.coinUpkeep?.available, false);
  assert.equal(degraded.view.coinUpkeep?.status, "unknown");
  assert.equal(degraded.view.coinUpkeep?.error, "coin_key_missing");
});

test("ownerNeeds, BackupCopy coinMissing reason, and Arabic error localization behave accurately", () => {
  const base = {
    available: true,
    network: "test" as const,
    chainId: 6343,
    status: "not-set-up" as const,
    coin: null,
    foundOnChain: null,
    returnCheck: "not-applicable" as const,
    creationBlocked: false,
    deliveryPaused: false,
    deliveryHeld: false,
    deliveryHoldReason: null,
    copyNeededAfterLaunch: false,
    lastDelivery: null,
  };
  assert.deepEqual(ownerNeeds({ coinUpkeep: base } as never), []);
  assert.deepEqual(coinUpkeepValue(base, false), { text: "Not set up" });
  assert.deepEqual(coinUpkeepValue(base, true), { text: "غير مُعدّة" });

  // Explicit "unknown" state never forces Settings open.
  const checking = { ...base, available: false, status: "unknown" as const };
  assert.deepEqual(ownerNeeds({ coinUpkeep: checking } as never), []);
  assert.deepEqual(coinUpkeepValue(checking, false), { text: "Checking…" });
  assert.deepEqual(coinUpkeepValue(checking, true), { text: "جارٍ التحقّق…" });

  // Live coin needing backup copy opens Settings warning.
  const copyNeeded = { ...base, status: "live" as const, coin: liveCoinSummary, copyNeededAfterLaunch: true };
  assert.deepEqual(ownerNeeds({ coinUpkeep: copyNeeded } as never), ["coin-upkeep"]);
  assert.equal(coinUpkeepValue(copyNeeded, false).warning, true);
  assert.equal(coinUpkeepValue(copyNeeded, true).warning, true);

  // Returned site with matching key opens Settings with Found on chain (NOT Key missing).
  const keyMatches = { ...base, status: "not-finished" as const, returnCheck: "coin-found-key-matches" as const, creationBlocked: true };
  assert.deepEqual(ownerNeeds({ coinUpkeep: keyMatches } as never), ["coin-upkeep"]);
  assert.deepEqual(coinUpkeepValue(keyMatches, false), { text: "Found on chain", warning: true });
  assert.deepEqual(coinUpkeepValue(keyMatches, true), { text: "موجودة على السلسلة", warning: true });

  // Returned site with missing key opens Settings warning.
  const keyMissing = { ...base, status: "key-missing" as const, returnCheck: "coin-found-key-missing" as const, creationBlocked: true };
  assert.deepEqual(ownerNeeds({ coinUpkeep: keyMissing } as never), ["coin-upkeep"]);
  assert.deepEqual(coinUpkeepValue(keyMissing, false), { text: "Key missing", warning: true });
  assert.deepEqual(coinUpkeepValue(keyMissing, true), { text: "المفتاح مفقود", warning: true });

  // Backup copy page explains an uncopied coin truthfully instead of claiming two days without a backup.
  const coinMissingEn = backupCopyProblem({ at: Date.now() - 60_000, overdue: true, coinMissing: true }, false);
  const coinMissingAr = backupCopyProblem({ at: Date.now() - 60_000, overdue: true, coinMissing: true }, true);
  assert.equal(coinMissingEn, "The latest backup doesn’t include your coin yet. Ask your server operator.");
  assert.equal(coinMissingAr, "لا تتضمن أحدث نسخة احتياطية عملتك بعد. اسأل مشغّل الخادم.");
  assert.ok(!coinMissingEn.includes("two days"));

  // English server error corrections never cover Arabic text.
  const arErr = coinUpkeepErrorMessage("ar", "coin_unavailable", "actionFailed", "The coin service isn’t available right now. Try again.");
  assert.equal(arErr, "خدمة العملة غير متاحة الآن. حاول مرة أخرى.");
  assert.equal(/[A-Za-z]/.test(arErr), false);
  const arUnknownCode = coinUpkeepErrorMessage("ar", "something_unexpected", "reconcileFailed", "English server text");
  assert.equal(arUnknownCode, coinUpkeepMessage("ar", "reconcileFailed"));
  assert.equal(/[A-Za-z]/.test(arUnknownCode), false);
  assert.equal(
    coinUpkeepErrorMessage("en", "coin_unavailable", "actionFailed", "The coin service isn’t available right now. Try again."),
    "The coin service isn’t available right now. Try again.",
  );

  // Chain reconciliation summary uses plain owner-facing words in EN and AR.
  assert.equal(
    formatCoinChainSummary({ signerMatchesOnChain: true, openSends: 0 }, "en"),
    "Everything matches",
  );
  assert.equal(
    formatCoinChainSummary({ signerMatchesOnChain: true, openSends: 0 }, "ar"),
    "كل شيء متطابق",
  );
  assert.equal(
    formatCoinChainSummary({ signerMatchesOnChain: false, openSends: 0 }, "en"),
    "This server’s key doesn’t match the coin. Restore a newer backup copy or ask your server operator.",
  );
  assert.equal(
    formatCoinChainSummary({ signerMatchesOnChain: false, openSends: 0 }, "ar"),
    "مفتاح هذا الخادم لا يطابق العملة. استعد نسخة احتياطية أحدث أو اسأل مشغّل الخادم.",
  );
});
