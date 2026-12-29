import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { keccak256, numberToHex, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CommunityError, hashText, object } from "../packages/community/common.ts";
import type { RewardSources, RewardsProfile } from "../packages/rewards/contracts.ts";
import { drawingAuthority, drawingSender, drawingSigner, type DrawingSender } from "../packages/rewards/drawing-sender.ts";
import { anchorWallet, groupAnchors, openingCommitment } from "../packages/rewards/group-anchors.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { ManagedDrawings } from "../packages/rewards/drawings.ts";
import { rewardsCommunityApi } from "../services/rewards-community-api.ts";
import { manualRewardsFixture, rewardHash, rewardTestProfile } from "./manual-rewards-fixture.ts";

// The mounted operator route, the real sender and the real chain reader over an
// in-memory chain. The key is a throwaway constant for bytes that go nowhere.
const key = hashText("pirate drawing sender fixture, never funded");
const wallet = privateKeyToAccount(key).address.toLowerCase() as Hex;
const MINUTE = 60000;
const quicknet = { numerator: "1", denominator: "2", prizeAtomic: "500",
  delayMs: 10 * MINUTE, sealMarginMs: MINUTE, verifierCodeHash: rewardHash(11) };
const group = { mode: "quicknet-6343" as const, ticketWallet: "", quicknet };

interface Mined { hash: Hex; nonce: number; data: Hex; raw?: string; block?: number; reverted?: boolean }

async function installation(overrides: Partial<RewardsProfile> = { ...group, drawingWallet: wallet }) {
  const f = await manualRewardsFixture(overrides);
  const url = (name: string) => new URL("../apps/community-wizard/infra/migrations/" + name, import.meta.url);
  for (const file of [new URL("./fixtures/quicknet-slots.sql", import.meta.url),
    url("0014_reward_closure_snapshots.sql"), url("0032_drawing_sender.sql")])
    await f.db.prepare((await readFile(file, "utf8")).trim()).run();

  const profile = f.store.profile, sender = anchorWallet(profile);
  const blocks = [{ ms: f.now() - MINUTE, txs: [] as Mined[] }];
  const chain: {
    drop: boolean; lost: boolean; revert: boolean; pruned: boolean; safeLag: number; count: number; baseFee: number;
    hideTxByHash?: { hash: Hex; after: number };
    earlyTx?: "null" | "ff";
    corruptTx?: (tx: Record<string, unknown>) => void;
    corruptReceipt?: (receipt: Record<string, unknown>) => void;
  } = { drop: false, lost: false, revert: false, pruned: false, safeLag: 0, count: 7, baseFee: 1_000_000 };
  let pool: Mined[] = [];
  const sends: string[] = [];
  const mine = (extra: Mined[] = []) => {
    const txs = [...extra, ...pool.filter((tx) => !extra.some((e) => e.nonce === tx.nonce))];
    pool = [];
    for (const tx of txs) { assert.equal(tx.nonce, chain.count++); tx.block = blocks.length; }
    blocks.push({ ms: f.now(), txs });
  };
  const block = (n: number) => ({ number: numberToHex(n), hash: rewardHash(5000 + n), baseFeePerGas: numberToHex(chain.baseFee),
    timestamp: numberToHex(Math.floor(blocks[n].ms / 1000)), transactions: blocks[n].txs.map((tx) => tx.hash) });
  const rpc: typeof fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const latest = blocks.length - 1, safe = Math.max(0, latest - chain.safeLag);
    const find = () => [...blocks.flatMap((b) => b.txs), ...pool].find((tx) => tx.hash === params[0]);
    const place = (tx: Mined) => ({ from: sender, to: sender,
      blockNumber: tx.block === undefined ? null : numberToHex(tx.block),
      blockHash: tx.block === undefined ? null : rewardHash(5000 + tx.block),
      transactionIndex: tx.block === undefined ? null : numberToHex(blocks[tx.block].txs.indexOf(tx)) });
    let result: unknown = null;
    switch (method) {
      case "eth_chainId": result = "0x18c7"; break;
      case "eth_getCode": result = "0x"; break;
      case "eth_call": result = "0x" + "1".padStart(64, "0"); break;
      case "eth_getBalance": result = "0xde0b6b3a7640000"; break;
      case "eth_estimateGas": result = "0x10000"; break;
      case "eth_getBlockByNumber":
        result = block(params[0] === "safe" ? safe : params[0] === "latest" ? latest : Number(params[0]));
        if (params[1]) object(result).transactions = blocks[Number(params[0])].txs.map((tx) => ({
          ...place(tx), hash: tx.hash, nonce: numberToHex(tx.nonce), input: tx.data, value: "0x0", type: "0x2" }));
        break;
      case "eth_getTransactionCount": {
        assert.equal(params[0], sender);
        const after = params[1] === "latest" || params[1] === "pending" ? latest : Number(params[1]);
        if (chain.pruned && after < safe) throw Error("missing trie node");
        const later = blocks.slice(after + 1).reduce((n, b) => n + b.txs.length, 0);
        result = numberToHex(chain.count - later + (params[1] === "pending" ? pool.length : 0));
        break;
      }
      case "eth_getTransactionByHash": {
        const tx = find();
        const hidden = tx && chain.hideTxByHash?.hash === tx.hash && chain.hideTxByHash.after-- <= 0;
        if (tx && !hidden) {
          const reply: Record<string, unknown> = { ...place(tx), hash: tx.hash, chainId: "0x18c7", value: "0x0",
            nonce: numberToHex(tx.nonce), input: tx.data };
          if (chain.earlyTx) {
            reply.blockHash = chain.earlyTx === "ff" ? `0x${"f".repeat(64)}` : null;
            reply.blockNumber = null;
            reply.transactionIndex = null;
          }
          if (tx.nonce === 8) chain.corruptTx?.(reply);
          result = reply;
        }
        break;
      }
      case "eth_getTransactionReceipt": {
        const tx = find();
        if (tx?.block !== undefined) {
          const reply: Record<string, unknown> = { ...place(tx), transactionHash: tx.hash, status: tx.reverted ? "0x0" : "0x1" };
          if (tx.nonce === 8) chain.corruptReceipt?.(reply);
          result = reply;
        }
        break;
      }
      case "eth_sendRawTransaction": {
        const raw = params[0] as Hex, tx = parseTransaction(raw), hash = keccak256(raw);
        // The exact bytes must already be durable when they reach the network.
        assert.equal(await f.db.prepare("SELECT raw FROM reward_drawing_intents WHERE hash=?")
          .bind(hash).first("raw"), raw);
        sends.push(raw);
        assert.ok(tx.nonce !== undefined && tx.data);
        if (tx.maxFeePerGas! < chain.baseFee) throw Error("max fee per gas less than block base fee");
        if (!chain.drop && tx.nonce >= chain.count && !pool.some((p) => p.hash === hash))
          pool.push({ hash, raw, nonce: tx.nonce, data: tx.data, reverted: chain.revert });
        if (chain.lost || chain.drop) throw Error("connection lost with " + raw);
        result = hash;
        break;
      }
      default: assert.fail("unexpected method " + method);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  };

  const pin = profile.resultSourceHash;
  const real = profile.drawingWallet === undefined ? undefined : drawingSender(profile, {
    authorize: drawingAuthority(f.db, profile), sign: drawingSigner(wallet, () => key), now: f.now }, rpc);
  const signer: { use?: DrawingSender; prepared: { kind: string; nonce: string }[] } = { use: real, prepared: [] };
  const sources = (): RewardSources => ({
    ...f.sources, resultSources: { accepted: [pin], current: pin },
    closure: {
      requires: () => true, verify: async () => {},
      scan: async () => ({ entries: [], captured: new Set<string>(), evidence: {
        chainId: 6343, cutoffNumber: "120", cutoffHash: rewardHash(51), cutoffTimestampSeconds: "1",
        sources: [{ sourceHash: pin, policyEvidenceHash: rewardHash(1) }] } }),
    },
    quicknet: {
      chain: { ...f.chain, balanceAt: async () => "500" }, ...groupAnchors(profile, rpc),
      ...(signer.use ? { drawingSender: {
        ...(real?.remainingDrawings ? { remainingDrawings: real.remainingDrawings } : {}),
        ...(real?.outpriced ? { outpriced: real.outpriced } : {}),
        prepare: (input) => { signer.prepared.push(input); return signer.use!.prepare(input); },
        submit: (input) => signer.use!.submit(input),
      } satisfies DrawingSender } : {}),
      verifyRound: async (round) => ({ chainId: 6343, round, signature: "0x" + "aa".repeat(48),
        blockNumber: "1", blockHash: rewardHash(50), timestampMs: f.now(), verifierCodeHash: rewardHash(11),
        verified: true, chainOutput: rewardHash(4) }),
    },
  });
  const deposit = rewardHash(80);
  f.transfers.set(deposit, { ...f.receipt(deposit, profile.payoutWallet, "500"),
    sender: profile.operatorWallet, blockNumber: "90" });
  await f.payments.fund("funding_001", deposit, 2, {
    kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0" });

  const context = { communityId: rewardHash(700) as Hex, origin: "https://community.example" };
  const session = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
  for (const i of [0, 2]) await f.db.prepare(
    `INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,
      csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)`,
  ).bind(hashText(session[i]), context.communityId, context.origin, f.principals[i].accountId,
    "binding_" + i, "csrf_" + i, Date.now() + 1000000).run();
  const call = async (method: string, path: string, body?: object, status = 200, as = 2) => {
    const headers = new Headers({ origin: context.origin, "content-type": "application/json",
      ...(as < 0 ? {} : { cookie: "__Host-community_session=" + session[as], "x-csrf-token": "csrf_" + as }) });
    let response;
    try {
      response = await rewardsCommunityApi(new Request(context.origin + "/api/operator/rewards" + path,
        { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }), {
        db: f.db, profile, chain: f.chain, verification: f.provider, sources: sources(), now: f.now,
        songs: async () => [500, 501].map((n) => ({ songKey: rewardHash(n), title: "Fixture " + n })),
      }, context, new Headers());
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
      response = Response.json({ error: error.code }, { status: error.status });
    }
    const text = await response!.text();
    assert.equal(response!.status, status, method + " " + path + " " + text);
    for (const raw of sends) assert.ok(!text.includes(raw.slice(2)), "signed bytes in a response");
    return object(JSON.parse(text));
  };
  const act = (action: string, offerId = "drawing_01", status = 200) =>
    call("POST", "/drawings", { action, offerId }, status);
  // A fresh instance each time, as after a restart.
  const tick = () => new ManagedDrawings(f.store, sources(), f.now).tick();
  const opensAt = f.now() + 40 * MINUTE;
  const terms = { offerId: "drawing_01", songKey: rewardHash(500), opensAt, cutoffAt: opensAt + 30 * MINUTE };
  const beforeMs = terms.cutoffAt + 9 * MINUTE;
  const open = (extra: object = {}, status = 200) =>
    call("POST", "/drawings", { action: "open", ...terms, ...extra }, status);
  const held = () => f.db.prepare("SELECT reserved_atomic FROM reward_inventory").first("reserved_atomic");
  const intents = async () => (await f.db.prepare(
    "SELECT kind,nonce,hash FROM reward_drawing_intents ORDER BY CAST(nonce AS INTEGER)").all()).results;
  const at = (ms: number) => { f.setNow(ms); mine(); };
  const attached = async () => {
    await open();
    mine();
    assert.equal((await act("recover")).phase, "open");
    assert.equal(await held(), "500");
  };
  const sealing = async () => { await attached(); at(terms.cutoffAt); await act("close"); };
  // The pair and the reserve are usable again, on the next two nonces.
  const reopens = async (nonce: string) => {
    const opensAt = f.now() + 30 * MINUTE;
    const next = await open({ offerId: "drawing_02", songKey: rewardHash(501), opensAt,
      cutoffAt: opensAt + 30 * MINUTE });
    assert.equal(next.phase, "opening");
    assert.equal((await intents()).at(-1)?.nonce, nonce);
  };
  const foreign = (nonce: number, data: Hex = "0x") =>
    mine([{ hash: rewardHash(666) as Hex, nonce, data }]);
  return { ...f, call, act, open, tick, foreign, sources, terms, beforeMs, held, intents, at, mine, chain, sends, signer, real,
    attached, sealing, reopens };
}

const suite = (name: string, run: (f: Awaited<ReturnType<typeof installation>>) => Promise<void>) =>
  test(name, { timeout: 120000 }, async () => {
    const f = await installation();
    try { await run(f); } finally { await f.dispose(); }
  });

suite("a managed drawing opens once from two tabs, seals, settles and frees the pair", async (f) => {
  const { call, act, open, terms } = f;
  await call("GET", "/drawings", undefined, 401, -1);
  await call("GET", "/drawings", undefined, 403, 0);
  await call("POST", "/drawings", { action: "open", ...terms }, 403, 0);
  const current = await call("GET", "/drawings");
  assert.equal(current.phase, "idle");
  assert.equal(current.next, "open");
  assert.deepEqual(current.gas, { address: wallet, remaining: 74074 });
  assert.equal(f.signer.prepared.length, 0);
  const overview = await call("GET", "");
  assert.equal(overview.managedDrawings, true);
  assert.equal(overview.mode, "quicknet-6343");
  await open({ round: "1" }, 400);
  await open({ songKey: rewardHash(999) }, 409);
  await open({ opensAt: f.now() + 30 * MINUTE - 1 }, 409);
  // A month too late: nobody could cancel it, and it would hold up every other one.
  const fortnight = 14 * 24 * 60 * MINUTE;
  assert.equal((await open({ cutoffAt: f.now() + fortnight + 1 }, 409)).error, "reward_drawing_too_far");
  assert.deepEqual(await f.intents(), []);

  const [a, b] = await Promise.all([open(), open()]);
  assert.equal(a.phase, "opening");
  assert.equal(a.sealBeforeMs, f.beforeMs);
  assert.deepEqual(b, a);
  assert.equal((await f.intents()).length, 1);
  assert.equal(new Set(f.sends).size, 1);
  await open({ cutoffAt: terms.cutoffAt + MINUTE }, 409);
  await open({ offerId: "drawing_02", songKey: rewardHash(501) }, 409);

  // Mined but not yet safe is not an outcome.
  f.chain.safeLag = 1;
  f.mine();
  assert.equal((await act("recover")).next, "wait");
  assert.equal(await f.held(), "0");
  f.chain.safeLag = 0;
  f.setNow(terms.opensAt - MINUTE); // a retry is exempt from the lead time
  assert.equal((await open()).phase, "open");
  assert.equal(await f.held(), "500");
  await act("close", "drawing_01", 409);

  f.at(terms.cutoffAt);
  const before = [f.sends.length, f.signer.prepared.length, await f.intents()];
  // The schedule owns a due step. The operator is asked only when it is overdue.
  assert.equal((await call("GET", "/drawings")).next, "wait");
  f.setNow(terms.cutoffAt + 2 * MINUTE);
  assert.equal((await call("GET", "/drawings")).next, "close");
  assert.deepEqual([f.sends.length, f.signer.prepared.length, await f.intents()], before);
  for (const [path, body] of [["/offers/reserve", {}], ["/offers", {}], ["/offers/resolve-missed", {}],
    ["/offers/drawing_01/seal-plan", {}], ["/offers/drawing_01/confirm-seal", { sealHash: rewardHash(1) }],
    ["/offers/drawing_01/close", {}], ["/offers/drawing_01/settle", {}]] as const)
    assert.equal((await call("POST", path, body, 409)).error, "reward_drawing_managed");

  const tabs = await Promise.all([act("close"), act("close")]);
  assert.deepEqual(tabs.map((s) => s.phase), ["sealing", "sealing"]);
  assert.equal(new Set(f.sends).size, 2);
  f.mine();
  assert.equal((await act("recover")).phase, "sealed");
  await act("settle", "drawing_01", 409);
  f.at(f.beforeMs + 2 * MINUTE);
  assert.equal((await call("GET", "/drawings")).next, "wait");
  f.at(f.beforeMs + 4 * MINUTE);
  assert.equal((await call("GET", "/drawings")).next, "settle");
  assert.equal((await act("settle")).phase, "settled");
  assert.deepEqual(await act("settle"), await call("GET", "/drawings"));
  assert.deepEqual((await f.intents()).map((i) => [i.kind, i.nonce]), [["open", "7"], ["seal", "8"]]);
  assert.deepEqual(f.signer.prepared.filter((p) => p.kind === "miss"), []);
});

suite("scheduled ticks alone carry one opened drawing to settlement and open no other", async (f) => {
  assert.deepEqual(await f.tick(), { phase: "idle", next: "open" });
  assert.deepEqual(f.signer.prepared, []);
  f.chain.drop = true;
  await f.open();
  f.chain.drop = false;
  await f.tick();
  f.mine();
  const pair = () => Promise.all([f.tick(), f.tick()]);
  assert.deepEqual((await pair()).map((s) => s.phase), ["open", "open"]);
  assert.equal(await f.held(), "500");
  f.at(f.terms.cutoffAt - 1000);
  assert.equal((await f.tick()).next, "wait");
  f.at(f.terms.cutoffAt);
  assert.deepEqual((await pair()).map((s) => s.phase), ["sealing", "sealing"]);
  f.mine();
  assert.deepEqual((await pair()).map((s) => s.phase), ["sealed", "sealed"]);
  assert.equal((await f.tick()).next, "wait");
  f.at(f.beforeMs + 2 * MINUTE);
  assert.deepEqual((await pair()).map((s) => s.phase), ["settled", "settled"]);
  f.at(f.now() + 24 * 60 * MINUTE);
  assert.equal((await f.tick()).phase, "settled");
  assert.equal(new Set(f.sends).size, 2);
  assert.deepEqual((await f.intents()).map((i) => [i.kind, i.nonce]), [["open", "7"], ["seal", "8"]]);
});

suite("ticks that resume after the deadline release the prize", async (f) => {
  await f.attached();
  f.at(f.beforeMs + 60 * MINUTE);
  assert.equal((await f.tick()).phase, "sealing");
  f.mine();
  assert.equal((await f.tick()).phase, "missed");
  assert.equal((await f.tick()).phase, "missed");
  assert.equal(await f.held(), "0");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open", "miss"]);
});

suite("a lost reply or dropped broadcast resends the same bytes", async (f) => {
  f.chain.drop = true;
  assert.equal((await f.open()).phase, "opening");
  await f.act("recover");
  f.chain.drop = false;
  f.chain.lost = true; // accepted, but the reply never arrives
  await f.act("recover");
  assert.equal(f.sends.length, 3);
  assert.equal(new Set(f.sends).size, 1);
  assert.equal(f.signer.prepared.length, 1);
  assert.equal((await f.call("GET", "/drawings")).next, "wait");
  f.setNow(f.now() + 2 * MINUTE);
  assert.equal((await f.call("GET", "/drawings")).next, "recover");
  f.mine();
  assert.equal((await f.act("recover")).phase, "open");
});

suite("an expired stored opening is resent, holds no funds and is released at the deadline", async (f) => {
  f.chain.drop = true;
  await f.open();
  f.at(f.terms.opensAt + 1000);
  f.chain.drop = false;
  await f.tick(); // the stored opening still has to spend its nonce
  assert.equal(new Set(f.sends).size, 1);
  f.mine();
  assert.equal((await f.tick()).next, "wait");
  f.at(f.beforeMs - 1000);
  await f.act("recover");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open"]);
  assert.equal(await f.held(), "0");
  f.at(f.beforeMs);
  await f.tick(); // only now may the marker be signed
  f.mine();
  assert.equal((await f.tick()).phase, "missed");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open", "miss"]);
  assert.equal(await f.held(), "0");
  await f.reopens("9");
});

suite("a missed close releases the prize only after the seal deadline", async (f) => {
  await f.attached();
  f.at(f.terms.opensAt + MINUTE);
  await f.act("recover");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open"]);
  f.setNow(f.beforeMs); // our clock is past it, the safe chain is not
  await f.act("recover");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open"]);
  assert.equal(await f.held(), "500");
  f.at(f.beforeMs);
  assert.equal((await f.act("recover")).phase, "sealing");
  f.mine();
  assert.equal((await f.act("recover")).phase, "missed");
  assert.equal(await f.held(), "0");
  await f.reopens("9");
});

suite("a timely seal confirmed late is kept and never voided", async (f) => {
  f.chain.lost = true;
  await f.sealing();
  f.at(f.terms.cutoffAt + MINUTE);
  f.at(f.beforeMs + 5 * MINUTE);
  const [opening, seal] = await f.intents();
  const { terms_json } = (await f.db.prepare(
    "SELECT terms_json FROM reward_drawing_intents WHERE kind='open'").first<{ terms_json: string }>())!;
  await assert.rejects(new RewardOffers(f.store, f.sources(), f.now).resolveMissed(
    { ...JSON.parse(terms_json), purchaseHash: opening.hash }, String(seal.hash)), /reward_anchor_disposition/);
  assert.equal(await f.held(), "500");
  assert.equal((await f.act("recover")).phase, "sealed");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open", "seal"]);
  assert.equal((await f.act("settle")).phase, "settled");
});

suite("an expired stored seal is reused, never replaced by a miss, and judged by its receipt", async (f) => {
  await f.attached();
  f.at(f.terms.cutoffAt);
  f.chain.drop = true;
  await f.act("close");
  f.chain.drop = false;
  f.at(f.beforeMs);
  // Past the deadline every caller finds the stored seal and sends it again.
  await Promise.all([f.tick(), f.tick(), f.act("recover"), f.act("close")]);
  assert.equal(new Set(f.sends).size, 2);
  assert.deepEqual(f.signer.prepared.map((p) => p.kind).filter((k) => k === "miss"), []);
  f.mine();
  assert.equal((await f.act("recover")).phase, "missed");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open", "seal"]);
  assert.equal(await f.held(), "0");
  await f.reopens("9");
});

// Whatever was sent: one content for each nonce, and never above the ceiling.
const onlyFeesDiffer = (sends: string[]) => {
  const contents = new Map<number, string>();
  for (const raw of sends) {
    const { hash: _hash, r: _r, s: _s, v: _v, yParity: _y, maxFeePerGas, maxPriorityFeePerGas, ...content } =
      parseTransaction(raw as Hex) as Record<string, unknown>;
    assert.ok((maxFeePerGas as bigint) <= 300_000_000n);
    assert.ok(((maxPriorityFeePerGas as bigint | undefined) ?? 0n) <= 1n);
    const text = JSON.stringify(content, (_key, value) => typeof value === "bigint" ? String(value) : value);
    const nonce = content.nonce as number;
    assert.equal(contents.get(nonce) ?? text, text);
    contents.set(nonce, text);
  }
};

for (const late of [false, true]) {
  suite("a seal the base fee has passed is sent again at a higher fee " + (late ? "after" : "before") + " the deadline", async (f) => {
    await f.attached();
    f.at(f.terms.cutoffAt);
    f.chain.drop = true;
    await f.act("close");
    f.chain.drop = false;
    const [, first] = await f.intents();
    const data = parseTransaction(f.sends.at(-1) as Hex).data;
    // Above every fee the service may pay: refused by name, and nothing changes.
    f.chain.baseFee = 300_000_001;
    if (late) f.at(f.beforeMs);
    assert.equal((await f.act("recover", "drawing_01", 503)).error, "drawing_fee_ceiling");
    assert.deepEqual((await f.intents())[1], first);
    f.chain.baseFee = 30_000_001;
    f.mine();
    await Promise.all([f.tick(), f.act("recover")]);
    const [, second] = await f.intents();
    assert.deepEqual([second.kind, second.nonce], ["seal", "8"]);
    assert.notEqual(second.hash, first.hash);
    const sent = parseTransaction(f.sends.at(-1) as Hex);
    assert.deepEqual([sent.nonce, sent.data, sent.maxFeePerGas], [8, data, 300_000_000n]);
    assert.equal(new Set(f.sends).size, 3); // opening, seal, one replacement
    onlyFeesDiffer(f.sends);
    f.mine();
    assert.equal((await f.tick()).phase, late ? "missed" : "sealed");
    if (late) {
      assert.equal(await f.held(), "0");
      f.chain.baseFee = 1_000_000;
      await f.reopens("9");
    }
  });
}

for (const late of [false, true]) {
  suite("a first seal mined instead of its replacement " + (late ? "after the deadline is a miss" : "in time still counts"), async (f) => {
    await f.attached();
    f.at(f.terms.cutoffAt);
    f.chain.drop = true;
    await f.act("close");
    const [, first] = await f.intents();
    const { data } = parseTransaction(f.sends.at(-1) as Hex);
    f.chain.baseFee = 30_000_001;
    f.mine();
    await f.tick(); // signs and sends the replacement, which the network drops
    const [, second] = await f.intents();
    assert.notEqual(second.hash, first.hash);
    // Too high for the replacement as well: refused, and no third signature.
    f.chain.baseFee = 300_000_001;
    f.mine();
    assert.equal((await f.act("recover", "drawing_01", 503)).error, "drawing_fee_ceiling");
    assert.deepEqual((await f.intents())[1], second);
    onlyFeesDiffer(f.sends);
    f.chain.baseFee = 1_000_000;
    if (late) f.setNow(f.beforeMs);
    f.mine([{ hash: first.hash as Hex, nonce: 8, data: data! }]);
    assert.equal((await f.tick()).phase, late ? "missed" : "sealed");
    const evidence = JSON.parse((await f.store.offer("drawing_01")).settlement_evidence!);
    assert.equal((late ? evidence.second : evidence.seal).transactionHash, first.hash);
    assert.equal(await f.held(), late ? "0" : "500");
  });

  suite("an opening the base fee has passed is sent again, and counts when " + (late ? "the first" : "the second") + " is mined", async (f) => {
    f.chain.drop = true;
    await f.open();
    const [first] = await f.intents();
    const { data } = parseTransaction(f.sends.at(-1) as Hex);
    f.chain.drop = late;
    f.chain.baseFee = 30_000_001;
    f.mine();
    await f.tick();
    const [second] = await f.intents();
    assert.deepEqual([second.kind, second.nonce], ["open", "7"]);
    assert.notEqual(second.hash, first.hash);
    assert.equal(new Set(f.sends).size, 2);
    onlyFeesDiffer(f.sends);
    f.mine(late ? [{ hash: first.hash as Hex, nonce: 7, data: data! }] : []);
    assert.equal((await f.tick()).phase, "open");
    assert.equal((await f.call("GET", "/drawings")).phase, "open");
    assert.equal((await f.store.offer("drawing_01")).purchase_hash, late ? first.hash : second.hash);
    assert.equal(await f.held(), "500");
  });
}

suite("the pair and its signed opening commit together or not at all", async (f) => {
  await f.db.prepare(`CREATE TRIGGER fail_intent BEFORE INSERT ON reward_drawing_intents
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`).run();
  await assert.rejects(f.open(), /disk full/);
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM reward_anchor_slots").first("n"), 0);
  assert.deepEqual(f.sends, []);
  await f.db.prepare("DROP TRIGGER fail_intent").run();
  assert.equal((await f.open()).phase, "opening");
});

suite("a crash between storing and sending resumes with the stored bytes", async (f) => {
  const real = f.real!;
  const crash = { ...real, submit: async () => { throw Error("process ended"); } };
  f.signer.use = crash;
  await f.open();
  assert.deepEqual(f.sends, []);
  const [opening] = await f.intents();
  // A restarted signer that refuses to sign can still resend.
  f.signer.use = { ...real, prepare: async () => assert.fail("signed twice") };
  await Promise.all([f.tick(), f.open(), f.act("recover")]);
  f.mine();
  assert.equal((await f.tick()).phase, "open");
  f.at(f.terms.cutoffAt);
  f.signer.use = crash;
  await f.tick();
  assert.equal(new Set(f.sends).size, 1);
  f.signer.use = { ...real, prepare: async () => assert.fail("signed twice") };
  await Promise.all([f.tick(), f.act("close")]);
  f.mine();
  assert.equal((await f.tick()).phase, "sealed");
  const all = await f.intents();
  assert.equal(all[0].hash, opening.hash);
  assert.deepEqual(all.map((i) => i.kind), ["open", "seal"]);
  assert.equal(new Set(f.sends).size, 2);
});

suite("a canonical revert of the seal releases the prize", async (f) => {
  await f.attached();
  f.at(f.terms.cutoffAt);
  f.chain.revert = true;
  await f.act("close");
  f.mine();
  assert.equal((await f.act("recover")).phase, "missed");
  assert.equal(await f.held(), "0");
  f.chain.revert = false;
  await f.reopens("9");
});

suite("a foreign seal nonce blocks, then releases the prize on proof alone", async (f) => {
  await f.attached();
  f.at(f.terms.opensAt + MINUTE);
  f.foreign(8);
  f.chain.pruned = true; // no account history, so no proof of what spent it
  const seen = await f.call("GET", "/drawings");
  assert.deepEqual([seen.phase, seen.next], ["blocked", "recover"]);
  await assert.rejects(f.tick());
  assert.equal(await f.held(), "500");
  f.chain.pruned = false;
  for (let i = 0; i < 9; i++) f.mine();
  assert.equal((await f.tick()).phase, "missed");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open"]);
  assert.equal(await f.held(), "0");
  await f.reopens("9");
});

for (const carries of ["another roster", "the frozen commitment"]) {
  suite("a timely foreign transaction with " + carries + " in the seal window", async (f) => {
    await f.attached();
    f.at(f.terms.cutoffAt);
    f.chain.drop = true;
    await f.act("close");
    const seal = await f.db.prepare("SELECT commitment FROM reward_drawing_intents WHERE kind='seal'")
      .first<string>("commitment");
    const valid = carries === "the frozen commitment";
    f.foreign(8, (valid ? seal : rewardHash(5)) as Hex);
    f.at(f.beforeMs + 5 * MINUTE);
    if (valid) {
      assert.equal((await f.tick()).phase, "settled");
      assert.equal(JSON.parse((await f.store.offer("drawing_01")).settlement_evidence!)
        .seal.transactionHash, rewardHash(666));
    } else {
      // Any timely 32-byte self-call that is not our seal always holds, even with an own seal intent.
      await assert.rejects(f.tick(), /reward_seal_found_on_chain/);
      assert.deepEqual(
        await f.call("GET", "/drawings").then((s) => [s.phase, s.next, s.reason]),
        ["blocked", "wait", "seal_on_chain"],
      );
      assert.equal(await f.held(), "500");
    }
  });
}

suite("a timely on-chain seal after a copy return holds the round instead of marking it missed", async (f) => {
  await f.attached();
  // Live server closed and sealed in time; restored copy still sees state='open' with no seal intent.
  f.at(f.terms.cutoffAt + MINUTE);
  f.foreign(8, rewardHash(99) as Hex);
  f.at(f.beforeMs + 5 * MINUTE);

  const seen = await f.call("GET", "/drawings");
  assert.deepEqual([seen.phase, seen.next, seen.reason], ["blocked", "wait", "seal_on_chain"]);
  await assert.rejects(f.tick(), /reward_seal_found_on_chain/);
  assert.equal((await f.act("recover", "drawing_01", 409)).error, "reward_seal_found_on_chain");

  const [opening] = await f.intents();
  const { terms_json } = (await f.db.prepare(
    "SELECT terms_json FROM reward_drawing_intents WHERE kind='open'",
  ).first<{ terms_json: string }>())!;
  await assert.rejects(
    new RewardOffers(f.store, f.sources(), f.now).resolveMissed(
      { ...JSON.parse(terms_json), purchaseHash: opening.hash },
      rewardHash(666),
    ),
    /reward_anchor_disposition/,
  );
  assert.equal((await f.store.offer("drawing_01")).state, "open");
  assert.equal(await f.held(), "500");

  // Silent or pruned chain also waits and never marks the round missed.
  f.chain.pruned = true;
  await assert.rejects(f.tick());
  assert.equal((await f.store.offer("drawing_01")).state, "open");
  assert.equal(await f.held(), "500");
});

suite("a timely on-chain seal before the deadline stops a restored copy from re-closing", async (f) => {
  await f.attached();
  f.at(f.terms.cutoffAt + MINUTE);
  f.foreign(8, rewardHash(99) as Hex);
  f.at(f.terms.cutoffAt + 2 * MINUTE);

  const seen = await f.call("GET", "/drawings");
  assert.deepEqual([seen.phase, seen.next, seen.reason], ["blocked", "wait", "seal_on_chain"]);
  await assert.rejects(f.tick(), /reward_seal_found_on_chain/);
  assert.equal((await f.store.offer("drawing_01")).state, "open");
  assert.equal(await f.held(), "500");
});

suite("a restored open copy holds when the original seal is mined but unsafe, then safe", async (f) => {
  await f.attached();
  f.at(f.terms.cutoffAt + MINUTE);
  f.chain.safeLag = 1;
  f.foreign(8, rewardHash(99) as Hex);
  f.setNow(f.terms.cutoffAt + 2 * MINUTE);

  // Nonce 8 is used on latest but not yet safe: must not close or sign.
  const waiting = await f.call("GET", "/drawings");
  assert.deepEqual([waiting.phase, waiting.next], ["blocked", "wait"]);
  assert.equal((await f.tick()).phase, "blocked");
  assert.equal((await f.store.offer("drawing_01")).state, "open");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open"]);
  assert.equal(await f.held(), "500");

  // Once the block becomes safe, the timely seal holds the round with seal_on_chain.
  f.chain.safeLag = 0;
  const held = await f.call("GET", "/drawings");
  assert.deepEqual([held.phase, held.next, held.reason], ["blocked", "wait", "seal_on_chain"]);
  await assert.rejects(f.tick(), /reward_seal_found_on_chain/);
  assert.equal((await f.store.offer("drawing_01")).state, "open");
  assert.equal(await f.held(), "500");
});

for (const [label, badInput] of [
  ["odd-length hex", "0x123"],
  ["missing input", null],
] as const) {
  suite("malformed seal transaction input (" + label + ") waits and never marks missed", async (f) => {
    await f.attached();
    f.at(f.terms.cutoffAt + MINUTE);
    f.foreign(8, badInput as unknown as Hex);
    f.at(f.beforeMs + 5 * MINUTE);
    await assert.rejects(f.tick(), /reward_anchor_receipt/);
    assert.equal((await f.store.offer("drawing_01")).state, "open");
    assert.equal(await f.held(), "500");
  });
}

suite("an ordinary round on a quiet chain still closes and seals on the first cutoff tick", async (f) => {
  await f.attached();
  f.at(f.terms.cutoffAt);
  const sealing = await f.tick();
  assert.equal(sealing.phase, "sealing");
  assert.equal((await f.store.offer("drawing_01")).state, "closed");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open", "seal"]);
  f.mine();
  assert.equal((await f.tick()).phase, "sealed");
});

suite("every missing or malformed transaction or receipt field waits and never marks no_prize", async (f) => {
  await f.attached();
  f.at(f.terms.cutoffAt + MINUTE);
  f.foreign(8, rewardHash(99) as Hex);
  f.at(f.beforeMs + 5 * MINUTE);
  const txMutations: [string, (tx: Record<string, unknown>) => void][] = [
    ["tx.chainId missing", (tx) => { delete tx.chainId; }],
    ["tx.chainId malformed", (tx) => { tx.chainId = "0x1"; }],
    ["tx.hash missing", (tx) => { delete tx.hash; }],
    ["tx.from missing", (tx) => { delete tx.from; }],
    ["tx.from malformed", (tx) => { tx.from = "0x1234"; }],
    ["tx.to missing", (tx) => { delete tx.to; }],
    ["tx.to null without contractAddress", (tx) => { tx.to = null; }],
    ["tx.to malformed", (tx) => { tx.to = "0x1234"; }],
    ["tx.value missing", (tx) => { delete tx.value; }],
    ["tx.value malformed", (tx) => { tx.value = "0x00"; }],
    ["tx.value > 256 bits", (tx) => { tx.value = "0x1" + "0".repeat(64); }],
    ["tx.input missing", (tx) => { delete tx.input; }],
    ["tx.input malformed", (tx) => { tx.input = "0x123"; }],
    ["tx.nonce missing", (tx) => { delete tx.nonce; }],
    ["tx.nonce malformed", (tx) => { tx.nonce = "0x08"; }],
    ["tx.nonce > 256 bits", (tx) => { tx.nonce = "0x1" + "0".repeat(64); }],
    ["tx.blockNumber missing", (tx) => { delete tx.blockNumber; }],
    ["tx.blockNumber malformed", (tx) => { tx.blockNumber = "not-hex"; }],
    ["tx.blockHash missing", (tx) => { delete tx.blockHash; }],
    ["tx.blockHash malformed", (tx) => { tx.blockHash = "0x1234"; }],
    ["tx.transactionIndex missing", (tx) => { delete tx.transactionIndex; }],
    ["tx.transactionIndex malformed", (tx) => { tx.transactionIndex = "0x99"; }],
  ];
  for (const [label, mutate] of txMutations) {
    f.chain.corruptTx = mutate;
    f.chain.corruptReceipt = label === "tx.to missing"
      ? (r) => { delete r.to; }
      : label === "tx.to null without contractAddress"
        ? (r) => { r.to = null; }
        : undefined;
    await assert.rejects(f.tick(), /reward_anchor_/, label);
    assert.equal((await f.store.offer("drawing_01")).state, "open", label);
    assert.equal(await f.held(), "500", label);
  }
  f.chain.corruptTx = undefined;
  const receiptMutations: [string, (r: Record<string, unknown>) => void][] = [
    ["receipt.transactionHash missing", (r) => { delete r.transactionHash; }],
    ["receipt.status missing", (r) => { delete r.status; }],
    ["receipt.status malformed", (r) => { r.status = "0x2"; }],
    ["receipt.from missing", (r) => { delete r.from; }],
    ["receipt.to missing", (r) => { delete r.to; }],
    ["receipt.to malformed", (r) => { r.to = "0x1234"; }],
    ["receipt.blockNumber missing", (r) => { delete r.blockNumber; }],
    ["receipt.blockNumber > 256 bits", (r) => { r.blockNumber = "0x1" + "0".repeat(64); }],
    ["receipt.blockHash missing", (r) => { delete r.blockHash; }],
    ["receipt.transactionIndex missing", (r) => { delete r.transactionIndex; }],
    ["receipt.transactionIndex > 256 bits", (r) => { r.transactionIndex = "0x1" + "0".repeat(64); }],
  ];
  for (const [label, mutate] of receiptMutations) {
    f.chain.corruptReceipt = mutate;
    await assert.rejects(f.tick(), /reward_anchor_/, label);
    assert.equal((await f.store.offer("drawing_01")).state, "open", label);
    assert.equal(await f.held(), "500", label);
  }
  f.chain.corruptReceipt = undefined;
});

suite("a spent nonce returning foreign without proof holds and never closes, and a post-spend close holds", async (f) => {
  await f.attached();
  f.at(f.terms.cutoffAt + MINUTE);
  f.foreign(8, rewardHash(99) as Hex);
  f.at(f.terms.cutoffAt + 2 * MINUTE);

  // Spender finds hash (1st lookup succeeds), then sight(nonce, hash) gets null -> foreign without proof.
  f.chain.hideTxByHash = { hash: rewardHash(666) as Hex, after: 1 };
  assert.equal((await f.tick()).phase, "blocked");
  assert.equal((await f.store.offer("drawing_01")).state, "open");
  assert.equal(await f.held(), "500");

  // Even if the row was closed locally after the nonce was spent (with no own seal intent),
  // a differing timely seal on chain still holds and never marks no_prize.
  f.chain.hideTxByHash = undefined;
  await new RewardOffers(f.store, f.sources(), f.now).close("drawing_01");
  assert.equal((await f.store.offer("drawing_01")).state, "closed");
  await assert.rejects(f.tick(), /reward_seal_found_on_chain/);
  assert.equal((await f.store.offer("drawing_01")).state, "closed");
  assert.equal(await f.held(), "500");
});

for (const mode of ["null", "ff"] as const) {
  suite("an ordinary round from opening to seal passes with MegaETH early tx place (" + mode + ")", async (f) => {
    f.chain.earlyTx = mode;
    await f.open();
    f.mine();
    assert.equal((await f.tick()).phase, "open");
    f.at(f.terms.cutoffAt);
    assert.equal((await f.tick()).phase, "sealing");
    f.mine();
    assert.equal((await f.tick()).phase, "sealed");
    assert.equal(await f.held(), "500");
  });
}

suite("a reverted contract creation releases with contractAddress null, and waits when undefined", async (f) => {
  await f.attached();
  f.at(f.terms.cutoffAt + MINUTE);
  f.mine([{ hash: rewardHash(666) as Hex, nonce: 8, data: rewardHash(99) as Hex, reverted: true }]);
  f.at(f.beforeMs + 5 * MINUTE);
  f.chain.corruptTx = (tx) => { tx.to = null; };
  f.chain.corruptReceipt = (r) => { r.to = null; delete r.contractAddress; };
  await assert.rejects(f.tick(), /reward_anchor_receipt/);
  assert.equal((await f.store.offer("drawing_01")).state, "open");
  assert.equal(await f.held(), "500");

  f.chain.corruptReceipt = (r) => { r.to = null; r.contractAddress = null; };
  assert.equal((await f.tick()).phase, "missed");
  assert.equal(await f.held(), "0");
});

suite("our own missed marker mined after beforeMs stays released, and a stale close before foreign seal still holds", async (f) => {
  await f.attached();
  f.at(f.beforeMs);
  await f.tick();
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open", "miss"]);
  f.mine();
  assert.equal((await f.tick()).phase, "missed");
  assert.equal(await f.held(), "0");
});

suite("a fresh seal pays up to 0.3 gwei when base fee is above 0.03 gwei", async (f) => {
  await f.attached();
  f.chain.baseFee = 30_000_001;
  f.at(f.terms.cutoffAt);
  await f.tick();
  const [, seal] = await f.intents();
  assert.deepEqual([seal.kind, seal.nonce], ["seal", "8"]);
  assert.equal(parseTransaction(f.sends.at(-1) as Hex).maxFeePerGas, 300_000_000n);
  f.mine();
  assert.equal((await f.tick()).phase, "sealed");
});

suite("a fresh miss marker waits above 0.3 gwei and pays up to 0.3 gwei below it", async (f) => {
  await f.attached();
  f.chain.baseFee = 300_000_001;
  f.at(f.beforeMs);
  assert.equal((await f.act("recover", "drawing_01", 503)).error, "drawing_fee_ceiling");
  assert.deepEqual((await f.intents()).map((i) => i.kind), ["open"]);
  assert.equal(await f.held(), "500");
  f.chain.baseFee = 30_000_001;
  f.mine();
  await f.tick();
  const [, miss] = await f.intents();
  assert.deepEqual([miss.kind, miss.nonce], ["miss", "8"]);
  assert.equal(parseTransaction(f.sends.at(-1) as Hex).maxFeePerGas, 300_000_000n);
  f.mine();
  assert.equal((await f.tick()).phase, "missed");
  assert.equal(await f.held(), "0");
});

suite("a foreign opening nonce waits for the deadline, then frees the pair", async (f) => {
  f.chain.drop = true;
  await f.open();
  f.foreign(7);
  f.chain.drop = false;
  const seen = await f.tick();
  assert.deepEqual([seen.phase, seen.next], ["blocked", "wait"]);
  f.at(f.terms.opensAt + 1000);
  await f.tick();
  assert.equal((await f.intents()).length, 1);
  f.at(f.beforeMs);
  await f.tick();
  f.mine();
  assert.equal((await f.tick()).phase, "missed");
  assert.deepEqual((await f.intents()).map((i) => [i.kind, i.nonce]), [["open", "7"], ["miss", "8"]]);
  await f.reopens("9");
});

suite("bytes for another nonce, call or sender never become durable", async (f) => {
  const account = privateKeyToAccount(key), other = privateKeyToAccount(hashText("another fixture key"));
  const good = { type: "eip1559" as const, chainId: 6343, nonce: 7, to: wallet, value: 0n, gas: 150000n,
    maxFeePerGas: 30000000n, maxPriorityFeePerGas: 0n };
  for (const [bad, signer] of [[{ nonce: 8 }, account], [{ nonce: 6 }, account], [{ chainId: 1 }, account],
    [{ value: 1n }, account], [{ to: f.principals[0].wallet as Hex }, account], [{ gas: 150001n }, account],
    [{ maxFeePerGas: 30000001n }, account], [{ data: rewardHash(5) as Hex }, account], [{}, other]] as const) {
    f.signer.use = { submit: async () => assert.fail("sent refused bytes"),
      prepare: async (input) => {
        const raw = await signer.signTransaction({ ...good, data: input.commitment as Hex, ...bad });
        return { raw, hash: keccak256(raw) };
      } };
    assert.equal((await f.open({}, 503)).error, "reward_drawing_transaction");
  }
  f.signer.use = { prepare: async () => { throw Error("0x02 raw bytes"); }, submit: async () => {} };
  assert.deepEqual(await f.open({}, 503), { error: "reward_drawing_prepare_failed" });
  assert.deepEqual(await f.intents(), []);
  assert.deepEqual(await f.call("GET", "/drawings"), {
    phase: "idle", next: "open", gas: { address: wallet, remaining: 74074 },
  });
  f.signer.use = f.real;
  assert.equal((await f.open()).phase, "opening");
});

test("a profile without a drawing wallet keeps its sender, commitment and routes", async () => {
  const f = await installation(group);
  try {
    const profile = f.store.profile;
    assert.equal(anchorWallet(profile), rewardTestProfile.operatorWallet);
    // Computed with the unmodified 81b984f8 modules.
    assert.equal(openingCommitment(rewardHash(1), { ...f.terms, drawingId: "1", ticketIds: [],
      opensAt: 1, cutoffAt: 2, resultSources: [profile.resultSourceHash] }), "0xfa209ab600a06f02add3b1543312b39d7c46a8458fa7050ded5395f77b4bda3c");
    await f.call("GET", "/drawings", undefined, 404);
    await f.call("POST", "/drawings", { action: "open", ...f.terms }, 404);
    const overview = await f.call("GET", "");
    assert.equal(Object.hasOwn(overview, "managedDrawings"), false);
    assert.equal(overview.mode, "quicknet-6343"); // The page offers no conversion here either.
    const { offerId, songKey, opensAt, cutoffAt } = f.terms;
    const round = String(1n + (BigInt(cutoffAt + quicknet.delayMs) - 1692803367000n + 2999n) / 3000n);
    const reserved = await f.call("POST", "/offers/reserve", { offerId, songKey, opensAt, cutoffAt, round });
    assert.equal(reserved.openingNonce, "7");
  } finally { await f.dispose(); }
});
