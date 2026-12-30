// Publisher fresh-signing fee reserve and chain-proven fee-wait owner notice.
//
// Ways this can fail:
// 1. Fresh signatures of songs, video creates, video hides, or Dance commands
//    still sign at exact 1x spot gasPrice (no 2x / 0.002 gwei headroom), exceed
//    their gasPrice or total-fee cap, or claim a nonce when spot exceeds cap.
// 2. The 2x / 0.002 gwei reserve breaks fee reservations or balance checks at
//    the return minimum of 0.0001 ETH.
// 3. A signed transaction waiting because chain baseFeePerGas rose above its
//    signed gasPrice (dropped from mempool OR still pending in mempool) fails to
//    surface ONE owner-only notice, surfaces on an RPC failure, resends altered
//    bytes, or stays after fees fall and the transaction is mined.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createPublicClient,
  http,
  keccak256,
  parseTransaction,
  toHex,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { MAXIMUM_POST_GAS_PRICE } from "../packages/community/post-limits.ts";
import {
  executePosting,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import {
  preparePostingWithReserve,
  requirePayableWithReserve,
} from "../services/posting-gas-reserve.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import { OWNER_POST_FEE_WEI } from "../packages/release/owner-grant.ts";
import {
  communityFetch,
  communityTick,
} from "../services/community-application.ts";
import { sendDanceCommand } from "../services/dance-publisher-transaction.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { PublicResultStore } from "../services/public-result-store.ts";
import { communityRuntime } from "./community-runtime.ts";
import { installDanceJournal } from "./fixtures/dance-publisher-db.ts";
import { startHostedAnvil } from "./fixtures/hosted-community-enrollment.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const RETURN_MINIMUM_WEI = 100_000_000_000_000n; // 0.0001 ETH
const MINIMUM_FRESH_GAS_PRICE = 2_000_000n; // 0.002 gwei
const MINUTE = 60_000;

function makePostOperation(
  ports: PostingPorts,
  postId: Hex,
  authorId: Hex,
  manifestUri: string,
  manifestSha256: Hex,
  revision: 1 | 2 | undefined,
): ExternalOperation {
  const request = {
    publication: {
      communityId: ports.config.communityId,
      postId,
      authorId,
      configurationRevision: ports.config.configurationRevision,
      manifestURI: manifestUri,
      manifestSha256,
    },
  };
  return {
    operation_id: hashJson({ postId, revision: revision ?? 0 }),
    job_id: `job-${postId.slice(2, 10)}`,
    step: "publication",
    request_json: canonical(request),
    request_hash: hashJson(request),
    prepared_json: null,
    status: "planned",
    provider_id: null,
    result_json: null,
  };
}

test("all four writers apply min(cap, max(2*gasPrice, 0.002 gwei)), refuse above cap without claiming a nonce, and succeed at the 0.0001 ETH return minimum", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db, deployment } = f.application;
  const config = f.chain.current();
  const basePosting: PostingPorts = {
    ...firstSongRuntime(
      env,
      config,
      async () => f.chain.current(),
      deployment,
    ).posting,
    catalogBeforeBroadcast: async () => {},
  };
  const authorId = hashText("author-reserve-check");
  const manifestUri = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const manifestSha256 = hashText("manifest-reserve-check");
  const hideManifestUri = "ipfs://bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  const hideManifestSha256 = hashText("hide-manifest-reserve-check");

  const withQuote = (
    posting: PostingPorts,
    gasPrice: bigint,
    balance: bigint = RETURN_MINIMUM_WEI,
  ): PostingPorts => ({
    ...posting,
    client: new Proxy(posting.client, {
      get(target, prop) {
        if (prop === "getGasPrice") return async () => gasPrice;
        if (prop === "getBalance") return async () => balance;
        return Reflect.get(target, prop);
      },
    }),
  });

  // 1. Song (no videoRevision) checks reserve floor, 2x scaling, cap clamping, and over-cap refusal.
  const songOp = makePostOperation(
    basePosting,
    hashText("post-song-reserve"),
    authorId,
    manifestUri,
    manifestSha256,
    undefined,
  );
  for (const [quoted, expected] of [
    [500_000n, MINIMUM_FRESH_GAS_PRICE],
    [1_000_000n, MINIMUM_FRESH_GAS_PRICE],
    [10_000_000n, 20_000_000n],
    [20_000_000n, MAXIMUM_POST_GAS_PRICE],
  ] as const) {
    const prepared = await preparePostingWithReserve(songOp, withQuote(basePosting, quoted));
    assert.equal(prepared.replay.kind, "same_signed_transaction");
    const tx = parseTransaction(prepared.replay.signedTransaction);
    assert.equal(tx.type, "legacy");
    assert.equal(tx.gasPrice, expected);
    assert.ok(BigInt(String(prepared.payload.maximumFee)) <= OWNER_POST_FEE_WEI);
    assert.ok(BigInt(String(prepared.payload.maximumFee)) < RETURN_MINIMUM_WEI);
  }
  await assert.rejects(
    preparePostingWithReserve(songOp, withQuote(basePosting, MAXIMUM_POST_GAS_PRICE + 1n)),
    /publication_fee_exceeds_cap/,
  );
  assert.equal(
    await db
      .prepare("SELECT count(*) AS n FROM transaction_guards WHERE guard_id LIKE 'publisher:%'")
      .first<number>("n"),
    0,
    "over-cap refusal must not claim a nonce",
  );

  // 2. Execute song, video create (rev 1), and video hide (rev 2) at exact 0.0001 ETH return minimum.
  await f.chain.rpc("anvil_setBalance", [
    basePosting.publisher.address,
    toHex(RETURN_MINIMUM_WEI),
  ]);

  // 2a. Song publish at 0.0001 ETH
  await requirePayableWithReserve(songOp, basePosting);
  const songPrepared = await preparePostingWithReserve(songOp, basePosting);
  assert.equal(songPrepared.replay.kind, "same_signed_transaction");
  assert.equal(
    parseTransaction(songPrepared.replay.signedTransaction).gasPrice,
    MINIMUM_FRESH_GAS_PRICE,
  );
  const songRunning: ExternalOperation = {
    ...songOp,
    status: "running",
    prepared_json: canonical(songPrepared),
  };
  await assert.rejects(executePosting(songRunning, basePosting), /publication_pending/);
  await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
  const songResult = await executePosting(songRunning, basePosting);
  assert.equal(songResult.kind, "confirmed");
  const songFee = await db
    .prepare("SELECT status,amount,actual FROM spending_reservations WHERE reservation_id=?")
    .bind(songOp.operation_id + ":fee")
    .first<{ status: string; amount: string; actual: string }>();
  assert.equal(songFee?.status, "settled");
  assert.ok(BigInt(songFee!.actual) <= BigInt(songFee!.amount));
  assert.ok(BigInt(songFee!.amount) <= OWNER_POST_FEE_WEI);

  // 2b. Video create (rev 1) at exact 0.0001 ETH
  await f.chain.rpc("anvil_setBalance", [
    basePosting.publisher.address,
    toHex(RETURN_MINIMUM_WEI),
  ]);
  const videoPostId = hashText("post-video-reserve");
  const videoCreatePorts: PostingPorts = { ...basePosting, videoRevision: 1 };
  const videoCreateOp = makePostOperation(
    videoCreatePorts,
    videoPostId,
    authorId,
    manifestUri,
    manifestSha256,
    1,
  );
  await requirePayableWithReserve(videoCreateOp, videoCreatePorts);
  const videoCreatePrepared = await preparePostingWithReserve(videoCreateOp, videoCreatePorts);
  assert.equal(videoCreatePrepared.replay.kind, "same_signed_transaction");
  assert.equal(
    parseTransaction(videoCreatePrepared.replay.signedTransaction).gasPrice,
    MINIMUM_FRESH_GAS_PRICE,
  );
  await assert.rejects(
    preparePostingWithReserve(videoCreateOp, withQuote(videoCreatePorts, MAXIMUM_POST_GAS_PRICE + 1n)),
    /publication_fee_exceeds_cap/,
  );
  const videoCreateRunning: ExternalOperation = {
    ...videoCreateOp,
    status: "running",
    prepared_json: canonical(videoCreatePrepared),
  };
  await assert.rejects(
    executePosting(videoCreateRunning, videoCreatePorts),
    /publication_pending/,
  );
  await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
  assert.equal(
    (await executePosting(videoCreateRunning, videoCreatePorts)).kind,
    "confirmed",
  );

  // 2c. Video hide (rev 2) at exact 0.0001 ETH
  await f.chain.rpc("anvil_setBalance", [
    basePosting.publisher.address,
    toHex(RETURN_MINIMUM_WEI),
  ]);
  const videoHidePorts: PostingPorts = {
    ...basePosting,
    videoRevision: 2,
    hideSource: {
      configurationRevision: config.configurationRevision,
      manifest: { uri: manifestUri, sha256: manifestSha256 },
    },
  };
  const videoHideOp = makePostOperation(
    videoHidePorts,
    videoPostId,
    authorId,
    hideManifestUri,
    hideManifestSha256,
    2,
  );
  await requirePayableWithReserve(videoHideOp, videoHidePorts);
  const videoHidePrepared = await preparePostingWithReserve(videoHideOp, videoHidePorts);
  assert.equal(videoHidePrepared.replay.kind, "same_signed_transaction");
  assert.equal(
    parseTransaction(videoHidePrepared.replay.signedTransaction).gasPrice,
    MINIMUM_FRESH_GAS_PRICE,
  );
  const videoHideRunning: ExternalOperation = {
    ...videoHideOp,
    status: "running",
    prepared_json: canonical(videoHidePrepared),
  };
  await assert.rejects(
    executePosting(videoHideRunning, videoHidePorts),
    /publication_pending/,
  );
  await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
  assert.equal(
    (await executePosting(videoHideRunning, videoHidePorts)).kind,
    "confirmed",
  );

  // 3. Dance wire command: reserve floor, 2x scaling, cap clamping, over-cap refusal, and 0.0001 ETH return minimum.
  const danceRuntime = await communityRuntime();
  t.after(danceRuntime.dispose);
  await installDanceJournal(danceRuntime.db);
  const node = await startHostedAnvil({
    chainId: 6343,
    initialTimestamp: Math.floor(Date.now() / 1000) - 60,
    lowFeeQuote: true,
  });
  t.after(() => node.stop());
  const dancePublisher = privateKeyToAccount(generatePrivateKey());
  const verifier = privateKeyToAccount(generatePrivateKey()).address;
  await node.rpc("anvil_setCode", [verifier, "0x00"]);
  await node.rpc("anvil_setBalance", [
    dancePublisher.address,
    toHex(RETURN_MINIMUM_WEI),
  ]);
  const danceBaseClient = createPublicClient({
    cacheTime: 0,
    transport: http(node.url, { retryCount: 0 }),
  });

  const runDance = (
    label: string,
    quote?: bigint,
    estimateOverride?: bigint,
  ) => {
    const sent: Hex[] = [];
    const client = new Proxy(danceBaseClient, {
      get(target, prop) {
        if (prop === "getGasPrice" && quote !== undefined)
          return async () => quote;
        if (prop === "estimateGas" && estimateOverride !== undefined)
          return async () => estimateOverride;
        if (prop === "sendRawTransaction")
          return async (p: Parameters<PublicClient["sendRawTransaction"]>[0]) => {
            sent.push(p.serializedTransaction);
            return target.sendRawTransaction(p);
          };
        return Reflect.get(target, prop);
      },
    });
    return sendDanceCommand({
      db: danceRuntime.db,
      client,
      publisher: dancePublisher,
      verifier,
      communityId: keccak256(toHex("dance-reserve")),
      data: toHex(label),
    }).then((receipt) => ({ receipt, raw: sent[0]! }));
  };

  // At 0.001 gwei and exact 0.0001 ETH balance, Dance signs at 0.002 gwei and succeeds.
  const firstDance = await runDance("cmd-return-minimum");
  assert.equal(firstDance.receipt.status, "success");
  assert.equal(
    parseTransaction(firstDance.raw).gasPrice,
    MINIMUM_FRESH_GAS_PRICE,
  );

  // At 0.01 gwei, Dance signs at 0.02 gwei; at 1.5 gwei, clamps to 2 gwei (and <= 0.002 ETH total).
  await node.rpc("anvil_setBalance", [dancePublisher.address, toHex(10n ** 18n)]);
  const scaledDance = await runDance("cmd-2x", 10_000_000n);
  assert.equal(parseTransaction(scaledDance.raw).gasPrice, 20_000_000n);
  const clampedDance = await runDance("cmd-clamp", 1_500_000_000n);
  assert.equal(parseTransaction(clampedDance.raw).gasPrice, 2_000_000_000n);

  // Above 2 gwei cap: refused without claiming a nonce.
  const guardsBefore = await danceRuntime.db
    .prepare("SELECT count(*) AS n FROM transaction_guards")
    .first<number>("n");
  await assert.rejects(
    runDance("cmd-over-cap", 2_000_000_001n),
    /dance_publisher_fee_exceeds_cap/,
  );
  assert.equal(
    await danceRuntime.db
      .prepare("SELECT count(*) AS n FROM transaction_guards")
      .first<number>("n"),
    guardsBefore,
  );
});

test("a signed song waiting on high chain baseFeePerGas shows ONE owner-only notice (dropped and mempool), never on RPC failure, resends exact bytes, and clears when mined", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, db, deployment } = f.application;
  const owner = await f.login("owner");
  const controller = await f.login("controller");
  const member = await f.login("other");

  const readNotices = async (
    store: PublicResultStore,
    cookie: string,
    clock: () => number,
  ) => {
    const response = await communityFetch(
      new Request(`${deployment.origin}/api/notifications`, {
        headers: { cookie },
      }),
      { ...env, PUBLIC_RESULTS: store, CLOCK_NOW: clock },
    );
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as CommunityNotifications).items;
  };

  // --- Scenario A: dropped broadcast waiting on baseFeePerGas > tx.gasPrice ---
  f.chain.dropNextBroadcast();
  const dropped = await f.publish(owner, { stopWhenPostUnconfirmed: true });
  const op = (await db
    .prepare(
      "SELECT operation_id,prepared_json FROM external_operations WHERE job_id=? AND step='publication'",
    )
    .bind(dropped.jobId)
    .first<{ operation_id: string; prepared_json: string }>())!;
  const { signedTransaction: originalRaw, transactionHash: originalHash } =
    JSON.parse(op.prepared_json).replay as {
      signedTransaction: Hex;
      transactionHash: Hex;
    };
  assert.equal(
    parseTransaction(originalRaw).gasPrice,
    MINIMUM_FRESH_GAS_PRICE,
    "fresh song signed with 0.002 gwei reserve",
  );

  // Raise real anvil baseFeePerGas above the signed tx's 0.002 gwei (to 0.005 gwei).
  await f.chain.rpc("anvil_setNextBlockBaseFeePerGas", [toHex(5_000_000n)]);
  await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
  const highBlock = await f.chain.client.getBlock({ blockTag: "latest" });
  assert.equal(highBlock.baseFeePerGas, 5_000_000n);

  let clock = Date.now();
  const store = new PublicResultStore({ now: () => clock, unreachable: () => false });
  const broadcastsBefore = f.chain.broadcastTransactions.length;

  // Tick 1 (t=0): detects high baseFeePerGas without panic-throwing; notice waits NOTICE_MS (1m).
  await communityTick({ ...env, PUBLIC_RESULTS: store, CLOCK_NOW: () => clock });
  assert.equal(f.chain.broadcastTransactions.length, broadcastsBefore);
  assert.deepEqual(await readNotices(store, controller.cookie, () => clock), []);

  // Tick 2 (t=60s): owner sees ONE fee-wait notice; member sees none.
  const firstAt = clock;
  clock += MINUTE;
  await communityTick({ ...env, PUBLIC_RESULTS: store, CLOCK_NOW: () => clock });
  assert.equal(f.chain.broadcastTransactions.length, broadcastsBefore);
  const expectedNotice = [
    {
      kind: "site_job_failing" as const,
      id: `lost_posts:${firstAt}:publication_nonce_fee_too_low`,
      at: firstAt,
      job: "lost_posts" as const,
      reason: "publication_nonce_fee_too_low",
    },
  ];
  assert.deepEqual(
    await readNotices(store, controller.cookie, () => clock),
    expectedNotice,
  );
  assert.deepEqual(await readNotices(store, member.cookie, () => clock), []);

  // Tick 3 (t=120s): still ONE notice with the same stable id, still 0 resends.
  clock += MINUTE;
  await communityTick({ ...env, PUBLIC_RESULTS: store, CLOCK_NOW: () => clock });
  assert.equal(f.chain.broadcastTransactions.length, broadcastsBefore);
  assert.deepEqual(
    await readNotices(store, controller.cookie, () => clock),
    expectedNotice,
  );

  // A failed chain question must NEVER raise publication_nonce_fee_too_low.
  let rpcClock = clock;
  const rpcFailStore = new PublicResultStore({ now: () => rpcClock, unreachable: () => false });
  f.chain.unavailable(true);
  await communityTick({
    ...env,
    PUBLIC_RESULTS: rpcFailStore,
    CLOCK_NOW: () => rpcClock,
  }).catch(() => {});
  rpcClock += MINUTE;
  await communityTick({
    ...env,
    PUBLIC_RESULTS: rpcFailStore,
    CLOCK_NOW: () => rpcClock,
  }).catch(() => {});
  f.chain.unavailable(false);
  const rpcFailItems = await readNotices(
    rpcFailStore,
    controller.cookie,
    () => rpcClock,
  );
  assert.equal(
    rpcFailItems.some(
      (item) =>
        item.kind === "site_job_failing" &&
        item.reason === "publication_nonce_fee_too_low",
    ),
    false,
    "failed RPC reads must never produce the fee-wait notice",
  );

  // Fees fall back to 0.001 gwei: exact stored bytes are resent once, mined, and the notice clears.
  await f.chain.rpc("anvil_setNextBlockBaseFeePerGas", [toHex(1_000_000n)]);
  await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
  clock += MINUTE;
  await communityTick({ ...env, PUBLIC_RESULTS: store, CLOCK_NOW: () => clock });
  assert.equal(
    f.chain.broadcastTransactions.length,
    broadcastsBefore + 1,
    "resent once when baseFee fell",
  );
  assert.equal(
    f.chain.broadcastTransactions.at(-1),
    originalRaw,
    "resent bytes are identical byte for byte",
  );
  await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
  const receipt = await f.chain.client.getTransactionReceipt({
    hash: originalHash,
  });
  assert.equal(receipt.status, "success");
  assert.deepEqual(
    await readNotices(store, controller.cookie, () => clock),
    [],
    "owner notice clears once the fee wait is over",
  );
});

test("a signed song still pending in the mempool under high chain baseFeePerGas shows ONE owner-only notice without resending and clears when mined", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, db, deployment } = f.application;
  const owner = await f.login("owner");
  const controller = await f.login("controller");
  const member = await f.login("other");

  const readNotices = async (
    store: PublicResultStore,
    cookie: string,
    clock: () => number,
  ) => {
    const response = await communityFetch(
      new Request(`${deployment.origin}/api/notifications`, {
        headers: { cookie },
      }),
      { ...env, PUBLIC_RESULTS: store, CLOCK_NOW: clock },
    );
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as CommunityNotifications).items;
  };

  f.chain.dropNextBroadcast();
  const second = await f.publish(owner, { stopWhenPostUnconfirmed: true });
  const secondOp = (await db
    .prepare(
      "SELECT prepared_json FROM external_operations WHERE job_id=? AND step='publication'",
    )
    .bind(second.jobId)
    .first<{ prepared_json: string }>())!;
  const { signedTransaction: poolRaw, transactionHash: poolHash } = JSON.parse(
    secondOp.prepared_json,
  ).replay as { signedTransaction: Hex; transactionHash: Hex };

  // Put the signed tx into anvil's real mempool without mining it, while the
  // chain's latest block reports baseFeePerGas = 0.005 gwei (above its 0.002 gwei
  // signed gasPrice). Anvil evicts underpriced txs when mining a higher-baseFee
  // block, so we override baseFeePerGas on latest-block RPC replies while the
  // transaction remains genuinely pending in Anvil's mempool.
  await f.chain.rpc("evm_setAutomine", [false]);
  await f.chain.rpc("eth_sendRawTransaction", [poolRaw]);
  const originalFetch = globalThis.fetch;
  let overrideBaseFeeHex: Hex | null = toHex(5_000_000n);
  globalThis.fetch = async (input, init) => {
    if (overrideBaseFeeHex) {
      const rawBody =
        typeof init?.body === "string"
          ? init.body
          : init?.body
            ? await new Response(init.body).text()
            : input instanceof Request && input.method === "POST"
              ? await input.clone().text()
              : null;
      if (rawBody && rawBody.includes("eth_getBlockByNumber")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          parsed = null;
        }
        const calls = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object"
            ? [parsed]
            : [];
        const latestIds = new Set(
          calls
            .filter(
              (call: { method?: unknown; params?: unknown }) =>
                call?.method === "eth_getBlockByNumber" &&
                Array.isArray(call.params) &&
                call.params[0] === "latest",
            )
            .map((call: { id?: unknown }) => call.id),
        );
        if (latestIds.size > 0) {
          const response = await originalFetch(
            input,
            init?.body ? { ...init, body: rawBody } : init,
          );
          const payload = await response.json();
          const patch = (item: unknown) => {
            if (
              item &&
              typeof item === "object" &&
              latestIds.has((item as { id?: unknown }).id) &&
              (item as { result?: unknown }).result &&
              typeof (item as { result?: unknown }).result === "object"
            ) {
              return {
                ...item,
                result: {
                  ...(item as { result: Record<string, unknown> }).result,
                  baseFeePerGas: overrideBaseFeeHex,
                },
              };
            }
            return item;
          };
          const updated = Array.isArray(payload)
            ? payload.map(patch)
            : patch(payload);
          return new Response(JSON.stringify(updated), {
            status: response.status,
            headers: { "content-type": "application/json" },
          });
        }
      }
    }
    return originalFetch(input, init);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // Confirm tx is genuinely pending in anvil's mempool at the open nonce while latest baseFee exceeds its gasPrice.
  const latestNonce = await f.chain.client.getTransactionCount({
    address: f.chain.current().publisher,
    blockTag: "latest",
  });
  const pendingNonce = await f.chain.client.getTransactionCount({
    address: f.chain.current().publisher,
    blockTag: "pending",
  });
  assert.equal(latestNonce, parseTransaction(poolRaw).nonce);
  assert.equal(pendingNonce, latestNonce + 1);
  assert.ok(await f.chain.client.getTransaction({ hash: poolHash }));
  assert.equal(
    (await f.chain.client.getBlock({ blockTag: "latest" })).baseFeePerGas,
    5_000_000n,
  );

  let clock = Date.now();
  const poolStore = new PublicResultStore({ now: () => clock, unreachable: () => false });
  const poolBroadcastsBefore = f.chain.broadcastTransactions.length;
  const poolStart = clock;
  await communityTick({
    ...env,
    PUBLIC_RESULTS: poolStore,
    CLOCK_NOW: () => clock,
  });
  clock += MINUTE;
  await communityTick({
    ...env,
    PUBLIC_RESULTS: poolStore,
    CLOCK_NOW: () => clock,
  });
  assert.equal(
    f.chain.broadcastTransactions.length,
    poolBroadcastsBefore,
    "mempool tx is not resent",
  );
  assert.deepEqual(
    await readNotices(poolStore, controller.cookie, () => clock),
    [
      {
        kind: "site_job_failing",
        id: `lost_posts:${poolStart}:publication_nonce_fee_too_low`,
        at: poolStart,
        job: "lost_posts",
        reason: "publication_nonce_fee_too_low",
      },
    ],
  );
  assert.deepEqual(await readNotices(poolStore, member.cookie, () => clock), []);

  // Fees fall back to 0.001 gwei and the pending mempool tx mines without resend; notice clears.
  overrideBaseFeeHex = null;
  await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
  await f.chain.rpc("evm_setAutomine", [true]);
  assert.equal(
    (await f.chain.client.getTransactionReceipt({ hash: poolHash })).status,
    "success",
  );
  clock += MINUTE;
  await communityTick({
    ...env,
    PUBLIC_RESULTS: poolStore,
    CLOCK_NOW: () => clock,
  });
  assert.equal(f.chain.broadcastTransactions.length, poolBroadcastsBefore);
  assert.deepEqual(
    await readNotices(poolStore, controller.cookie, () => clock),
    [],
  );
});
