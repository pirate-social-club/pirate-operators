import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, parseTransaction, recoverTransactionAddress, stringToHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { RewardChain, RewardsProfile } from "../packages/rewards/contracts.ts";
import { drawingMissMarker, drawingSigner, type DrawingIntent } from "../packages/rewards/drawing-sender.ts";
import { openingCommitment } from "../packages/rewards/group-anchors.ts";
import { sealCommitment } from "../packages/rewards/quicknet.ts";
import { rewardProfile, web2RewardProfile } from "../packages/rewards/validation.ts";
import {
  applyWeb2PrivatePracticeToGraph, buildWeb2PrivatePracticeFromPolicy,
} from "../deploy/linux/web2-private-practice-release.ts";
import type { PublicReadPorts } from "../services/community-public.ts";
import { quicknetRewards } from "../services/quicknet-rewards.ts";
import { MemorySqliteD1 } from "./dance-sqlite-fixture.ts";
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";

// Public throwaway constants. Nothing here is provisioned, funded or sent.
const testKey = keccak256(stringToHex("pirate drawing sender public test constant"));
const otherKey = keccak256(stringToHex("pirate drawing sender other public test constant"));
const signer = privateKeyToAccount(testKey);
const wallet = signer.address.toLowerCase() as Address;

const opensAt = 1794068460000, cutoffAt = 1794070260000;
// Reveal is 1794070860000 and the seal margin is one minute.
const deadline = 1794070800000;
const seconds = (ms: number) => ms / 1000;
const refusal = (code: string) => (error: unknown) => {
  assert.ok(error instanceof CommunityError, String(error));
  assert.equal(error.code, code);
  return true;
};

function chainStub() {
  const state = {
    chainId: "0x18c7", safe: seconds(opensAt - 60000), latest: seconds(opensAt - 60000),
    latestNumber: 101, nonce: 7, pending: 7, code: "0x", baseFee: 1_000_000, balance: 10n ** 15n, estimate: 70_000,
    reply: "accept" as "accept" | "lose" | "reject", down: false,
    sent: [] as Hex[], mined: new Set<Hex>(),
  };
  const hex = (n: number | bigint) => "0x" + n.toString(16);
  const block = (number: number, timestamp: number) => ({
    number: hex(number), hash: hashText("block" + number), timestamp: hex(timestamp),
    baseFeePerGas: hex(state.baseFee), transactions: [],
  });
  const request = (async (_url: unknown, init?: RequestInit) => {
    const { method, params, id } = JSON.parse(String(init!.body));
    if (state.down) throw new Error("transport failed " + String(init!.body));
    const result = (() => {
      switch (method) {
        case "eth_chainId": return state.chainId;
        case "eth_getBlockByNumber":
          return params[0] === "latest" ? block(state.latestNumber, state.latest) : block(100, state.safe);
        case "eth_getTransactionCount": return hex(params[1] === "pending" ? state.pending : state.nonce);
        case "eth_getCode": return state.code;
        case "eth_getBalance": return hex(state.balance);
        case "eth_call":
          assert.equal(params[0].to.toLowerCase(), "0x420000000000000000000000000000000000000f");
          return "0x" + "1".padStart(64, "0");
        case "eth_estimateGas": return hex(state.estimate);
        case "eth_getTransactionByHash":
          return state.mined.has(params[0]) ? { hash: params[0] } : null;
        case "eth_sendRawTransaction": {
          state.sent.push(params[0]);
          if (state.reply === "reject") throw new Error("node refused " + params[0]);
          state.mined.add(keccak256(params[0]));
          if (state.reply === "lose") throw new Error("connection reset " + params[0]);
          return keccak256(params[0]);
        }
        default: throw new Error("unexpected " + method);
      }
    })();
    return Response.json({ jsonrpc: "2.0", id, result });
  }) as typeof fetch;
  return { state, request };
}

async function fixture(change: Partial<RewardsProfile> = { drawingWallet: wallet }) {
  const profile = web2RewardProfile(JSON.stringify({ ...installedAuthorityFixture().profile, ...change }));
  const memory = new MemorySqliteD1();
  for (const file of ["0001_setup.sql", "0002_first_song.sql", "0011_manual_rewards.sql",
    "0014_reward_closure_snapshots.sql", "0024_reward_claim_expiry.sql", "0030_quicknet.sql", "0032_drawing_sender.sql"])
    memory.sqlite.exec(await readFile(new URL(
      "../apps/community-wizard/infra/migrations/" + file, import.meta.url), "utf8"));
  const db = memory.asD1();
  const run = (sql: string, ...values: (string | number | null)[]) => db.prepare(sql).bind(...values).run();
  const chain = chainStub();
  let time = opensAt - 60000, key: string | undefined = testKey;
  const terms = { offerId: "group_song_01", drawingId: "33755832", songKey: hashText("song"),
    opensAt, cutoffAt, ticketIds: [] as string[], resultSources: [profile.resultSourceHash] };
  const opening = openingCommitment(hashJson(profile), terms);
  await run("INSERT INTO reward_programs(program_id,profile_hash) VALUES(?,?)", profile.programId, hashJson(profile));
  // The service stores the pair in the same batch as the signed opening.
  const reserve = (offerId = terms.offerId, commitment: string = opening) =>
    run(`INSERT INTO reward_anchor_slots(sender,program_id,offer_id,commitment,opening_nonce,seal_nonce)
      VALUES(?,?,?,?,'7','8') ON CONFLICT(sender) DO UPDATE SET offer_id=excluded.offer_id,
      commitment=excluded.commitment`, wallet, profile.programId, offerId, commitment);
  const config = { communityId: hashText("community"), postsContract: "0x" + "11".repeat(20),
    publisher: "0x" + "12".repeat(20), chainId: 6343 } as CommunityConfig;
  const unused = async () => assert.fail("unexpected closure read");
  const source = quicknetRewards({
    db, profile, config, reads: {} as PublicReadPorts, operatorAddress: ("0x" + "2b".repeat(20)) as Address,
    signatureChainId: 6343, recheckAuthority: unused, drawingKey: () => key, now: () => time,
  }, {} as RewardChain, () => ({ safe: unused, numbered: unused, publishedAt: unused }), chain.request).quicknet!;
  const intent = (change: Partial<DrawingIntent> = {}): DrawingIntent => ({
    programId: profile.programId, offerId: terms.offerId, kind: "open", nonce: "7", commitment: opening, terms, ...change });
  const marker = drawingMissMarker(hashJson(profile), terms.offerId, opening);
  return {
    profile, chain, source, sender: source.drawingSender!, terms, opening, marker, intent, run, reserve,
    setKey: (value: string | undefined) => { key = value; },
    at(ms: number, nonce: number) {
      time = ms;
      Object.assign(chain.state, { safe: seconds(ms), latest: seconds(ms), nonce, pending: nonce });
    },
    async attach() {
      const input = { offerId: terms.offerId, drawingId: terms.drawingId, songKey: terms.songKey, cutoffAt,
        purchaseHash: hashText("opening"), ticketIds: [], opensAt, resultSources: terms.resultSources };
      await run(`INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,
        ticket_ids_json,input_hash,purchase_evidence,state) VALUES(?,?,?,?,?,?,?,'[]',?,?,'open')`,
        profile.programId, input.offerId, input.drawingId, input.songKey, cutoffAt, opensAt, input.purchaseHash,
        hashJson(input), JSON.stringify({ mode: "quicknet-6343", resultSources: input.resultSources, closureVersion: 1 }));
      await reserve();
      await run("UPDATE reward_anchor_slots SET opening_hash=?", input.purchaseHash);
      return input;
    },
    async close(input: Parameters<typeof sealCommitment>[1]) {
      const snapshot = hashText("snapshot");
      await run("UPDATE reward_offers SET state='closed',entries_json='[]'");
      await run("INSERT INTO reward_closure_snapshots VALUES(?,?,'{}',?)", profile.programId, input.offerId, snapshot);
      return sealCommitment(profile, input, "[]", snapshot);
    },
  };
}

test("profiles without a drawing wallet keep their recorded hashes, bindings and operator sender", async () => {
  const f = installedAuthorityFixture();
  const { quicknet: _group, ...rest } = f.profile;
  const other = { ...rest, ticketWallet: "0x" + "2a".repeat(20) };
  // Recorded by running the untouched source at 81b984f8, not this change.
  const hash = (value: object) => hashJson(web2RewardProfile(JSON.stringify(value)));
  assert.equal(hash(f.profile), "0xc09a3ff0e83f090554086e56b46ba963fd1ce55ebf283ebfc6673774ed640572");
  assert.equal(hash({ ...other, mode: "simulated" }), "0x08254dcd0bb2f51885ed164d7b41b0589ed0d6909eb3d0b3f42c76d9517373c2");
  assert.equal(hash({ ...other, mode: "live-testnet" }), "0xff674b05102ccd2bb0c0e03443c8598e7e300c9619f5996ba5075075ac6b1c40");
  assert.equal(hashJson({ a: f.produced.applicationBindings, s: f.produced.secretBindings, p: f.produced.profile }),
    "0x9fc139a3beeda99687b3295ea44a1bedc062d9b6eba30a4c33f127eddda6953b");
  assert.equal((await fixture({})).source.drawingSender, undefined);
});

test("a drawing wallet is Quicknet only and shares no other role", () => {
  const f = installedAuthorityFixture(), p = f.profile;
  const parse = (change: object) => web2RewardProfile(JSON.stringify({ ...p, ...change }));
  const selected = parse({ drawingWallet: signer.address });
  assert.equal(selected.drawingWallet, wallet);
  assert.deepEqual([selected.operatorWallet, selected.payoutWallet], [p.operatorWallet, p.payoutWallet]);
  assert.notEqual(hashJson(selected), hashJson(parse({})));
  for (const taken of [p.operatorWallet, p.payoutWallet, p.token])
    assert.throws(() => parse({ drawingWallet: taken }), refusal("reward_drawing_wallet_role"));
  for (const bad of ["", null, "0x" + "00".repeat(20), wallet + "00"])
    assert.throws(() => parse({ drawingWallet: bad }), refusal("invalid_reward_address"));
  const { quicknet: _group, ...rest } = p;
  for (const mode of ["simulated", "live-testnet"]) {
    const raw = JSON.stringify({ ...rest, mode, ticketWallet: "0x" + "2a".repeat(20), drawingWallet: wallet });
    assert.throws(() => web2RewardProfile(raw), refusal("invalid_fields"));
    assert.throws(() => rewardProfile(raw), refusal("invalid_fields"));
  }
});

test("a release binds the key file to one wallet and gives it to the application only", () => {
  const f = installedAuthorityFixture(), path = "/run/pirate/drawing.key";
  const build = (drawingWallet: string | undefined, drawingKeyFile: string | undefined) =>
    buildWeb2PrivatePracticeFromPolicy(f.deployment, "a".repeat(64), {
      schema: "pirate.web2-private-practice-policy/1", learning: f.learning,
      rewards: { profile: { ...f.profile, ...(drawingWallet ? { drawingWallet } : {}) },
        ...(drawingKeyFile ? { drawingKeyFile } : {}) },
    });
  const secret = { name: "DRAWING_SIGNER_PRIVATE_KEY", path };
  const produced = build(wallet, path);
  assert.deepEqual(produced.secretBindings.filter(b => b.path === path), [secret]);
  assert.throws(() => applyWeb2PrivatePracticeToGraph(f.baseGraph, {
    ...produced, migrations: { ...produced.migrations, drawingSender: undefined },
  }), /web2_drawing_migration_selection_changed/);
  const { graph } = applyWeb2PrivatePracticeToGraph(f.baseGraph, produced);
  assert.ok(graph.secretBindings.some(b => b.path === path));
  assert.ok(!JSON.stringify(graph.actors).includes(path));

  assert.throws(() => build(wallet, undefined), refusal("web2_drawing_key_selection_invalid"));
  assert.throws(() => build(undefined, path), refusal("web2_drawing_key_selection_invalid"));
  assert.throws(() => build(wallet, "relative.key"), /invalid_drawing_key_path/);
  const op = f.learning.karaokeOperator;
  for (const taken of [op.address, op.issuerAddress, op.communityAddress])
    assert.throws(() => build(taken, path), refusal("reward_drawing_wallet_role"));
  for (const shared of [op.signerKeyFile, op.operatorKeyFile, f.baseGraph.tls.keyFile, "/run/pirate/./operator.key"])
    assert.throws(() => applyWeb2PrivatePracticeToGraph(f.baseGraph, build(wallet, shared)), /web2_drawing_key_file_shared/);
  assert.throws(() => applyWeb2PrivatePracticeToGraph({ ...f.baseGraph, secretBindings: [secret] }, f.produced),
    /web2_drawing_key_conflict/);
  assert.throws(() => applyWeb2PrivatePracticeToGraph(f.baseGraph,
    { ...f.produced, secretBindings: [...f.produced.secretBindings, secret] }), /web2_drawing_key_conflict/);
});

test("an opening is one exact capped self-call, repeatable and never sent by prepare", async () => {
  const f = await fixture();
  const signed = await f.sender.prepare(f.intent());
  assert.deepEqual(f.chain.state.sent, []);
  await f.reserve();
  assert.deepEqual(await f.sender.prepare(f.intent()), signed);
  const tx = parseTransaction(signed.raw as Hex);
  assert.deepEqual([tx.chainId, tx.to?.toLowerCase(), tx.value ?? 0n, tx.nonce, tx.data],
    [6343, wallet, 0n, 7, f.opening]);
  assert.ok(tx.gas! * tx.maxFeePerGas! <= 4_500_000_000_000n);
  assert.equal(tx.accessList?.length ?? 0, 0);
  assert.equal((await recoverTransactionAddress({ serializedTransaction: signed.raw as `0x02${string}` })).toLowerCase(), wallet);
  await f.sender.submit(signed);
  assert.deepEqual(f.chain.state.sent, [signed.raw]);

  for (const [change, code] of [
    [{ commitment: hashText("other") }, "drawing_commitment"], [{ offerId: "group_song_02" }, "drawing_terms_required"],
    [{ terms: undefined }, "drawing_terms_required"],
    [{ programId: hashText("other") }, "reward_program_configuration_changed"], [{ nonce: "8" }, "drawing_nonce"],
    [{ kind: "miss", commitment: f.marker }, "drawing_nonce"],
    [{ kind: "seal", nonce: "7" }, "drawing_nonce"], [{ kind: "pay" }, "drawing_kind"], [{ nonce: "07" }, "invalid_amount"],
    [{ commitment: f.opening + "00" }, "invalid_bytes32"], [{ commitment: "0x" }, "invalid_bytes32"],
    [{ terms: { ...f.terms, opensAt: opensAt + 1 } }, "drawing_commitment"],
  ] as [object, string][]) await assert.rejects(f.sender.prepare(f.intent(change)), refusal(code), code);
  f.at(opensAt, 7);
  await assert.rejects(f.sender.prepare(f.intent()), refusal("drawing_late"));
  // Either clock alone is enough to refuse a late opening.
  f.at(opensAt - 1000, 7);
  f.chain.state.latest = seconds(opensAt);
  await assert.rejects(f.sender.prepare(f.intent()), refusal("drawing_late"));
  f.at(opensAt - 1000, 7);
  await f.attach();
  await assert.rejects(f.sender.prepare(f.intent()), refusal("drawing_offer_state"));
});

test("a seal is signed only for the frozen roster, at the next nonce and before the deadline", async () => {
  const f = await fixture();
  const input = await f.attach();
  f.at(cutoffAt + 60000, 8);
  const early = f.intent({ kind: "seal", nonce: "8", commitment: hashText("roster") });
  await assert.rejects(f.sender.prepare(early), refusal("drawing_offer_state"));
  const commitment = await f.close(input);
  await assert.rejects(f.sender.prepare(early), refusal("drawing_commitment"));
  const seal = f.intent({ kind: "seal", nonce: "8", commitment });
  assert.equal(parseTransaction((await f.sender.prepare(seal)).raw as Hex).data, commitment);
  f.at(cutoffAt + 60000, 9);
  await assert.rejects(f.sender.prepare({ ...seal, nonce: "9" }), refusal("drawing_nonce"));
  f.at(deadline, 8);
  await assert.rejects(f.sender.prepare(seal), refusal("drawing_late"));
});

test("a missed marker cannot spend a nonce while a timely seal is possible or after one is stored", async () => {
  const f = await fixture();
  const input = await f.attach();
  const miss = f.intent({ kind: "miss", nonce: "8", commitment: f.marker });
  f.at(deadline + 60000, 8);
  // The local clock is past the deadline, but the safe chain is not.
  f.chain.state.safe = seconds(deadline) - 1;
  await assert.rejects(f.sender.prepare(miss), refusal("drawing_miss_early"));
  f.chain.state.safe = seconds(deadline);
  assert.equal(parseTransaction((await f.sender.prepare(miss)).raw as Hex).data, f.marker);
  for (const commitment of [hashText("chosen"), f.opening])
    await assert.rejects(f.sender.prepare({ ...miss, commitment }), refusal("drawing_commitment"));
  // Different terms would move the deadline.
  await assert.rejects(f.sender.prepare({ ...miss, terms: { ...f.terms, resultSources: [hashText("x")] } }),
    refusal("reward_quicknet_profile"));
  f.at(deadline, 7);
  await assert.rejects(f.sender.prepare({ ...miss, nonce: "7" }), refusal("drawing_nonce"));
  f.at(deadline, 8);
  await f.close(input);
  await f.run("UPDATE reward_anchor_slots SET seal_hash=?", hashText("seal"));
  await assert.rejects(f.sender.prepare(miss), refusal("drawing_slot"));
});

test("an unattached pair cannot spend the second nonce before the seal deadline", async () => {
  const f = await fixture();
  await f.reserve();
  const miss = f.intent({ kind: "miss", nonce: "8", commitment: f.marker });
  f.at(opensAt, 8);
  await assert.rejects(f.sender.prepare(miss), refusal("drawing_miss_early"));
  f.at(opensAt + 1000, 8);
  f.chain.state.safe = seconds(opensAt);
  await assert.rejects(f.sender.prepare(miss), refusal("drawing_miss_early"));
  f.at(opensAt + 1000, 8);
  await assert.rejects(f.sender.prepare({ ...miss, terms: { ...f.terms, opensAt: opensAt - 60000 } }),
    refusal("drawing_commitment"));
  await assert.rejects(f.sender.prepare(miss), refusal("drawing_miss_early"));
  f.at(deadline - 1000, 8);
  await assert.rejects(f.sender.prepare(miss), refusal("drawing_miss_early"));
  f.at(deadline, 8);
  assert.equal(parseTransaction((await f.sender.prepare(miss)).raw as Hex).data, f.marker);
});

test("a new opening never signs over another drawing's live pair", async () => {
  const f = await fixture();
  await f.reserve("group_song_00", hashText("earlier"));
  f.at(opensAt - 60000, 9);
  const next = f.intent({ nonce: "9" });
  await assert.rejects(f.sender.prepare(next), refusal("drawing_slot"));
  await f.run("UPDATE reward_anchor_slots SET opening_hash=?,seal_hash=?", hashText("o"), hashText("s"));
  assert.ok((await f.sender.prepare(next)).hash);
  f.at(opensAt - 60000, 8);
  await assert.rejects(f.sender.prepare({ ...next, nonce: "8" }), refusal("drawing_nonce"));
});

test("submit sends stored bytes unchanged, refuses any other transaction and never repeats them", async () => {
  const f = await fixture();
  const signed = await f.sender.prepare(f.intent());
  const good = { type: "eip1559" as const, chainId: 6343, nonce: 7, to: wallet, value: 0n, data: f.opening as Hex,
    gas: 150_000n, maxFeePerGas: 30_000_000n, maxPriorityFeePerGas: 0n } as const;
  assert.equal(await signer.signTransaction(good), signed.raw);
  const changes = [
    { value: 1n }, { to: f.profile.payoutWallet as Address }, { chainId: 1 }, { data: "0x" as Hex },
    { data: (f.opening + "00") as Hex }, { gas: 150_001n }, { maxFeePerGas: 30_000_001n },
    { maxPriorityFeePerGas: 1n }, { accessList: [{ address: wallet, storageKeys: [] }] },
  ];
  let keyReads = 0;
  const guarded = drawingSigner(wallet, () => { keyReads++; return testKey; });
  for (const change of [...changes, { nonce: -1 }, { type: "legacy" }])
    await assert.rejects(guarded({ ...good, ...change } as typeof good), refusal("drawing_transaction_refused"));
  assert.equal(keyReads, 0);
  assert.equal(await guarded(good), signed.raw);
  const forged = await Promise.all(changes.map(change => signer.signTransaction({ ...good, ...change })));
  forged.push(await privateKeyToAccount(otherKey).signTransaction(good));
  forged.push(await signer.signTransaction({ type: "legacy", chainId: 6343, nonce: 7, to: wallet, value: 0n,
    data: f.opening as Hex, gas: 150_000n, gasPrice: 30_000_000n }));
  forged.push((signed.raw + "00") as Hex, "0x02" as Hex);
  for (const raw of forged)
    await assert.rejects(f.sender.submit({ raw, hash: keccak256(raw) }), refusal("drawing_transaction_refused"));
  await assert.rejects(f.sender.submit({ ...signed, hash: hashText("other") }), refusal("drawing_transaction_refused"));
  assert.deepEqual(f.chain.state.sent, []);

  // The node took it but the reply was lost.
  f.chain.state.reply = "lose";
  await f.sender.submit(signed);
  f.chain.state.mined.clear();
  f.chain.state.reply = "reject";
  await assert.rejects(f.sender.submit(signed), (error: unknown) => {
    refusal("drawing_submission_unknown")(error);
    assert.ok(!JSON.stringify([String(error), (error as Error).stack, error]).includes(signed.raw.slice(2, 60)));
    return true;
  });
  assert.deepEqual(f.chain.state.sent, [signed.raw, signed.raw]);
});

test("the signer refuses a missing, wrong or published key and an unsuitable chain state", async () => {
  const f = await fixture();
  for (const [key, code] of [
    [undefined, "drawing_key_unavailable"], ["", "drawing_key_unavailable"], [testKey + "\n", "drawing_key_unavailable"],
    ["0x" + "ff".repeat(31) + "fe", "drawing_key_unavailable"], [otherKey, "drawing_key_mismatch"],
    ["0x" + "11".repeat(32), "public_fixture_key_forbidden"], ["0x" + "1".padStart(64, "0"), "public_fixture_key_forbidden"],
    ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "public_fixture_key_forbidden"],
  ] as [string | undefined, string][]) {
    f.setKey(key);
    await assert.rejects(f.sender.prepare(f.intent()), (error: unknown) => {
      refusal(code)(error);
      assert.ok(!key || !String((error as Error).stack).includes(key));
      return true;
    });
  }
  f.setKey(testKey);
  for (const [change, code] of [
    [{ chainId: "0x10e6" }, "drawing_chain"], [{ pending: 8 }, "drawing_nonce"], [{ nonce: 8, pending: 8 }, "drawing_nonce"],
    [{ code: "0xef0100" + "11".repeat(20) }, "drawing_wallet_has_code"], [{ baseFee: 30_000_001 }, "drawing_fee_ceiling"],
    [{ balance: 4_499_999_999_999n }, "drawing_balance_low"], [{ estimate: 150_001 }, "drawing_gas_ceiling"],
    [{ down: true }, "drawing_chain_unavailable"],
  ] as [object, string][]) {
    const before = { ...f.chain.state };
    Object.assign(f.chain.state, change);
    await assert.rejects(f.sender.prepare(f.intent()), refusal(code), code);
    Object.assign(f.chain.state, before);
  }
  assert.ok((await f.sender.prepare(f.intent())).hash);
});

test("a durable unmined seal prevents a different signature even if the reader forgot the send", async () => {
  const f = await fixture();
  const input = await f.attach();
  await f.close(input);
  f.at(deadline + 1000, 8);
  await f.run(`INSERT INTO reward_drawing_intents(sender, nonce, program_id, offer_id, kind,
    commitment, terms_json, hash, raw, prepared_at) VALUES(?, '8', ?, ?, 'seal', ?, NULL, ?, ?, ?)`,
    wallet, f.profile.programId, f.terms.offerId, hashText("seal"), hashText("stored"), "stored", deadline - 1000);
  f.setKey(undefined);
  await assert.rejects(f.sender.prepare(f.intent({ kind: "miss", nonce: "8", commitment: f.marker })),
    refusal("drawing_intent_stored"));
  assert.deepEqual(f.chain.state.sent, []);
});

test("a replacement repeats the stored call exactly, or is refused", async () => {
  const f = await fixture();
  const commitment = await f.close(await f.attach());
  f.at(cutoffAt + 60000, 8);
  const seal = f.intent({ kind: "seal", nonce: "8", commitment });
  const signed = await f.sender.prepare(seal);
  await f.run(`INSERT INTO reward_drawing_intents(sender, nonce, program_id, offer_id, kind,
    commitment, terms_json, hash, raw, prepared_at) VALUES(?, '8', ?, ?, 'seal', ?, NULL, ?, ?, ?)`,
    wallet, f.profile.programId, f.terms.offerId, commitment, signed.hash, signed.raw, cutoffAt + 60000);
  assert.equal(await f.sender.outpriced!(signed), false);
  f.chain.state.baseFee = 30_000_001;
  f.chain.state.pending = 9; // the first may still be waiting in the pool
  assert.equal(await f.sender.outpriced!(signed), true);
  for (const change of [{ kind: "miss", commitment: f.marker }, { commitment: hashText("roster") },
    { replaces: hashText("other") }] as Partial<DrawingIntent>[])
    await assert.rejects(f.sender.prepare({ ...seal, replaces: signed.hash, ...change }), refusal("drawing_intent_stored"));
  const next = await f.sender.prepare({ ...seal, replaces: signed.hash });
  const tx = parseTransaction(next.raw as Hex);
  assert.deepEqual([tx.nonce, tx.data, tx.gas, tx.maxFeePerGas, tx.maxPriorityFeePerGas],
    [8, commitment, 150_000n, 300_000_000n, 1n]);
  f.chain.state.baseFee = 300_000_001;
  await assert.rejects(f.sender.prepare({ ...seal, replaces: signed.hash }), refusal("drawing_fee_ceiling"));
  for (const stored of [signed, next])
    await assert.rejects(f.sender.outpriced!(stored), refusal("drawing_fee_ceiling"));
  assert.deepEqual(f.chain.state.sent, []);
});

test("a fresh seal or miss marker pays up to 0.3 gwei and waits above it", async () => {
  const f = await fixture();
  const commitment = await f.close(await f.attach());
  f.at(cutoffAt + 60000, 8);
  const seal = f.intent({ kind: "seal", nonce: "8", commitment });
  f.chain.state.baseFee = 30_000_001;
  const sealed = await f.sender.prepare(seal);
  const sealTx = parseTransaction(sealed.raw as Hex);
  assert.deepEqual([sealTx.nonce, sealTx.data, sealTx.gas, sealTx.maxFeePerGas, sealTx.maxPriorityFeePerGas],
    [8, commitment, 150_000n, 300_000_000n, 1n]);
  f.chain.state.baseFee = 300_000_001;
  await assert.rejects(f.sender.prepare(seal), refusal("drawing_fee_ceiling"));

  f.at(deadline + 1000, 8);
  const miss = f.intent({ kind: "miss", nonce: "8", commitment: f.marker });
  f.chain.state.baseFee = 30_000_001;
  const missed = await f.sender.prepare(miss);
  const missTx = parseTransaction(missed.raw as Hex);
  assert.deepEqual([missTx.nonce, missTx.data, missTx.gas, missTx.maxFeePerGas, missTx.maxPriorityFeePerGas],
    [8, f.marker, 150_000n, 300_000_000n, 1n]);
  f.chain.state.baseFee = 300_000_001;
  await assert.rejects(f.sender.prepare(miss), refusal("drawing_fee_ceiling"));
  assert.deepEqual(f.chain.state.sent, []);
});

test("the authority refuses malformed song and time fields even with a matching commitment", async () => {
  const f = await fixture();
  for (const [change, code] of [
    [{ songKey: "not-a-song" }, "invalid_bytes32"], [{ opensAt: opensAt + 0.5 }, "invalid_reward_time"],
  ] as const) {
    const terms = { ...f.terms, ...change };
    const commitment = openingCommitment(hashJson(f.profile), terms);
    await assert.rejects(f.sender.prepare(f.intent({ terms, commitment })), refusal(code));
  }
});

test("preparation requires a current head and three full fees including data and operator costs", async () => {
  const f = await fixture();
  f.chain.state.latestNumber = 99;
  await assert.rejects(f.sender.prepare(f.intent()), refusal("drawing_chain_lag"));
  f.chain.state.latestNumber = 101;
  f.chain.state.latest -= 1;
  await assert.rejects(f.sender.prepare(f.intent()), refusal("drawing_chain_lag"));
  f.chain.state.latest += 1;
  f.chain.state.balance = 3n * (150_000n * 30_000_000n + 2n) - 1n;
  await assert.rejects(f.sender.prepare(f.intent()), refusal("drawing_balance_low"));
  f.chain.state.balance++;
  assert.ok((await f.sender.prepare(f.intent())).hash);
});

test("the operator estimate prices three sends and never reads a signing key or submits", async () => {
  const f = await fixture();
  f.setKey(undefined);
  f.chain.state.balance = 10n ** 16n;
  assert.equal(await f.sender.remainingDrawings!(), 740);
  const unit = 3n * (150_000n * 30_000_000n + 2n);
  f.chain.state.balance = 51n * unit - 1n;
  assert.equal(await f.sender.remainingDrawings!(), 50);
  f.chain.state.balance = unit - 1n;
  assert.equal(await f.sender.remainingDrawings!(), 0);
  assert.deepEqual(f.chain.state.sent, []);
});
