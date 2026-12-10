import assert from "node:assert/strict";
import test from "node:test";
import {
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  toHex,
  type Address,
  type Hex,
  type RpcLog,
} from "viem";
import {
  DEFAULT_LOG_CHUNK_BLOCKS,
  classifyLogError,
  scanChunkedLogs,
} from "../packages/community/directory-log-pages.ts";
import { CommunityError } from "../packages/community/common.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { readCommunityBoundLogs } from "../deploy/linux/web2-profile-authority.ts";

const DIRECTORY = "0x1111111111111111111111111111111111111111" as Address;
const COMMUNITY_ID = (`0x${"22".repeat(32)}`) as Hex;
const COMMUNITY_KEY = (`0x${"33".repeat(32)}`) as Hex;
const INSTALLATION_ID = (`0x${"44".repeat(32)}`) as Hex;

const COMMUNITY_BOUND_EVENT = directoryV3Abi.find(
  (entry) => entry.type === "event" && entry.name === "CommunityBound",
)!;

function communityBoundRpcLog(blockNumber: bigint, txSeed: string): RpcLog {
  const topics = encodeEventTopics({
    abi: [COMMUNITY_BOUND_EVENT],
    eventName: "CommunityBound",
    args: {
      communityId: COMMUNITY_ID,
    },
  });
  const data = encodeAbiParameters(
    [
      {
        name: "binding",
        type: "tuple",
        components: [
          { name: "communityKey", type: "bytes32" },
          { name: "installationId", type: "bytes32" },
        ],
      },
    ],
    [{ communityKey: COMMUNITY_KEY, installationId: INSTALLATION_ID }],
  );
  return {
    address: DIRECTORY,
    topics: topics as [Hex, ...Hex[]],
    data,
    blockNumber: toHex(blockNumber),
    blockHash: keccak256(toHex(`block:${blockNumber}`)),
    transactionHash: keccak256(toHex(txSeed)),
    transactionIndex: "0x0",
    logIndex: "0x0",
    removed: false,
  };
}

function makeMockClient(
  handler: (from: bigint, to: bigint) => RpcLog[],
) {
  const calls: [bigint, bigint][] = [];
  const client = createPublicClient({
    transport: custom(
      {
        async request(input) {
          assert.equal(input.method, "eth_getLogs");
          const filter = (input.params as [{ fromBlock: Hex; toBlock: Hex }])[0];
          const from = BigInt(filter.fromBlock);
          const to = BigInt(filter.toBlock);
          calls.push([from, to]);
          return handler(from, to);
        },
      },
      { retryCount: 0 },
    ),
  });
  return { client, calls };
}

test("multi-chunk scan finds CommunityBound across 50,000-block windows up to canonical safe block", async () => {
  const deploymentBlock = 1_000n;
  const safeBlock = 125_999n;
  const bindingBlock = 75_432n;
  const boundLog = communityBoundRpcLog(bindingBlock, "tx-bound-1");

  const { client, calls } = makeMockClient((from, to) =>
    from <= bindingBlock && bindingBlock <= to ? [boundLog] : [],
  );

  const logs = await readCommunityBoundLogs(
    client,
    { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock },
    safeBlock,
    { sleep: async () => {} },
  );

  assert.equal(DEFAULT_LOG_CHUNK_BLOCKS, 50_000n);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.transactionHash, boundLog.transactionHash);
  assert.equal(logs[0]?.blockNumber, bindingBlock);
  assert.deepEqual(calls, [
    [1_000n, 50_999n],
    [51_000n, 100_999n],
    [101_000n, 125_999n],
  ]);
  for (const [, to] of calls) {
    assert.ok(to <= safeBlock, "chunk upper bound must never exceed safe block");
  }
});

test("transient timeout and 5xx errors retry boundedly and recover on the same chunk", async () => {
  const deploymentBlock = 10_000n;
  const safeBlock = 70_000n;
  const bindingBlock = 65_000n;
  const boundLog = communityBoundRpcLog(bindingBlock, "tx-transient-retry");

  let chunk1Timeouts = 2;
  let chunk2ServerErrors = 1;
  const delays: number[] = [];

  const { client, calls } = makeMockClient((from, to) => {
    if (from === 10_000n && chunk1Timeouts > 0) {
      chunk1Timeouts--;
      throw Object.assign(new Error("The request took too long to respond."), {
        name: "TimeoutError",
      });
    }
    if (from === 60_000n && chunk2ServerErrors > 0) {
      chunk2ServerErrors--;
      throw Object.assign(new Error("HTTP 503 service unavailable"), {
        status: 503,
      });
    }
    return from <= bindingBlock && bindingBlock <= to ? [boundLog] : [];
  });

  const logs = await readCommunityBoundLogs(
    client,
    { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock },
    safeBlock,
    {
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );

  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.transactionHash, boundLog.transactionHash);
  assert.deepEqual(calls, [
    [10_000n, 59_999n],
    [10_000n, 59_999n],
    [10_000n, 59_999n],
    [60_000n, 70_000n],
    [60_000n, 70_000n],
  ]);
  assert.deepEqual(delays, [250, 1000, 250]);
});

test("adaptive window halving recovers from span limit, result limit, and persistent wide-chunk timeout", async () => {
  const deploymentBlock = 1_000n;
  const safeBlock = 50_999n;
  const bindingBlock = 38_000n;
  const boundLog = communityBoundRpcLog(bindingBlock, "tx-halved-span");

  // Span limit forces 50,000 -> 25,000 -> 12,500 and remembers 12,500.
  const spanMock = makeMockClient((from, to) => {
    if (to - from + 1n > 15_000n) {
      throw Object.assign(new Error("block range is too wide"), { code: -32602 });
    }
    return from <= bindingBlock && bindingBlock <= to ? [boundLog] : [];
  });
  const spanLogs = await readCommunityBoundLogs(
    spanMock.client,
    { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock },
    safeBlock,
    { sleep: async () => {} },
  );
  assert.equal(spanLogs.length, 1);
  assert.equal(spanLogs[0]?.transactionHash, boundLog.transactionHash);
  assert.deepEqual(spanMock.calls, [
    [1_000n, 50_999n],
    [1_000n, 25_999n],
    [1_000n, 13_499n],
    [13_500n, 25_999n],
    [26_000n, 38_499n],
    [38_500n, 50_999n],
  ]);

  // Result limit scopes halving to each failing subrange: [1_000, 50_999] splits
  // into [1_000, 25_999] -> [1_000, 13_499] + [13_500, 25_999], then probes
  // [26_000, 50_999] -> [26_000, 38_499] + [38_500, 50_999].
  const resultMock = makeMockClient((from, to) => {
    if (to - from + 1n > 15_000n) {
      throw Object.assign(new Error("query returned more than 10000 results"), {
        code: -32005,
      });
    }
    return from <= bindingBlock && bindingBlock <= to ? [boundLog] : [];
  });
  const resultLogs = await readCommunityBoundLogs(
    resultMock.client,
    { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock },
    safeBlock,
    { sleep: async () => {} },
  );
  assert.equal(resultLogs.length, 1);
  assert.equal(resultLogs[0]?.transactionHash, boundLog.transactionHash);
  assert.deepEqual(resultMock.calls, [
    [1_000n, 50_999n],
    [1_000n, 25_999n],
    [1_000n, 13_499n],
    [13_500n, 25_999n],
    [26_000n, 50_999n],
    [26_000n, 38_499n],
    [38_500n, 50_999n],
  ]);

  // Persistent wide-chunk timeout retries then halves 50,000 -> 25,000 -> 12,500.
  const timeoutMock = makeMockClient((from, to) => {
    if (to - from + 1n > 15_000n) {
      throw new Error("request timed out");
    }
    return from <= bindingBlock && bindingBlock <= to ? [boundLog] : [];
  });
  const timeoutLogs = await readCommunityBoundLogs(
    timeoutMock.client,
    { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock },
    safeBlock,
    { maxRetriesPerChunk: 1, sleep: async () => {} },
  );
  assert.equal(timeoutLogs.length, 1);
  assert.equal(timeoutLogs[0]?.transactionHash, boundLog.transactionHash);
  assert.deepEqual(timeoutMock.calls, [
    [1_000n, 50_999n],
    [1_000n, 50_999n],
    [1_000n, 25_999n],
    [1_000n, 13_499n],
    [13_500n, 25_999n],
    [26_000n, 38_499n],
    [38_500n, 50_999n],
  ]);
});

test("retry and halving exhaustion fails cleanly without unbounded requests", async () => {
  const timeoutMock = makeMockClient(() => {
    throw new Error("request timed out");
  });
  await assert.rejects(
    readCommunityBoundLogs(
      timeoutMock.client,
      { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock: 1_000n },
      100_999n,
      { maxRetriesPerChunk: 2, maxTimeoutHalvings: 3, sleep: async () => {} },
    ),
    /request timed out/,
  );
  // 3 attempts at 50k + 3 halving attempts (25k, 12.5k, 6.25k) = 6 total calls.
  assert.deepEqual(timeoutMock.calls, [
    [1_000n, 50_999n],
    [1_000n, 50_999n],
    [1_000n, 50_999n],
    [1_000n, 25_999n],
    [1_000n, 13_499n],
    [1_000n, 7_249n],
  ]);

  const outageMock = makeMockClient(() => {
    throw Object.assign(new Error("service unavailable"), { status: 503 });
  });
  await assert.rejects(
    readCommunityBoundLogs(
      outageMock.client,
      { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock: 1_000n },
      100_999n,
      { maxRetriesPerChunk: 2, sleep: async () => {} },
    ),
    /service unavailable/,
  );
  assert.deepEqual(outageMock.calls, [
    [1_000n, 50_999n],
    [1_000n, 50_999n],
    [1_000n, 50_999n],
  ]);

  // Non-retryable auth/rate errors fail immediately without retry or halving.
  const authMock = makeMockClient(() => {
    throw Object.assign(new Error("forbidden"), { status: 403 });
  });
  await assert.rejects(
    readCommunityBoundLogs(
      authMock.client,
      { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock: 1_000n },
      100_999n,
      { sleep: async () => {} },
    ),
    /forbidden/,
  );
  assert.equal(authMock.calls.length, 1);
});

test("duplicate CommunityBound logs across chunks refuse with ambiguous_install_registration 503", async () => {
  const log1 = communityBoundRpcLog(12_000n, "tx-duplicate-1");
  const log2 = communityBoundRpcLog(78_000n, "tx-duplicate-2");

  const { client, calls } = makeMockClient((from, to) => {
    const out: RpcLog[] = [];
    if (from <= 12_000n && 12_000n <= to) out.push(log1);
    if (from <= 78_000n && 78_000n <= to) out.push(log2);
    return out;
  });

  await assert.rejects(
    readCommunityBoundLogs(
      client,
      { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock: 1_000n },
      200_000n,
      { sleep: async () => {} },
    ),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "ambiguous_install_registration" &&
      error.status === 503,
  );
  // Stopped scanning once the second log was found in chunk 2.
  assert.deepEqual(calls, [
    [1_000n, 50_999n],
    [51_000n, 100_999n],
  ]);
});

test("HTTP 429 rate limits and transient network/socket errors retry same chunk while 401/403/invalid-range fail closed immediately", async () => {
  const deploymentBlock = 1_000n;
  const safeBlock = 100_999n;
  const bindingBlock = 75_000n;
  const boundLog = communityBoundRpcLog(bindingBlock, "tx-rate-network-retry");

  let chunk1RateLimits = 2;
  let chunk2SocketErrors = 1;
  let chunk2FetchFailed = 1;
  const delays: number[] = [];

  const { client, calls } = makeMockClient((from, to) => {
    if (from === 1_000n && chunk1RateLimits > 0) {
      chunk1RateLimits--;
      throw Object.assign(new Error("HTTP 429: too many requests"), {
        status: 429,
      });
    }
    if (from === 51_000n && chunk2SocketErrors > 0) {
      chunk2SocketErrors--;
      throw Object.assign(new Error("read ECONNRESET"), {
        code: "ECONNRESET",
      });
    }
    if (from === 51_000n && chunk2FetchFailed > 0) {
      chunk2FetchFailed--;
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("other side closed"), {
          code: "UND_ERR_SOCKET",
        }),
      });
    }
    return from <= bindingBlock && bindingBlock <= to ? [boundLog] : [];
  });

  const logs = await readCommunityBoundLogs(
    client,
    { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock },
    safeBlock,
    {
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.transactionHash, boundLog.transactionHash);
  assert.deepEqual(calls, [
    [1_000n, 50_999n],
    [1_000n, 50_999n],
    [1_000n, 50_999n],
    [51_000n, 100_999n],
    [51_000n, 100_999n],
    [51_000n, 100_999n],
  ]);
  assert.deepEqual(delays, [250, 1000, 250, 1000]);

  // Immediate fail-closed with zero retries on 401, 403, quota, and invalid block range.
  for (const fatal of [
    Object.assign(new Error("unauthorized"), { status: 401 }),
    Object.assign(new Error("forbidden"), { status: 403 }),
    new Error("monthly quota exceeded"),
    Object.assign(new Error("invalid block range"), { status: 400 }),
  ]) {
    const fatalMock = makeMockClient(() => {
      throw fatal;
    });
    await assert.rejects(
      readCommunityBoundLogs(
        fatalMock.client,
        { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock },
        safeBlock,
        { sleep: async () => {} },
      ),
      (error: Error) => error.message.includes(fatal.message),
    );
    assert.equal(fatalMock.calls.length, 1, fatal.message);
  }
});

test("localized results halving resumes maxChunkBlocks for subsequent chunks while span refusals keep a persistent ceiling", async () => {
  const deploymentBlock = 1_000n;
  const safeBlock = 150_999n;
  const bindingBlock = 120_000n;
  const boundLog = communityBoundRpcLog(bindingBlock, "tx-localized-results");

  // Only block 1_000n is dense (any multi-block span containing 1_000n throws results).
  const denseMock = makeMockClient((from, to) => {
    if (from <= 1_000n && 1_000n <= to && to > from) {
      throw Object.assign(new Error("query returned more than 10000 results"), {
        code: -32005,
      });
    }
    return from <= bindingBlock && bindingBlock <= to ? [boundLog] : [];
  });

  const logs = await readCommunityBoundLogs(
    denseMock.client,
    { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock },
    safeBlock,
    { sleep: async () => {} },
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.transactionHash, boundLog.transactionHash);
  // Subsequent sparse chunks must immediately resume full 50,000-block scans
  // rather than getting stuck at 1 block per request.
  assert.deepEqual(denseMock.calls.slice(-2), [
    [51_000n, 100_999n],
    [101_000n, 150_999n],
  ]);
  assert.ok(
    denseMock.calls.length < 40,
    `expected O(log N) localized splits, got ${denseMock.calls.length} calls`,
  );
});

test("readCommunityBoundLogs fails closed with install_safe_view_unavailable 503 when safeBlockNumber < deploymentBlock", async () => {
  const { client, calls } = makeMockClient(() => []);
  await assert.rejects(
    readCommunityBoundLogs(
      client,
      { directory: DIRECTORY, communityId: COMMUNITY_ID, deploymentBlock: 5_000n },
      4_999n,
      { sleep: async () => {} },
    ),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "install_safe_view_unavailable" &&
      error.status === 503,
  );
  assert.equal(calls.length, 0);
});

test("scanChunkedLogs returns empty when fromBlock > toBlock and classifies errors consistently", async () => {
  let called = 0;
  const empty = await scanChunkedLogs(200n, 100n, async () => {
    called++;
    return [];
  });
  assert.deepEqual(empty, []);
  assert.equal(called, 0);

  assert.equal(classifyLogError(new Error("request timed out")), "timeout");
  assert.equal(
    classifyLogError(Object.assign(new Error("gateway timeout"), { status: 504 })),
    "timeout",
  );
  assert.equal(
    classifyLogError(Object.assign(new Error("service unavailable"), { status: 503 })),
    "transient",
  );
  assert.equal(
    classifyLogError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
    "transient",
  );
  assert.equal(
    classifyLogError(Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" })),
    "transient",
  );
  assert.equal(classifyLogError(new TypeError("fetch failed")), "transient");
  assert.equal(
    classifyLogError(Object.assign(new Error("block range is too wide"), { status: 429 })),
    "rate_limit",
  );
  assert.equal(
    classifyLogError(Object.assign(new Error("block range is too wide"), { code: -32602 })),
    "span",
  );
  assert.equal(
    classifyLogError(Object.assign(new Error("query returned more than 10000 results"), { code: -32005 })),
    "results",
  );
  assert.equal(
    classifyLogError(Object.assign(new Error("unauthorized"), { status: 401 })),
    undefined,
  );
  assert.equal(
    classifyLogError(Object.assign(new Error("forbidden"), { status: 403 })),
    undefined,
  );
  assert.equal(classifyLogError(new Error("invalid block range")), undefined);
});
