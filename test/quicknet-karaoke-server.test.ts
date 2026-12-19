import { rememberKaraokePublication } from "../services/quicknet-karaoke.ts";
import { publishV2 } from "../services/learning-results.ts";
import { authorizedKaraokeReader } from "../services/quicknet-karaoke-server.ts";
import { karaokePublicationRoute } from "../services/karaoke-publication-proof.ts";
import { resultsV4Abi } from "../packages/protocol/learning-results-v4.ts";
import {
  resultCommitment,
  packOutcomes,
  type TerminalResult,
} from "../packages/protocol/learning-results.ts";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  zeroHash,
} from "viem";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { MemorySqliteD1 } from "./dance-sqlite-fixture.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { digest, sign } from "../packages/protocol/index.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import {
  rewardScore,
  type KaraokeResultBody,
} from "../packages/protocol/payments.ts";
import type { PublicReadPorts } from "../services/community-public.ts";
import { quicknetKaraokeClosure } from "../services/web2-song-rewards.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import type { RewardSources } from "../packages/rewards/contracts.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";

test("6343 recovers authorized publications after browser exit without indexing private results", async (t) => {
  const memory = new MemorySqliteD1();
  t.after(() => memory.close());
  for (const file of [
    "0001_setup.sql",
    "0002_first_song.sql",
    "0008_karaoke.sql",
    "0011_manual_rewards.sql",
    "0013_learning_authorization.sql",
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
    learningRecords: postsContract,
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
  const network = 6343;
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
  const records = new Map<string, any>();
  const operatorStore = {
    get: (k: string) => records.get(k),
    set: (k: string, v: unknown) => records.set(k, v),
    now: () => start + 120,
  };
  const env = {
    RPC_URL: "https://offline.invalid",
    SERVICE_MODE: "internal",
    SIGNATURE_CHAIN_ID: "6343",
    PAYMENT_CHAIN_ID: "6343",
    RESULTS_V4_CONTRACT: postsContract,
    OPERATOR_ADDRESS: operatorAddress,
    COMMUNITY_ID: communityId,
  };
  const receipts = new Map<string, any>();
  const commitments = new Map<string, Hex>();
  Object.assign(reads.client, {
    getTransactionReceipt: async ({ hash }: { hash: string }) =>
      receipts.get(hash),
    readContract: async ({ blockNumber, args, address, functionName }: any) => {
      assert.equal(address, postsContract);
      assert.equal(blockNumber, 99n);
      assert.equal(functionName, "commitments");
      return commitments.get(args[0]);
    },
  });
  let requests = 0,
    offline = false;
  const binding = {
    fetch: async (url: string, init: RequestInit) => {
      if (offline) throw Error("operator offline");
      const request = new Request(url, init);
      if (new URL(url).pathname === "/result") {
        requests++;
        const { ticketId } = JSON.parse(String(init.body));
        return Response.json(records.get("result:" + ticketId));
      }
      return karaokePublicationRoute(
        request,
        env as never,
        operatorStore as never,
      );
    },
  } as unknown as Fetcher;
  const selected = {
    KARAOKE_SERVICE_MODE: "internal" as const,
    KARAOKE_PAYMENT_CHAIN_ID: "6343",
    KARAOKE_SIGNATURE_CHAIN_ID: "6343",
    STUDY_RESULTS_V4_CONTRACT: postsContract,
    KARAOKE_OPERATOR_ADDRESS: operatorAddress,
    KARAOKE_OPERATOR: binding,
  };
  assert.throws(
    () =>
      authorizedKaraokeReader({
        ...selected,
        STUDY_RESULTS_V4_CONTRACT: undefined,
      })(input),
    /reward_publication_unavailable/,
  );
  const reader = () => authorizedKaraokeReader(selected)(input);
  const closure = quicknetKaraokeClosure(input, reader());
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

  const authorizationId = digest("authorized");
  memory.sqlite
    .prepare(
      "INSERT INTO learning_authorizations(authorization_id,account_id,subject,sign_in_json,message,signature,policy_hash,policy_version,issued_at,state,created_at,updated_at) VALUES(?,?,?,'{}','','','',4,0,'recorded',0,0)",
    )
    .run(authorizationId, accountId, wallet);
  async function take(i: number, changes: Partial<KaraokeResultBody> = {}) {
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
      participant: wallet,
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
    const ticket = {
      body: {
        ticketId,
        communityId,
        participant: wallet,
        songHash: songKey,
        community: body.community,
        mode: body.mode,
        quoteId: postId,
        manifestSha256: postId,
        operator: operatorAddress,
        authorizationId,
        issuedAt: start - 10,
      },
    };
    records.set("ticket:" + ticketId, ticket);
    memory.sqlite
      .prepare("INSERT INTO karaoke_state VALUES(?,?)")
      .run("ticket:" + ticketId, JSON.stringify(ticket));
    const target = { chainId: 6343, contract: postsContract, version: 4 };
    records.set("ticketAuthorization:" + ticketId, {
      id: authorizationId,
      issuedAt: start - 60,
      target,
    });
    records.set("result:" + ticketId, result);
    const ref = ticketId + ":1",
      hash = digest(ref);
    const block = i === 7 ? 100 : 99;
    records.set("manifest:" + postId, {
      song: { chainId: 6343, posts: postsContract, communityId, postId },
    });
    // Exercise the real authorization checks and freeze before any dispatch.
    // No sponsor configuration, transport, account key or transaction sender.
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (_url, init) => {
        const { method, id, params } = JSON.parse(String(init?.body));
        const answer = () => {
          if (method === "eth_blockNumber") return "0x60";
          assert.equal(method, "eth_call");
          const { functionName } = decodeFunctionData({
            abi: resultsV4Abi,
            data: params[0].data,
          });
          switch (functionName) {
            case "commitments":
              return zeroHash;
            case "policyFor":
              return postId;
            case "authorizationLearner":
              return encodeAbiParameters([{ type: "address" }], [wallet]);
            case "authorizationIssuedAt":
            case "authorizedSince":
              return encodeAbiParameters(
                [{ type: "uint64" }],
                [BigInt(start - 60)],
              );
            default:
              assert.fail("unexpected operator read");
          }
        };
        return Response.json({ jsonrpc: "2.0", id, result: answer() });
      };
      await assert.rejects(
        publishV2(env as never, operatorStore as never, ticketId),
        /sponsor_unconfigured/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    const job = records.get("workV2:" + ref);
    assert.equal(job.signedHash, digest(result));
    const header: TerminalResult = {
      ...job.result,
      song: { ...job.result.song, chainId: 6343n },
      startedAt: BigInt(job.result.startedAt),
      completedAt: BigInt(job.result.completedAt),
    };
    const outcomes = packOutcomes(lines),
      commitment = resultCommitment(header, outcomes);
    records.set("intent:record_result:" + ref, {
      nonce: i,
      to: postsContract,
      data: job.data,
    });
    records.set("tx:" + String(i).padStart(10, "0"), {
      ref,
      kind: "record_result",
      hash,
      chainId: 6343,
      to: postsContract,
      data: job.data,
      mined: { status: "success", block },
    });
    const pub = { state: "published", revision: 1, confirmed: true };
    records.set("publicationV2:" + ticketId, pub);
    const event = getAbiItem({ abi: resultsV4Abi, name: "ResultPublished" });
    const log = {
      address: postsContract,
      topics: encodeEventTopics({
        abi: resultsV4Abi,
        eventName: "ResultPublished",
        args: { sessionId: body.attemptId, learner: wallet, revision: 1 },
      }),
      data: encodeAbiParameters(
        [event.inputs[3], event.inputs[4], event.inputs[5], event.inputs[6]],
        [header, outcomes, commitment, operatorAddress],
      ),
    };
    const receipt = {
      transactionHash: hash,
      to: postsContract,
      status: "success",
      blockNumber: BigInt(block),
      blockHash: hashText(String(block)),
      logs: [log],
    };
    receipts.set(hash, receipt);
    commitments.set(body.attemptId, commitment);
    return { ticketId, body, result, pub, receipt, job, commitment };
  }
  const first = await take(2);
  // Even a browser row and matching legacy witness must not override
  // the durable authority. Remove them before the lost-browser recovery.
  memory.sqlite
    .prepare("INSERT INTO karaoke_state VALUES(?,?)")
    .run(
      "publicKaraokeResult:fake",
      JSON.stringify({ postId, result: first.result }),
    );
  await rememberKaraokePublication({
    ...input,
    accountId,
    postId,
    result: first.result,
    observedAt: cutoffAt - 1,
    record: {
      consented: true,
      publication: { state: "published", confirmed: true, revision: 1 },
    },
  });
  first.pub.state = "private";
  assert.deepEqual((await scan()).entries, []);
  assert.equal(requests, 0);
  memory.sqlite.exec("DELETE FROM karaoke_state WHERE key NOT LIKE 'ticket:%'");
  first.pub.state = "published";
  first.pub.confirmed = false;
  await assert.rejects(scan(), /reward_publication_pending/);
  assert.equal(requests, 0);
  // Exercise the operator's real mined-to-confirmed transition. The
  // transcript answers only reads, with no network transport or submission.
  let head = 110;
  const fetchBefore = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, init) => {
      const { method, id } = JSON.parse(String(init?.body));
      assert.ok(method === "eth_call" || method === "eth_blockNumber");
      return Response.json({
        jsonrpc: "2.0",
        id,
        result:
          method === "eth_call" ? first.commitment : "0x" + head.toString(16),
      });
    };
    const confirm = () =>
      publishV2(env as never, operatorStore as never, first.ticketId);
    await confirm();
    await assert.rejects(scan(), /reward_publication_pending/);
    head++;
    await confirm();
    assert.equal(
      records.get("publicationV2:" + first.ticketId).confirmed,
      true,
    );
  } finally {
    globalThis.fetch = fetchBefore;
  }
  const oldHash = first.job.signedHash;
  first.job.signedHash = zeroHash;
  await assert.rejects(scan(), /reward_publication_mismatch/);
  first.job.signedHash = oldHash;
  const owner = memory.sqlite.prepare(
    "UPDATE learning_authorizations SET state=?",
  );
  owner.run("refused");
  await assert.rejects(scan(), /reward_qualifier_wallet_changed/);
  owner.run("recorded");
  offline = true;
  await assert.rejects(scan(), /operator offline/);
  offline = false;
  const original = await scan();
  assert.deepEqual(
    original.entries.map((e) => [e.accountId, e.completedAt]),
    [[accountId, (start + 2) * 1000]],
  );
  const alternate = await sign(
    "result",
    { ...first.body, startedAt: start - 20 },
    operator,
    6343,
  );
  records.set("result:" + first.ticketId, alternate);
  await assert.rejects(scan(), /reward_publication_mismatch/);
  records.set("result:" + first.ticketId, first.result);
  first.job.target.contract = wallet;
  await assert.rejects(scan(), /reward_publication_mismatch/);
  first.job.target.contract = postsContract;
  first.receipt.to = wallet;
  await assert.rejects(scan(), /reward_publication_mismatch/);
  first.receipt.to = postsContract;
  first.receipt.blockHash = hashText("fork");
  await assert.rejects(scan(), /reward_publication_mismatch/);
  first.receipt.blockHash = hashText("99");
  commitments.set(first.body.attemptId, zeroHash);
  await assert.rejects(scan(), /reward_publication_mismatch/);
  commitments.set(first.body.attemptId, first.commitment);
  await take(7, { endedAt: start + 1, performanceEndedAt: start + 1 });
  await take(6);
  // A stale pending take outside the offer cannot delay this drawing.
  const past = await take(8, {
    endedAt: start - 1,
    performanceEndedAt: start - 1,
  });
  past.pub.confirmed = false;
  assert.deepEqual(await scan(), original);
  assert.equal(
    memory.sqlite
      .prepare(
        "SELECT count(*) AS n FROM karaoke_state WHERE key NOT LIKE 'ticket:%'",
      )
      .get()!.n,
    0,
  );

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
  offline = true;
  await assert.rejects(offers.close(offer.offerId), /operator offline/);
  assert.equal(memory.count("reward_closure_snapshots"), 0);
  offline = false;
  const frozen = await offers.close(offer.offerId);
  assert.deepEqual(frozen.entries, original.entries);
  offline = true;
  assert.deepEqual(
    (await offers.close(offer.offerId)).entries,
    original.entries,
  );
  assert.equal(memory.count("reward_participants"), 0);
});
