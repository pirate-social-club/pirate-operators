// Ways community coin upkeep can fail the operator:
// 1. Update, restore, or return-in-progress guards fail to hold deliveries, or
//    web2-return-hold.json wrongly holds coin payments (audit point 3).
// 2. Calling pause on a site without a live coin materializes coin files.
// 3. A live coin does not warn that a backup copy is needed immediately after
//    launch (audit point 4).
// 4. After a return without coin state, a second key or launch is allowed when
//    the chain already has a launch or does not answer (audit point 4).
// 5. A broken or silent coin service holds up GET /api/web2/state or setup.
// 6. English or Arabic upkeep strings are missing or mishandle a state.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address } from "viem";
import { CommunityError } from "../../../packages/community/common.ts";
import type {
  CommunityCoinOwnerPort,
  Web2CoinView,
} from "../../../deploy/linux/community-coin-port.ts";
import { RETURN_GUARD } from "../../../deploy/linux/maintenance-guard.ts";
import { RETURN_HOLD } from "../../../services/return-hold-file.ts";
import { createWizardServer } from "../server/http.ts";
import {
  createWeb2CoinUpkeep,
  readCoinDeliveryHold,
  type Web2CoinReturnedFound,
} from "../server/web2-coin-upkeep.ts";
import type { Web2Setup, Web2WizardView } from "../server/web2-setup.ts";
import { coinUpkeepMessage } from "../src/setup/coin-upkeep-locale.ts";
import { ownerNeeds } from "../src/setup/owner-needs.ts";
import { coinUpkeepValue } from "../src/setup/settings-values.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

const SIGNER = "0x1212121212121212121212121212121212121212" as Address;
const OWNER = "0x4444444444444444444444444444444444444444" as Address;
const COIN = "0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1" as Address;
const REWARDS = "0xc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2" as Address;
const STARTER = "0x85a24c57519ff931c7e3704d625b80db26ef2383" as Address;

function coinDouble(initial: Partial<Web2CoinView> = {}) {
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
  let setPausedCalls = 0;
  let deliverCalls = 0;
  let readThrows: Error | null = null;
  const fail = async (): Promise<never> => {
    throw new Error("unexpected_call");
  };
  const port: CommunityCoinOwnerPort = {
    read: async () => {
      if (readThrows) throw readThrows;
      return structuredClone(state);
    },
    refresh: fail,
    estimate: fail,
    keep: fail,
    skip: fail,
    funds: fail,
    forget: fail,
    prepareLaunch: fail,
    confirmLaunch: fail,
    setRules: fail,
    prepareAddMore: fail,
    acknowledgeAdded: fail,
    setDeliveryPaused: async ({ paused }) => {
      setPausedCalls++;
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
    counts: () => ({ setPausedCalls, deliverCalls }),
  };
}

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

test("disk delivery holds honor update, restore, and return-in-progress guards, but NOT web2-return-hold.json", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-coin-holds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plans = join(dir, "plans");
  const maintenance = join(dir, "maintenance");
  await mkdir(plans, { mode: 0o700 });
  await mkdir(maintenance, { mode: 0o700 });
  const roots = { configurationRoot: plans, maintenanceRoot: maintenance };

  assert.equal(await readCoinDeliveryHold(roots), null);

  // Audit point 3: web2-return-hold.json (return-hold.ts) does NOT hold coin payments.
  await writeFile(
    join(plans, RETURN_HOLD),
    JSON.stringify({ schema: "pirate.community-return-hold/1", copySha256: "a".repeat(64), returnId: "b".repeat(64) }),
  );
  assert.equal(await readCoinDeliveryHold(roots), null);

  // Old-version upgrade phases hold nothing.
  for (const phase of ["starting_predecessor", "prepared", "staged", "stopping", "rolling_back"]) {
    await writeFile(join(plans, "web2-upgrade-journal.json"), JSON.stringify({ phase }));
    assert.equal(await readCoinDeliveryHold(roots), null, phase);
  }
  // Cutover phases and malformed journals hold as "upgrade".
  for (const raw of [JSON.stringify({ phase: "stopped" }), JSON.stringify({ phase: "committed" }), "{bad"]) {
    await writeFile(join(plans, "web2-upgrade-journal.json"), raw);
    assert.equal(await readCoinDeliveryHold(roots), "upgrade");
  }
  await rm(join(plans, "web2-upgrade-journal.json"));

  // Restore journal holds as "restore".
  await writeFile(join(plans, "web2-restore-journal.json"), JSON.stringify({ phase: "restoring" }));
  assert.equal(await readCoinDeliveryHold(roots), "restore");
  await rm(join(plans, "web2-restore-journal.json"));

  // Active return maintenance guard holds as "return" until finishCommunityReturn removes it.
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

  // Never calls coin.setDeliveryPaused when status is not-set-up.
  await assert.rejects(upkeep.setPaused(true), (e: unknown) => e instanceof CommunityError && e.code === "coin_not_live");
  assert.equal(dbl.counts().setPausedCalls, 0);

  // Switch to live coin: immediately requires a backup copy until copied is true.
  dbl.setState({ status: "live", signerAddress: SIGNER, coin: liveCoinSummary });
  const beforeCopy = await upkeep.refresh();
  assert.equal(beforeCopy.copyNeededAfterLaunch, true);
  assert.equal(beforeCopy.deliveryPaused, false);

  copied = true;
  const afterCopy = await upkeep.refresh();
  assert.equal(afterCopy.copyNeededAfterLaunch, false);

  // Pause stops deliverNow; resume re-enables it.
  assert.deepEqual(await upkeep.setPaused(true), { deliveryPaused: true });
  assert.equal(upkeep.snapshot()?.deliveryPaused, true);
  await assert.rejects(upkeep.deliverNow(), (e: unknown) => e instanceof CommunityError && e.code === "coin_delivery_paused");
  assert.equal(dbl.counts().deliverCalls, 0);

  assert.deepEqual(await upkeep.setPaused(false), { deliveryPaused: false });
  assert.equal(upkeep.snapshot()?.deliveryPaused, false);

  // Active return maintenance guard blocks deliverNow; web2-return-hold.json does not.
  await writeFile(join(maintenance, "maintenance-guard.json"), JSON.stringify({ schema: RETURN_GUARD, copySha256: "a".repeat(64) }));
  await assert.rejects(upkeep.deliverNow(), (e: unknown) => e instanceof CommunityError && e.code === "coin_delivery_held");
  await rm(join(maintenance, "maintenance-guard.json"));
  await writeFile(join(plans, RETURN_HOLD), JSON.stringify({ schema: "pirate.community-return-hold/1", copySha256: "a".repeat(64), returnId: "b".repeat(64) }));
  await upkeep.deliverNow();
  assert.equal(dbl.counts().deliverCalls, 1);
});

test("after a return without coin state, checks chain first and never creates a second key when found or silent (audit point 4)", async () => {
  const foundCoin: Web2CoinReturnedFound = {
    address: COIN,
    rewards: REWARDS,
    starter: STARTER,
    name: "Harbor Lights",
    symbol: "HARBOR",
    launchedAt: 1_793_552_400,
  };

  // 1. Launch already exists on chain -> key-missing state, creation blocked.
  const dblFound = coinDouble({ status: "not-set-up" });
  const upkeepFound = createWeb2CoinUpkeep({
    coin: dblFound.port,
    returned: true,
    checkReturnedCoinLaunch: async () => foundCoin,
  });
  const viewFound = await upkeepFound.refresh();
  assert.equal(viewFound.status, "key-missing");
  assert.equal(viewFound.error, "coin_key_missing_on_return");
  assert.equal(viewFound.creationBlocked, true);
  assert.deepEqual(viewFound.foundOnChain, foundCoin);
  await assert.rejects(
    upkeepFound.assertCreationAllowed(),
    (e: unknown) => e instanceof CommunityError && e.code === "coin_key_missing_on_return",
  );

  // 2. Chain does not answer -> nothing created, refuses with no_connection until chain answers.
  let chainUp = false;
  const dblSilent = coinDouble({ status: "not-set-up" });
  const upkeepSilent = createWeb2CoinUpkeep({
    coin: dblSilent.port,
    returned: true,
    checkReturnedCoinLaunch: async () => {
      if (!chainUp) throw new Error("timeout");
      return null;
    },
  });
  const viewSilent = await upkeepSilent.refresh();
  assert.equal(viewSilent.status, "not-set-up");
  assert.equal(viewSilent.returnCheck, "chain-unreachable");
  assert.equal(viewSilent.creationBlocked, true);
  await assert.rejects(
    upkeepSilent.assertCreationAllowed(),
    (e: unknown) => e instanceof CommunityError && e.code === "no_connection",
  );

  // 3. Chain answers cleanly with null -> confirmed absent, creation allowed.
  chainUp = true;
  const checked = await upkeepSilent.checkReturnLaunch();
  assert.equal(checked.returnCheck, "confirmed-absent");
  assert.equal(checked.foundOnChain, null);
  assert.equal(upkeepSilent.snapshot()?.creationBlocked, false);
  await upkeepSilent.assertCreationAllowed();
});

test("a broken coin service degrades cleanly without blocking GET /api/web2/state, and HTTP coin upkeep routes work end-to-end", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-coin-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dbl = coinDouble({ status: "live", signerAddress: SIGNER, coin: liveCoinSummary });
  const upkeep = createWeb2CoinUpkeep({
    coin: dbl.port,
    isLiveCoinCopied: async () => true,
  });

  const makeView = (): Web2WizardView =>
    ({
      schema: "pirate.web2-wizard-view/1",
      revision: 1,
      phase: "running",
      busy: false,
      recipients: [],
      coinUpkeep: upkeep.snapshot() ?? undefined,
    }) as unknown as Web2WizardView;

  const web2 = {
    snapshot: () => makeView(),
    refreshCoinUpkeep: async () => {
      await upkeep.refresh();
    },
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

  // Normal state + pause + reconcile + resume over real loopback HTTP.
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

  // Coin service failure never holds up GET /api/web2/state.
  dbl.setReadThrows(new CommunityError("coin_key_missing", 503));
  const degraded = await client.state();
  assert.equal(degraded.view.coinUpkeep?.available, false);
  assert.equal(degraded.view.coinUpkeep?.error, "coin_key_missing");
});

test("ownerNeeds keeps upgraded coin-free sites on the finished page, while flagging key-missing and post-launch copy, in EN and AR", () => {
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
  // Upgraded site with no coin: Settings is NOT forced open; row says "Not set up".
  assert.deepEqual(ownerNeeds({ coinUpkeep: base } as never), []);
  assert.deepEqual(coinUpkeepValue(base, false), { text: "Not set up" });
  assert.deepEqual(coinUpkeepValue(base, true), { text: "غير مُعدّة" });

  // Live coin needing an immediate backup copy opens Settings warning.
  const copyNeeded = { ...base, status: "live" as const, coin: liveCoinSummary, copyNeededAfterLaunch: true };
  assert.deepEqual(ownerNeeds({ coinUpkeep: copyNeeded } as never), ["coin-upkeep"]);
  assert.equal(coinUpkeepValue(copyNeeded, false).warning, true);
  assert.equal(coinUpkeepValue(copyNeeded, true).warning, true);

  // Returned site with coin found on chain and missing key opens Settings warning.
  const keyMissing = { ...base, status: "key-missing" as const, returnCheck: "coin-found-key-missing" as const, creationBlocked: true };
  assert.deepEqual(ownerNeeds({ coinUpkeep: keyMissing } as never), ["coin-upkeep"]);
  assert.deepEqual(coinUpkeepValue(keyMissing, false), { text: "Key missing", warning: true });
  assert.deepEqual(coinUpkeepValue(keyMissing, true), { text: "المفتاح مفقود", warning: true });

  // Verify English and Arabic pause/resume strings interpolate cleanly.
  assert.ok(coinUpkeepMessage("en", "copyNeededAlert", { symbol: "$HARBOR" }).includes("$HARBOR"));
  assert.ok(coinUpkeepMessage("ar", "copyNeededAlert", { symbol: "$HARBOR" }).includes("$HARBOR"));
});
