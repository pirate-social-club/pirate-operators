import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Effect } from "effect";
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeDeployData,
  encodeEventTopics,
  encodeFunctionData,
  http,
  keccak256,
  parseAbiParameters,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { accounts } from "../harness/runtime.ts";
import {
  CanonicalTransactionError,
  canonicalReceiptTransaction,
  type CanonicalReceiptReference,
} from "../packages/community/canonical-transaction.ts";
import { CommunityError } from "../packages/community/common.ts";
import {
  observePublication,
  postsAbi,
  publicationData,
  type FirstPublication,
  type PostsProfile,
} from "../packages/community/post-chain.ts";
import {
  publicationStep,
  type OperationResult,
  type PublicationDriver,
} from "../packages/community/publication.ts";
import {
  loadJob,
  resumeUncertainJob,
} from "../packages/community/publication-store.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  sharedRegistryV4Abi,
  sharedRegistryV4Build,
  sharedRegistryV4InitCode,
  sharedSourceSha256V4,
  verifySharedSourceV4,
  type SharedRegistrySourceV4,
} from "../packages/community-names/v4-source.ts";
import { V4RegistryError } from "../packages/community-names/v4-codec.ts";
import { digest } from "../packages/protocol/index.ts";
import {
  resultsV4Abi,
  resultsV4Domain,
} from "../packages/protocol/learning-results-v4.ts";
import { revocationTypes } from "../packages/protocol/learning-results.ts";
import {
  observeStudyWithdrawal,
  type OriginalStudyWithdrawal,
  type StudyWithdrawalSource,
} from "../services/study-withdrawal-proof.ts";
import { communityRuntime } from "./community-runtime.ts";
import { startHostedAnvil } from "./fixtures/hosted-community-enrollment.ts";

async function startJsonRpcServer(
  handler: (body: {
    id: number | string | null;
    method: string;
    params?: unknown[];
  }) => Promise<{ result?: unknown; error?: { code: number; message: string } }>,
) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const out = await handler(body);
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, ...out }));
      } catch {
        res.writeHead(500).end("rpc_proxy_error");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("Anvil 6343: canonicalReceiptTransaction succeeds when by-hash is stale and index RPCs fail -32601", async (t) => {
  const now = Math.floor(Date.now() / 1000);
  const anvil = await startHostedAnvil({ chainId: 6343, initialTimestamp: now });
  t.after(() => anvil.stop());

  const anvilClient = createPublicClient({ transport: http(anvil.url) });
  const sender = accounts[0]!;
  await anvilClient.request({
    method: "anvil_setBalance" as never,
    params: [sender.address, "0x56bc75e2d63100000"] as never,
  });
  const wallet = createWalletClient({
    account: sender,
    transport: http(anvil.url),
  });

  await anvilClient.request({
    method: "evm_setAutomine" as never,
    params: [false] as never,
  });
  const nonce = await anvilClient.getTransactionCount({
    address: sender.address,
  });
  const hash0 = await wallet.sendTransaction({
    chain: null,
    to: accounts[1]!.address,
    value: 1n,
    nonce,
    gas: 21000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
  });
  const hash1 = await wallet.sendTransaction({
    chain: null,
    to: accounts[2]!.address,
    value: 2n,
    nonce: nonce + 1,
    gas: 21000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
  });
  await anvilClient.request({ method: "evm_mine" as never, params: [] as never });
  await anvilClient.request({
    method: "evm_setAutomine" as never,
    params: [true] as never,
  });

  const calls: Array<{ method: string; params?: unknown[] }> = [];
  const staleBlockHash = `0x${"de".repeat(32)}` as Hex;
  const proxy = await startJsonRpcServer(async (body) => {
    calls.push({ method: body.method, params: body.params });
    if (
      body.method === "eth_getTransactionByBlockNumberAndIndex" ||
      body.method === "eth_getTransactionByBlockHashAndIndex"
    ) {
      return { error: { code: -32601, message: "Method not found" } };
    }
    const upstream = await fetch(anvil.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = (await upstream.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
    if (body.method === "eth_getTransactionByHash" && parsed.result) {
      return { result: { ...parsed.result, blockHash: staleBlockHash } };
    }
    return parsed;
  });
  t.after(() => proxy.close());

  const replicaClient = createPublicClient({ transport: http(proxy.url) });
  const head = await replicaClient.getBlockNumber({ cacheTime: 0 });
  const receipt0 = await replicaClient.getTransactionReceipt({ hash: hash0 });
  const receipt1 = await replicaClient.getTransactionReceipt({ hash: hash1 });
  assert.equal(receipt0.transactionIndex, 0);
  assert.equal(receipt1.transactionIndex, 1);

  calls.length = 0;
  const matched0 = await canonicalReceiptTransaction(replicaClient, {
    hash: hash0,
    receipt: receipt0,
    head,
  });
  const matched1 = await canonicalReceiptTransaction(replicaClient, {
    hash: hash1,
    receipt: receipt1,
    head,
  });

  assert.equal(matched0.transaction.hash, hash0);
  assert.equal(matched0.transaction.transactionIndex, 0);
  assert.equal(matched0.transaction.blockHash, receipt0.blockHash);
  assert.equal(matched1.transaction.hash, hash1);
  assert.equal(matched1.transaction.transactionIndex, 1);
  assert.equal(matched1.transaction.blockHash, receipt1.blockHash);

  assert.equal(
    calls.filter((c) => c.method === "eth_getTransactionByHash").length,
    0,
  );
  assert.equal(
    calls.filter((c) => c.method === "eth_getTransactionByBlockNumberAndIndex")
      .length,
    0,
  );
  assert.equal(
    calls.filter((c) => c.method === "eth_getTransactionByBlockHashAndIndex")
      .length,
    0,
  );
  const blockCalls = calls.filter((c) => c.method === "eth_getBlockByNumber");
  assert.equal(blockCalls.length, 2);
  assert.ok(blockCalls.every((c) => c.params?.[1] === true));
});

test("canonicalReceiptTransaction rejects absent/null, wrong/duplicate hash, index, slot, height, block/tx hash disagreement, and future", async () => {
  const hash = `0x${"11".repeat(32)}` as Hex;
  const otherHash = `0x${"22".repeat(32)}` as Hex;
  const blockHash = `0x${"33".repeat(32)}` as Hex;
  const otherBlockHash = `0x${"44".repeat(32)}` as Hex;
  const baseReceipt: CanonicalReceiptReference = {
    transactionHash: hash,
    blockNumber: 100n,
    blockHash,
    transactionIndex: 0,
  };
  const baseTx = {
    hash,
    blockNumber: 100n,
    blockHash,
    transactionIndex: 0,
    chainId: 6343,
    from: accounts[0]!.address,
    to: accounts[1]!.address,
    value: 0n,
    input: "0x" as Hex,
  };
  const otherTx = { ...baseTx, hash: otherHash, transactionIndex: 1 };

  const runCase = async (
    receipt: CanonicalReceiptReference,
    head: bigint,
    blockResult: unknown,
    expectedCode: string,
  ) => {
    let getBlockCalls = 0;
    const client = {
      getBlock: async (args: {
        blockNumber: bigint;
        includeTransactions?: boolean;
      }) => {
        getBlockCalls++;
        assert.equal(args.includeTransactions, true);
        return blockResult;
      },
      getTransaction: async () => {
        throw new Error("must_not_call_getTransaction");
      },
    } as unknown as PublicClient;
    await assert.rejects(
      canonicalReceiptTransaction(client, { hash, receipt, head }),
      (error: unknown) =>
        error instanceof CanonicalTransactionError &&
        error.code === expectedCode,
    );
    return getBlockCalls;
  };

  assert.equal(
    await runCase(
      baseReceipt,
      99n,
      { number: 100n, hash: blockHash, transactions: [baseTx] },
      "canonical_transaction_future_block",
    ),
    0,
  );
  assert.equal(
    await runCase(
      { ...baseReceipt, transactionHash: otherHash },
      100n,
      { number: 100n, hash: blockHash, transactions: [baseTx] },
      "canonical_transaction_receipt_mismatch",
    ),
    0,
  );
  await runCase(
    baseReceipt,
    100n,
    { number: 100n, hash: blockHash, transactions: [] },
    "canonical_transaction_missing",
  );
  await runCase(
    baseReceipt,
    100n,
    { number: 100n, hash: blockHash, transactions: [null] },
    "canonical_transaction_missing",
  );
  await runCase(
    baseReceipt,
    100n,
    { number: 100n, hash: blockHash, transactions: [hash] },
    "canonical_transaction_slot_mismatch",
  );
  await runCase(
    baseReceipt,
    100n,
    { number: 100n, hash: blockHash, transactions: [otherTx] },
    "canonical_transaction_missing",
  );
  await runCase(
    baseReceipt,
    100n,
    { number: 100n, hash: blockHash, transactions: [baseTx, baseTx] },
    "canonical_transaction_duplicate",
  );
  await runCase(
    baseReceipt,
    100n,
    {
      number: 100n,
      hash: blockHash,
      transactions: [
        { ...otherTx, transactionIndex: 0 },
        { ...baseTx, transactionIndex: 1 },
      ],
    },
    "canonical_transaction_slot_mismatch",
  );
  await runCase(
    baseReceipt,
    100n,
    {
      number: 100n,
      hash: blockHash,
      transactions: [{ ...baseTx, transactionIndex: 1 }],
    },
    "canonical_transaction_metadata_mismatch",
  );
  await runCase(
    baseReceipt,
    100n,
    { number: 101n, hash: blockHash, transactions: [baseTx] },
    "canonical_transaction_block_mismatch",
  );
  await runCase(
    baseReceipt,
    100n,
    {
      number: 100n,
      hash: blockHash,
      transactions: [{ ...baseTx, blockNumber: 99n }],
    },
    "canonical_transaction_metadata_mismatch",
  );
  // The placeholder in both the receipt and the block agrees, and proves nothing.
  const early = `0x${"ff".repeat(32)}` as Hex;
  await runCase(
    { ...baseReceipt, blockHash: early },
    100n,
    { number: 100n, hash: early, transactions: [{ ...baseTx, blockHash: early }] },
    "canonical_transaction_receipt_mismatch",
  );
  for (const wrong of [{ blockNumber: 99n }, { transactionIndex: 1 }])
    await runCase(
      baseReceipt,
      100n,
      { number: 100n, hash: blockHash, transactions: [{ ...baseTx, blockHash: early, ...wrong }] },
      "canonical_transaction_metadata_mismatch",
    );
  await runCase(
    baseReceipt,
    100n,
    { number: 100n, hash: otherBlockHash, transactions: [baseTx] },
    "canonical_transaction_block_mismatch",
  );
  await runCase(
    baseReceipt,
    100n,
    {
      number: 100n,
      hash: blockHash,
      transactions: [{ ...baseTx, blockHash: otherBlockHash }],
    },
    "canonical_transaction_metadata_mismatch",
  );
});

test("observePublication succeeds under stale by-hash and enforces input, sender, recipient, value, authority and block domain errors", async () => {
  const hash = `0x${"11".repeat(32)}` as Hex;
  const blockHash = `0x${"22".repeat(32)}` as Hex;
  const otherHash = `0x${"33".repeat(32)}` as Hex;
  const code = "0x6001600055" as Hex;
  const uri = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const profile: PostsProfile = {
    address: `0x${"aa".repeat(20)}` as Address,
    runtimeCodeHash: keccak256(code),
    deploymentBlock: 1n,
  };
  const config = {
    chainId: 6343,
    communityId: hash,
    configurationRevision: 1,
    directory: `0x${"bb".repeat(20)}` as Address,
    postsContract: profile.address,
    publisher: `0x${"cc".repeat(20)}` as Address,
  } as CommunityConfig;
  const input: FirstPublication = {
    communityId: hash,
    postId: hash,
    configurationRevision: 1,
    authorId: hash,
    manifestSha256: hash,
    manifestURI: uri,
  };
  const data = publicationData(input);
  const baseTx = {
    hash,
    chainId: 6343,
    from: config.publisher,
    to: profile.address,
    value: 0n,
    input: data,
    blockNumber: 100n,
    blockHash,
    transactionIndex: 0,
  };
  const makeClient = (
    txOverride: Partial<typeof baseTx> = {},
    blockHashOverride: Hex = blockHash,
  ) =>
    ({
      getChainId: async () => 6343,
      getBlockNumber: async () => 101n,
      getCode: async () => code,
      readContract: async () => config.directory,
      getTransaction: async () => ({
        ...baseTx,
        blockHash: `0x${"fe".repeat(32)}` as Hex,
      }),
      getTransactionReceipt: async () => ({
        status: "success",
        transactionHash: hash,
        transactionIndex: 0,
        blockNumber: 100n,
        blockHash,
        logs: [
          {
            address: profile.address,
            topics: encodeEventTopics({
              abi: postsAbi,
              eventName: "PostRevisionPublished",
              args: {
                communityId: input.communityId,
                postId: input.postId,
                authorId: input.authorId,
              },
            }),
            data: encodeAbiParameters(
              [
                { type: "uint8" },
                { type: "uint64" },
                { type: "uint64" },
                { type: "bytes32" },
                { type: "string" },
              ],
              [0, 1n, 1n, hash, uri],
            ),
          },
        ],
      }),
      getBlock: async ({
        includeTransactions,
      }: {
        blockNumber: bigint;
        includeTransactions?: boolean;
      }) => ({
        number: 100n,
        hash: blockHashOverride,
        transactions: includeTransactions
          ? [{ ...baseTx, ...txOverride }]
          : [hash],
      }),
    }) as unknown as PublicClient;

  const ok = await observePublication(
    makeClient(),
    profile,
    config,
    hash,
    config.publisher,
    input,
  );
  assert.equal(ok?.transactionHash, hash);
  // The block lists the song with the placeholder from before it was closed.
  for (const early of [`0x${"ff".repeat(32)}` as Hex, null])
    assert.deepEqual(
      await observePublication(
        makeClient({ blockHash: early as Hex }),
        profile,
        config,
        hash,
        config.publisher,
        input,
      ),
      ok,
    );

  for (const override of [
    { input: "0x1234" as Hex },
    { from: `0x${"dd".repeat(20)}` as Address },
    { to: `0x${"ee".repeat(20)}` as Address },
    { value: 1n },
    { chainId: 1 },
  ]) {
    await assert.rejects(
      observePublication(
        makeClient(override),
        profile,
        config,
        hash,
        config.publisher,
        input,
      ),
      /publication_transaction_mismatch/,
    );
  }
  await assert.rejects(
    observePublication(
      makeClient(),
      profile,
      config,
      hash,
      `0x${"dd".repeat(20)}` as Address,
      input,
    ),
    /publication_authority_mismatch/,
  );
  await assert.rejects(
    observePublication(
      makeClient({}, otherHash),
      profile,
      config,
      hash,
      config.publisher,
      input,
    ),
    /publication_block_changed/,
  );
});

test("observeStudyWithdrawal ignores stale by-hash and returns null on canonical mismatch", async () => {
  const h = (n: string) => digest(n) as Hex;
  const learner = accounts[5]!.address.toLowerCase() as Address;
  const sender = accounts[2]!.address.toLowerCase() as Address;
  const contract = `0x${"44".repeat(20)}` as Address;
  const code = "0x6001600055" as Hex;
  const source: StudyWithdrawalSource = {
    target: { version: 4, chainId: 6343, contract },
    communityId: h("canonical-study-community"),
    runtimeCodeHash: keccak256(code),
  };
  const signature = await accounts[5]!.signTypedData({
    domain: resultsV4Domain(6343, contract),
    types: revocationTypes,
    primaryType: "Revocation",
    message: { learner, nonce: 1n },
  });
  const data = encodeFunctionData({
    abi: resultsV4Abi,
    functionName: "revoke",
    args: [learner, 1n, signature],
  });
  const raw = await accounts[2]!.signTransaction({
    type: "legacy",
    chainId: 6343,
    nonce: 2,
    to: contract,
    gas: 100000n,
    gasPrice: 1n,
    value: 0n,
    data,
  });
  const hash = keccak256(raw);
  const original: OriginalStudyWithdrawal = {
    nonce: "1",
    data,
    transaction: { raw, hash, nonce: 2, sender },
  };
  const ownedHash = h("owned-block");
  const fullTx = {
    hash,
    to: contract,
    from: sender,
    input: data,
    nonce: 2,
    chainId: 6343,
    blockNumber: 90n,
    blockHash: ownedHash,
    transactionIndex: 0,
  };
  let duplicateTx = false;
  const client = {
    getChainId: async () => 6343,
    getCode: async () => code,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "VERSION") return 4;
      if (functionName === "communityId") return source.communityId;
      if (functionName === "revokedAt") return 900n;
      if (functionName === "nextNonce") return 2n;
      throw new Error("unexpected");
    },
    getTransaction: async () => ({
      ...fullTx,
      blockHash: h("stale-by-hash"),
    }),
    getTransactionReceipt: async () => ({
      status: "success",
      transactionHash: hash,
      blockNumber: 90n,
      blockHash: ownedHash,
      transactionIndex: 0,
      logs: [
        {
          address: contract,
          blockNumber: 90n,
          blockHash: ownedHash,
          transactionHash: hash,
          transactionIndex: 0,
          logIndex: 0,
          removed: false,
          topics: encodeEventTopics({
            abi: resultsV4Abi,
            eventName: "Revoked",
            args: { learner },
          }),
          data: encodeAbiParameters(
            parseAbiParameters("uint64 nonce,uint64 revokedAt"),
            [1n, 900n],
          ),
        },
      ],
    }),
    getBlock: async (a: {
      blockTag?: string;
      blockNumber?: bigint;
      includeTransactions?: boolean;
    }) => {
      if (a.blockTag === "safe" || a.blockNumber === 100n) {
        return {
          number: 100n,
          hash: h("safe-anchor"),
          timestamp: 1000n,
          transactions: [] as Hex[],
        };
      }
      return {
        number: 90n,
        hash: ownedHash,
        timestamp: 900n,
        transactions: a.includeTransactions
          ? duplicateTx
            ? [fullTx, fullTx]
            : [fullTx]
          : [hash],
      };
    },
  } as unknown as PublicClient;

  const proof = await observeStudyWithdrawal({
    client,
    source,
    learner,
    original,
  });
  assert.equal(proof?.kind, "success");
  assert.equal(proof?.revokedAtS, 900);

  duplicateTx = true;
  assert.equal(
    await observeStudyWithdrawal({ client, source, learner, original }),
    null,
  );
});

test("verifySharedSourceV4 succeeds under stale by-hash and maps canonical mismatch to deployment_mismatch", async (t) => {
  const now = Math.floor(Date.now() / 1000);
  const anvil = await startHostedAnvil({
    chainId: 6343,
    initialTimestamp: now,
    args: [
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--chain-id",
      "6343",
      "--timestamp",
      String(now),
      "--slots-in-an-epoch",
      "1",
      "--code-size-limit",
      "524288",
    ],
  });
  t.after(() => anvil.stop());

  const anvilClient = createPublicClient({ transport: http(anvil.url) });
  const deployer = accounts[0]!;
  await anvilClient.request({
    method: "anvil_setBalance" as never,
    params: [deployer.address, "0x56bc75e2d63100000"] as never,
  });
  const wallet = createWalletClient({
    account: deployer,
    transport: http(anvil.url),
  });
  const admin = accounts[1]!.address;
  const treasury = accounts[3]!.address;
  const mockUsdc = JSON.parse(
    readFileSync(new URL("../fixtures/hns-v4-mock-usdc.json", import.meta.url), "utf8"),
  ) as { abi: typeof sharedRegistryV4Abi; bytecode: Hex };
  const usdcHash = await wallet.sendTransaction({
    chain: null,
    data: encodeDeployData({
      abi: mockUsdc.abi,
      bytecode: mockUsdc.bytecode,
      args: [],
    }),
    gas: 3_000_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
  });
  const usdcReceipt = await anvilClient.waitForTransactionReceipt({
    hash: usdcHash,
  });
  assert.equal(usdcReceipt.status, "success");
  const paymentToken = usdcReceipt.contractAddress!;
  const checkers = [admin];
  const threshold = 1;
  const deployCalldata = encodeDeployData({
    abi: sharedRegistryV4Abi,
    bytecode: sharedRegistryV4InitCode,
    args: [admin, paymentToken, treasury, checkers, threshold],
  });
  const deployHash = await wallet.sendTransaction({
    chain: null,
    data: deployCalldata,
    gas: 16_000_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
  });
  const deployReceipt = await anvilClient.waitForTransactionReceipt({
    hash: deployHash,
  });
  assert.equal(deployReceipt.status, "success");
  await anvilClient.request({ method: "evm_mine" as never, params: [] as never });
  await anvilClient.request({ method: "evm_mine" as never, params: [] as never });

  const deployedAddress = deployReceipt.contractAddress!;
  const runtimeCode = (await anvilClient.getCode({ address: deployedAddress }))!;
  const source: SharedRegistrySourceV4 = {
    schema: "pirate.shared-registry-source/5",
    protocolVersion: 5,
    sourceCommit: "0".repeat(40),
    sourceSha256: sharedRegistryV4Build.sourceSha256,
    abiSha256: sharedRegistryV4Build.abiSha256,
    chainId: 6343,
    registry: deployedAddress,
    runtimeCodeHash: keccak256(runtimeCode),
    deployment: {
      blockNumber: deployReceipt.blockNumber.toString(),
      blockHash: deployReceipt.blockHash,
      transactionHash: deployHash,
    },
    constructor: { admin, paymentToken, treasury, checkers, threshold },
  };
  const expectedSourceSha256 = sharedSourceSha256V4(source);
  const deployBlockHex = `0x${deployReceipt.blockNumber.toString(16)}`;
  let omitFullTx = false,
    earlyFullTx = false;
  const proxy = await startJsonRpcServer(async (body) => {
    if (
      body.method === "eth_getTransactionByBlockNumberAndIndex" ||
      body.method === "eth_getTransactionByBlockHashAndIndex"
    ) {
      return { error: { code: -32601, message: "Method not found" } };
    }
    const upstream = await fetch(anvil.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = (await upstream.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
    if (body.method === "eth_getTransactionByHash" && parsed.result) {
      return {
        result: { ...parsed.result, blockHash: `0x${"ab".repeat(32)}` },
      };
    }
    if (
      earlyFullTx &&
      body.method === "eth_getBlockByNumber" &&
      body.params?.[1] === true &&
      parsed.result
    ) {
      const transactions = parsed.result.transactions as object[];
      return {
        result: {
          ...parsed.result,
          transactions: transactions.map((tx) => ({ ...tx, blockHash: `0x${"ff".repeat(32)}` })),
        },
      };
    }
    if (
      omitFullTx &&
      body.method === "eth_getBlockByNumber" &&
      body.params?.[0] === deployBlockHex &&
      body.params?.[1] === true &&
      parsed.result
    ) {
      return { result: { ...parsed.result, transactions: [] } };
    }
    return parsed;
  });
  t.after(() => proxy.close());

  const verified = await verifySharedSourceV4({
    source,
    expectedSourceSha256,
    rpcUrl: proxy.url,
    maxAgeSeconds: 300,
    now: () => BigInt(now) + 10n,
  });
  assert.equal(
    verified.source.registry.toLowerCase(),
    deployedAddress.toLowerCase(),
  );

  // The node keeps its answer from before the block was closed.
  earlyFullTx = true;
  assert.deepEqual(
    (
      await verifySharedSourceV4({
        source,
        expectedSourceSha256,
        rpcUrl: proxy.url,
        maxAgeSeconds: 300,
        now: () => BigInt(now) + 10n,
      })
    ).source,
    verified.source,
  );

  earlyFullTx = false;
  omitFullTx = true;
  await assert.rejects(
    verifySharedSourceV4({
      source,
      expectedSourceSha256,
      rpcUrl: proxy.url,
      maxAgeSeconds: 300,
      now: () => BigInt(now) + 10n,
    }),
    (error: unknown) =>
      error instanceof V4RegistryError && error.code === "deployment_mismatch",
  );
});

test("publicationStep preserves external_result_uncertain and exposes only allowlisted or mapped reconcileErrorCode", async () => {
  const f = await communityRuntime();
  try {
    await f.db.batch([
      f.db.prepare(
        "INSERT INTO community_accounts VALUES('private-account','public-author',0)",
      ),
      f.db.prepare(
        `INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,upload_state,created_at,sealed_at)
        VALUES('submission','private-account','public-author','post','once','hash','{}','moss','{}','hash',1,'object','sealed',0,0)`,
      ),
      f.db.prepare(
        "INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,attempts,due_at,created_at,updated_at) VALUES('job','submission','hash','{}','publication',1000,0,0,0)",
      ),
    ]);
    let time = 1000;
    let executeCalls = 0;
    const clock = { now: () => time };
    let reconcileMode:
      | "allowlisted"
      | "opaque_provider_code"
      | "unallowlisted_community"
      | "timeout_name"
      | "raw_message"
      | "confirm" = "allowlisted";

    const driver: PublicationDriver = {
      async request(job, step) {
        return { input: job.input_hash, step };
      },
      async prepare(op) {
        return {
          replay: {
            kind: "provider_idempotency",
            provider: "simulated/1",
            key: op.operation_id,
          },
          payload: { ok: true },
        };
      },
      async execute() {
        executeCalls++;
        throw new Error("lost response");
      },
      async reconcile(op) {
        if (reconcileMode === "allowlisted") {
          throw new CommunityError("publication_transaction_mismatch", 503);
        }
        if (reconcileMode === "opaque_provider_code") {
          throw Object.assign(new Error("provider failure"), {
            code: "opaque_provider_code_01",
          });
        }
        if (reconcileMode === "unallowlisted_community") {
          throw new CommunityError("opaque_provider_code_01", 503);
        }
        if (reconcileMode === "timeout_name") {
          throw Object.assign(new Error("timed out"), {
            name: "TimeoutError",
          });
        }
        if (reconcileMode === "raw_message") {
          throw new Error("https://example.invalid raw rpc payload");
        }
        const confirmed: OperationResult = {
          kind: "confirmed",
          providerId: op.operation_id,
          value: { ok: true },
        };
        return confirmed;
      },
      async validate() {},
    };

    const run = () =>
      Effect.runPromise(publicationStep(f.db, "job", driver, clock));
    const readJob = () =>
      f.db
        .prepare(
          "SELECT phase,error_code,progress_json,attempts FROM publication_jobs WHERE job_id='job'",
        )
        .first<{
          phase: string;
          error_code: string | null;
          progress_json: string;
          attempts: number;
        }>();

    assert.equal(await run(), "uncertain");
    assert.equal((await readJob())!.error_code, "external_result_uncertain");
    assert.equal(executeCalls, 1);

    const checkCase = async (
      mode: typeof reconcileMode,
      expectedDiagnostic: string,
    ) => {
      reconcileMode = mode;
      await resumeUncertainJob(f.db, "job", "private-account", time);
      assert.equal(await run(), "uncertain");
      const row = (await readJob())!;
      assert.equal(row.phase, "uncertain");
      assert.equal(row.error_code, "external_result_uncertain");
      const progress = JSON.parse(row.progress_json) as Record<string, unknown>;
      assert.equal(progress.reconcileErrorCode, expectedDiagnostic);
      assert.equal(progress.resumePhase, "publication");
      assert.doesNotMatch(
        row.progress_json,
        /example\.invalid|opaque_provider_code_01/,
      );
    };

    await checkCase("allowlisted", "publication_transaction_mismatch");
    await checkCase("opaque_provider_code", "reconcile_error");
    await checkCase("unallowlisted_community", "reconcile_error");
    await checkCase("timeout_name", "reconcile_timeout");
    await checkCase("raw_message", "reconcile_error");

    reconcileMode = "confirm";
    await resumeUncertainJob(f.db, "job", "private-account", time);
    assert.equal(await run(), "published");
    const advanced = await loadJob(f.db, "job");
    assert.equal(advanced.phase, "published");
    assert.equal(
      "reconcileErrorCode" in JSON.parse(advanced.progress_json),
      false,
    );
    assert.equal(executeCalls, 1);
    assert.ok((await readJob())!.attempts > 1000);
  } finally {
    await f.dispose();
  }
});
