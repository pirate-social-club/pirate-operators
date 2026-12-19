import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { MemorySqliteD1 } from "./dance-sqlite-fixture.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { digest, sign, type Signed } from "../packages/protocol/index.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  rewardScore,
  type KaraokeResultBody,
} from "../packages/protocol/payments.ts";
import type { PublicReadPorts } from "../services/community-public.ts";
import { quicknetKaraokeClosure } from "../services/web2-song-rewards.ts";
import {
  quicknetKaraokeReads,
  rememberKaraokePublication,
} from "../services/quicknet-karaoke.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import type { RewardSources } from "../packages/rewards/contracts.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";

test("6343 cutoff joins only the earliest confirmed public Karaoke take per signed-in account", async (t) => {
  const memory = new MemorySqliteD1();
  t.after(() => memory.close());
  for (const file of [
    "0001_setup.sql",
    "0002_first_song.sql",
    "0008_karaoke.sql",
    "0011_manual_rewards.sql",
    "0014_reward_closure_snapshots.sql",
    "0024_reward_claim_expiry.sql",
  ])
    memory.sqlite.exec(
      readFileSync(
        new URL(
          "../apps/community-wizard/infra/migrations/" + file,
          import.meta.url,
        ),
        "utf8",
      ),
    );
  const db = memory.asD1();
  const operator = generatePrivateKey();
  const operatorAddress = privateKeyToAccount(operator).address;
  const communityId = hashText("community") as Hex;
  const postsContract = ("0x" + "11".repeat(20)) as Address;
  const postId = hashText("song") as Hex;
  const config = {
    communityId,
    postsContract,
    chainId: 6343,
  } as CommunityConfig;
  const songKey = songKeyOf({
    chainId: 6343,
    posts: postsContract,
    communityId,
    postId,
  });
  const profile = {
    ...rewardTestProfile,
    mode: "quicknet-6343" as const,
    ticketWallet: "",
    quicknet: {
      numerator: "1",
      denominator: "2",
      prizeAtomic: "500",
      delayMs: 600000,
      sealMarginMs: 60000,
      verifierCodeHash: hashText("verifier"),
    },
  };
  const start = 1794070800;
  const cutoffAt = (start + 100) * 1000;
  const offer = {
    offerId: "karaoke_group",
    songKey,
    opensAt: start * 1000,
    cutoffAt,
    drawingId: String(
      1 + Math.ceil((cutoffAt + 600000 - 1692803367000) / 3000),
    ),
    resultSources: [profile.resultSourceHash],
    purchaseHash: hashText("opening"),
    ticketIds: [],
  };
  let network = 6343;
  const reads = {
    client: {
      getChainId: async () => network,
      getBlock: async ({ blockNumber = 101n }: { blockNumber?: bigint }) => ({
        number: blockNumber,
        timestamp: BigInt(start) + blockNumber,
        hash: hashText(String(blockNumber)),
      }),
    },
  } as unknown as PublicReadPorts;
  const input = {
    config,
    profile,
    db,
    reads,
    operatorAddress,
    signatureChainId: 6343,
  };
  const closure = quicknetKaraokeClosure(input, quicknetKaraokeReads(input));
  const scan = () => closure.scan(offer, hashJson(offer));
  const wallet = ("0x" + "ab".repeat(20)) as Address;
  const accountId = "learner_01";
  await db
    .prepare("INSERT INTO community_accounts VALUES(?,?,0)")
    .bind(accountId, hashText("author"))
    .run();
  await db
    .prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,0)")
    .bind("binding", accountId, wallet)
    .run();

  const signed = new Map<number, { result: Signed<KaraokeResultBody>; accountId: string; postId: Hex }>();
  async function take(
    i: number,
    changes: Partial<KaraokeResultBody> = {},
    owner = accountId,
    walletForTake = wallet,
  ) {
    const ticketId = hashText(String(i)) as Hex;
    const lines = [
      {
        lineId: "line",
        lineVersion: 1,
        status: "assessed" as const,
        scoreBps: 100,
      },
    ];
    const summary = { scoreBps: 100, coverageBps: 10000, scoringVersion: 5 };
    const body: KaraokeResultBody = {
      serviceMode: "internal",
      ticketId,
      attemptId: digest(ticketId) as Hex,
      participant: walletForTake,
      communityId,
      community: postsContract,
      songHash: songKey,
      manifestSha256: postId,
      quoteId: postId,
      mode: "performance",
      status: "completed",
      finality: "final",
      revision: 1,
      startedAt: start - 10,
      lastAudioAt: start - 1,
      performanceEndedAt: start + i,
      endedAt: start + i,
      closedAtBlock: 1,
      summary,
      summaryHash: digest(summary) as Hex,
      lines,
      billing: [],
      linesHash: digest(lines) as Hex,
      billingHash: digest([]) as Hex,
      ...rewardScore(lines),
      paidCount: 0,
      paidAmount: "0",
      ...changes,
    };
    const result = await sign("result", body, operator, 6343);
    signed.set(i, { result, accountId, postId });
    await db
      .prepare("INSERT INTO karaoke_state VALUES(?,?)")
      .bind(
        `publicKaraokeResult:${walletForTake}:${postId}:${ticketId}`,
        JSON.stringify({ postId, result }),
      )
      .run();
    return (
      time: number,
      state = "published",
      consented = true,
      confirmed = true,
      revision = 1,
    ) =>
      rememberKaraokePublication({
        db,
        config,
        operatorAddress,
        signatureChainId: 6343,
        accountId: owner,
        postId,
        result,
        observedAt: time,
        record: {
          attemptId: body.attemptId,
          consented,
          publication: { state, revision, confirmed },
        },
      });
  }
  const first = await take(0);
  await first(offer.opensAt, "private");
  await first(offer.opensAt, "published", false);
  await first(offer.opensAt, "published", true, false);
  await first(offer.opensAt, "published", true, true, 2);
  await (
    await take(1)
  )(cutoffAt);
  await (
    await take(2, { status: "abandoned" })
  )(cutoffAt - 1);
  await (
    await take(3, { lastAudioAt: null })
  )(cutoffAt - 1);
  await (
    await take(4, { songHash: hashText("elsewhere") as Hex })
  )(cutoffAt - 1);
  const silent = [
    {
      lineId: "line",
      lineVersion: 1,
      status: "silent" as const,
      scoreBps: null,
    },
  ];
  await (
    await take(5, {
      lines: silent,
      linesHash: digest(silent) as Hex,
      ...rewardScore(silent),
    })
  )(cutoffAt - 1);
  await (
    await take(-1)
  )(offer.opensAt + 1);
  await (
    await take(100)
  )(cutoffAt);
  assert.deepEqual((await scan()).entries, []);
  await (
    await take(6)
  )(cutoffAt - 1);
  assert.equal((await scan()).entries[0]?.completedAt, offer.opensAt + 6000);
  await first(offer.opensAt);
  const original = await scan();
  assert.deepEqual(
    original.entries.map((e) => [e.accountId, e.completedAt]),
    [[accountId, offer.opensAt]],
  );
  await (
    await take(10)
  )(cutoffAt - 1);
  await first(cutoffAt + 10000);
  await t.test("off-chain repair pins the original owner and signed end independently of publication", async () => {
    const rows = (ids: number[]) => ids.map(id => signed.get(id)!);
    let selected = rows([]);
    const repaired = quicknetKaraokeClosure({ ...input, config: { ...config, publisher: operatorAddress } }, {
      ...quicknetKaraokeReads(input),
      publishedAt: async () => assert.fail("off-chain takes have no publication block"),
      offchain: async () => selected,
    });
    const read = () => repaired.scan(offer, hashJson(offer));
    // Even a fully populated browser index cannot add a take.
    assert.deepEqual((await read()).entries, []);
    selected = rows([-1, 2, 3, 4, 5, 100]);
    assert.deepEqual((await read()).entries, []);
    selected = rows([10, 6, 0]);
    const snapshot = await read();
    assert.deepEqual(snapshot.entries.map(e => [e.accountId, e.completedAt]), [[accountId, offer.opensAt]]);
    assert.notEqual(snapshot.entries[0]?.evidenceHash, original.entries[0]?.evidenceHash);
    await assert.rejects(repaired.verify(offer, original.evidence), /reward_cutoff_changed/);
    await assert.rejects(closure.verify(offer, snapshot.evidence), /reward_cutoff_changed/);
    const other = { ...signed.get(6)!, accountId: "other_owner" };
    selected = [other];
    await assert.rejects(read(), /reward_qualifier_wallet_changed/);
    selected = [other, signed.get(0)!];
    await assert.rejects(read(), /reward_qualifier_wallet_changed/);
    const valid = signed.get(0)!;
    selected = [{ ...valid, result: { ...valid.result, signature: signed.get(6)!.result.signature } }];
    await assert.rejects(read(), /reward_karaoke_signature_invalid/);
  });
  assert.deepEqual(await scan(), original);
  memory.sqlite.exec(
    "UPDATE credential_bindings SET subject=lower('0x' || hex(zeroblob(20)))",
  );
  await assert.rejects(scan(), /reward_qualifier_wallet_changed/);
  await db
    .prepare("UPDATE credential_bindings SET subject=?")
    .bind(wallet)
    .run();
  network = 8453;
  await assert.rejects(scan(), /reward_cutoff_chain/);
  network = 6343;
  memory.beforeRead = async (sql) => {
    if (sql.includes("credential_bindings")) throw Error("storage offline");
  };
  await assert.rejects(scan(), /storage offline/);
  memory.beforeRead = null;

  // Start at the existing attached-offer boundary. No participant approval,
  // ticket sale, palm check, oracle, reserve mutation or settlement.
  const store = new RewardStore(db, profile);
  await store.init();
  await db
    .prepare(
      `INSERT INTO reward_offers
    (program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,purchase_hash,
    ticket_ids_json,input_hash,purchase_evidence,state) VALUES(?,?,?,?,?,?,?,'[]',?,?,'open')`,
    )
    .bind(
      profile.programId,
      offer.offerId,
      offer.drawingId,
      songKey,
      offer.opensAt,
      cutoffAt,
      offer.purchaseHash,
      hashJson(offer),
      JSON.stringify({
        mode: profile.mode,
        resultSources: offer.resultSources,
        closureVersion: 1,
      }),
    )
    .run();
  const unavailable = async (): Promise<never> =>
    assert.fail("unexpected payment or claim");
  const source: RewardSources = {
    mode: profile.mode,
    closure,
    qualifiers: unavailable,
    purchase: unavailable,
    winnings: unavailable,
    quicknet: {
      chain: {} as NonNullable<RewardSources["quicknet"]>["chain"],
      nextNonce: unavailable,
      admit: unavailable,
      verifySeal: unavailable,
      verifyRound: unavailable,
    },
  };
  const offers = new RewardOffers(store, source, () => cutoffAt);
  for (let i = 1; i <= 500; i++) {
    const owner = "account_" + String(i).padStart(4, "0");
    const singer = ("0x" + i.toString(16).padStart(40, "0")) as Address;
    await db
      .prepare("INSERT INTO community_accounts VALUES(?,?,0)")
      .bind(owner, hashText(owner))
      .run();
    await db
      .prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,0)")
      .bind(owner, owner, singer)
      .run();
    const endedAt = start + (i === 1 ? 90 : 20);
    await (
      await take(
        i + 100,
        { endedAt, performanceEndedAt: endedAt },
        owner,
        singer,
      )
    )(cutoffAt - 1);
  }
  let pages = 0;
  memory.beforeRead = async (sql) => {
    if (sql.includes("LEFT JOIN credential_bindings")) pages++;
  };
  const frozen = await offers.close(offer.offerId);
  assert.equal(frozen.entries?.length, 500);
  assert.equal(pages, 3);
  assert.equal(
    frozen.entries?.some((e) => e.accountId === "account_0001"),
    false,
  );
  assert.deepEqual(
    frozen.entries?.filter((e) => e.accountId === accountId),
    original.entries,
  );
  assert.equal(memory.count("reward_closure_snapshots"), 1);
  assert.equal(memory.count("reward_participants"), 0);
  memory.sqlite.exec("DELETE FROM karaoke_state");
  assert.deepEqual((await offers.close(offer.offerId)).entries, frozen.entries);
});
