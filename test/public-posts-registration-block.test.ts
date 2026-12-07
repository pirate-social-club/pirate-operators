import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, HttpRequestError, keccak256, type Hex, type PublicClient } from "viem";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { directoryAbi } from "../packages/community/directory-wire.ts";
import { publicSongs } from "../services/community-public.ts";
import {
  authenticatedRegistrationBlock,
  isRegistrationAnchorFallbackAllowed,
} from "../services/community-registration-block.ts";
import type { PostsProfile } from "../packages/community/post-chain.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";

async function createIndexDb() {
  const sqlite = openSqliteD1(":memory:");
  await sqlite.exec(`
    CREATE TABLE transaction_guards (
      guard_id TEXT PRIMARY KEY,
      valid INTEGER NOT NULL CHECK(valid=1)
    );
    CREATE TABLE public_post_revisions (
      community_id TEXT NOT NULL,
      post_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      author_id TEXT NOT NULL,
      configuration_revision INTEGER NOT NULL,
      manifest_uri TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      block_number TEXT NOT NULL,
      block_hash TEXT NOT NULL,
      transaction_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      quarantined INTEGER NOT NULL DEFAULT 0 CHECK(quarantined IN (0,1)),
      PRIMARY KEY(community_id, post_id, revision)
    );
    CREATE TABLE chain_scan_state (
      chain_id INTEGER NOT NULL,
      contract_address TEXT NOT NULL,
      next_block TEXT NOT NULL,
      checkpoint_hash TEXT,
      PRIMARY KEY(chain_id, contract_address)
    );
  `);
  return {
    db: sqlite as unknown as D1Database,
    dispose: async () => {
      sqlite.close();
    },
  };
}

function fixtureConfig(communityId: Hex, postsContract: `0x${string}`): CommunityConfig {
  return {
    schema: "pirate.community-config/1",
    chainId: 6343,
    directory: "0x1111111111111111111111111111111111111111",
    communityId,
    registry: "0x2222222222222222222222222222222222222222",
    tld: "example",
    configurationRevision: 1,
    postsContract,
    controller: "0x3333333333333333333333333333333333333333",
    publisher: "0x4444444444444444444444444444444444444444",
    operatorPayments: "0x0000000000000000000000000000000000000000",
    learningRecords: "0x0000000000000000000000000000000000000000",
    app: {
      label: "fixture",
      tokenGeneration: "0",
      origin: "https://fixture.example",
      httpsAlias: null,
      hnsIngress: "none",
    },
    feed: {
      endpoint: "https://fixture.example/api/feed",
      signingKeyId: "fixture-key",
    },
    policies: {
      admission: {
        version: "pirate-owner-unregistered/2026-11-12/1",
        sha256: ("0x" + "aa".repeat(32)) as Hex,
      },
      moderationSigner: "0x5555555555555555555555555555555555555555",
    },
    publisherRevocations: [],
  };
}

test("publicSongs starts an empty public posts index at registrationBlock instead of Posts deploymentBlock", async () => {
  const communityId = ("0x" + "ab".repeat(32)) as Hex;
  const postsAddress = "0x6666666666666666666666666666666666666666" as const;
  const runtimeCode = "0x6001600055" as Hex;
  const profile: PostsProfile = {
    address: postsAddress,
    runtimeCodeHash: keccak256(runtimeCode),
    deploymentBlock: 35_319_754n,
  };
  const config = fixtureConfig(communityId, postsAddress);
  const registrationBlock = 36_854_755n;
  const headBlock = 36_855_000n;
  const scannedRanges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  const blockHashFor = (n: bigint) =>
    ("0x" + n.toString(16).padStart(64, "0")) as Hex;

  const client = {
    async getChainId() {
      return 6343;
    },
    async getBlockNumber() {
      return headBlock + 1n;
    },
    async getCode() {
      return runtimeCode;
    },
    async readContract() {
      return config.directory;
    },
    async getLogs(args: { fromBlock: bigint; toBlock: bigint }) {
      scannedRanges.push({ fromBlock: args.fromBlock, toBlock: args.toBlock });
      return [];
    },
    async getBlock(args: { blockNumber: bigint }) {
      return {
        number: args.blockNumber,
        hash: blockHashFor(args.blockNumber),
      };
    },
  } as unknown as PublicClient;

  const { db, dispose } = await createIndexDb();
  try {
    let registrationLookups = 0;
    const songs = await publicSongs(db, config, {
      client,
      profile,
      registrationBlock: async () => {
        registrationLookups++;
        return registrationBlock;
      },
    });
    assert.deepEqual(songs, []);
    assert.equal(registrationLookups, 1);
    assert.deepEqual(scannedRanges, [
      { fromBlock: registrationBlock, toBlock: headBlock },
    ]);

    // Subsequent read uses the persisted cursor and does not re-scan earlier blocks
    // or re-query registrationBlock.
    scannedRanges.length = 0;
    const again = await publicSongs(db, config, {
      client,
      profile,
      registrationBlock: async () => {
        registrationLookups++;
        return registrationBlock;
      },
    });
    assert.deepEqual(again, []);
    assert.equal(registrationLookups, 1);
    assert.deepEqual(scannedRanges, []);
  } finally {
    await dispose();
  }
});

test("publicSongs clamps registrationBlock below Posts deploymentBlock safely to deploymentBlock", async () => {
  const communityId = ("0x" + "cd".repeat(32)) as Hex;
  const postsAddress = "0x7777777777777777777777777777777777777777" as const;
  const runtimeCode = "0x6001600055" as Hex;
  const profile: PostsProfile = {
    address: postsAddress,
    runtimeCodeHash: keccak256(runtimeCode),
    deploymentBlock: 35_319_754n,
  };
  const config = fixtureConfig(communityId, postsAddress);
  const headBlock = 35_320_000n;
  const scannedRanges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  const blockHashFor = (n: bigint) =>
    ("0x" + n.toString(16).padStart(64, "0")) as Hex;

  const client = {
    async getChainId() {
      return 6343;
    },
    async getBlockNumber() {
      return headBlock + 1n;
    },
    async getCode() {
      return runtimeCode;
    },
    async readContract() {
      return config.directory;
    },
    async getLogs(args: { fromBlock: bigint; toBlock: bigint }) {
      scannedRanges.push({ fromBlock: args.fromBlock, toBlock: args.toBlock });
      return [];
    },
    async getBlock(args: { blockNumber: bigint }) {
      return {
        number: args.blockNumber,
        hash: blockHashFor(args.blockNumber),
      };
    },
  } as unknown as PublicClient;

  const { db, dispose } = await createIndexDb();
  try {
    await publicSongs(db, config, {
      client,
      profile,
      registrationBlock: async () => 1_000n,
    });
    assert.deepEqual(scannedRanges, [
      { fromBlock: profile.deploymentBlock, toBlock: headBlock },
    ]);
  } finally {
    await dispose();
  }
});

test("authenticatedRegistrationBlock uses revision-1 evidence with zero RPCs and authenticates revision-1 logs when on later revisions", async () => {
  const communityId = ("0x" + "ef".repeat(32)) as Hex;
  const directory = "0x1111111111111111111111111111111111111111" as const;
  const dirCode = "0x6001600055" as Hex;
  const dirCodeHash = keccak256(dirCode);
  const profile = {
    chainId: 6343 as const,
    directory,
    registry: "0x2222222222222222222222222222222222222222" as const,
    communityId,
    deploymentBlock: 35_000_000n,
    directoryCodeHash: dirCodeHash,
  };
  const regBlock = 36_854_755n;
  const regBlockHash = ("0x" + "71".repeat(32)) as Hex;
  const regTxHash = ("0x" + "81".repeat(32)) as Hex;
  const rev1Args = {
    communityId,
    revision: 1n,
    controller: "0x3333333333333333333333333333333333333333" as const,
    publisher: "0x4444444444444444444444444444444444444444" as const,
    operatorPayments: "0x0000000000000000000000000000000000000000" as const,
    learningRecords: "0x0000000000000000000000000000000000000000" as const,
    sha256Digest: ("0x" + "91".repeat(32)) as Hex,
    uri: "ipfs://bafkreifc2yn3rmqyexqzynj7fudqgdf73k3bmhwj7birrk7w7rqcgcerqy",
  };

  // 1. Revision 1 evidence fast-path makes zero RPC calls
  let rpcCalls = 0;
  const unusedClient = new Proxy({}, {
    get() {
      rpcCalls++;
      throw new Error("unexpected_rpc_call");
    },
  }) as unknown as PublicClient;
  const fastBlock = await authenticatedRegistrationBlock({
    client: unusedClient,
    profile,
    through: 36_855_000n,
    currentEvidence: {
      document: "{}",
      log: {
        args: rev1Args,
        blockNumber: regBlock,
        blockHash: regBlockHash,
        transactionHash: regTxHash,
        logIndex: 0,
      },
    },
  });
  assert.equal(fastBlock, regBlock);
  assert.equal(rpcCalls, 0);

  // 2. Revision > 1 locates and authenticates revision 1 log on-chain
  const eventAbi = directoryAbi.find(
    (item) => item.type === "event" && item.name === "ConfigurationPublished",
  )!;
  const topics = encodeEventTopics({
    abi: directoryAbi,
    eventName: "ConfigurationPublished",
    args: { communityId },
  });
  const data = encodeAbiParameters(
    eventAbi.inputs.filter((i) => !("indexed" in i && i.indexed)),
    [
      rev1Args.revision,
      rev1Args.controller,
      rev1Args.publisher,
      rev1Args.operatorPayments,
      rev1Args.learningRecords,
      rev1Args.sha256Digest,
      rev1Args.uri,
    ],
  );
  const rawLog = {
    address: directory,
    topics,
    data,
    blockNumber: regBlock,
    blockHash: regBlockHash,
    transactionHash: regTxHash,
    logIndex: 2,
    removed: false,
  };
  let codeToReturn: Hex = dirCode;
  const chainClient = {
    async getLogs(args: { fromBlock: bigint; toBlock: bigint }) {
      if (args.fromBlock <= regBlock && regBlock <= args.toBlock) {
        return [
          {
            args: rev1Args,
            blockNumber: regBlock,
            blockHash: regBlockHash,
            transactionHash: regTxHash,
            logIndex: 2,
            removed: false,
          },
        ];
      }
      return [];
    },
    async getTransactionReceipt() {
      return {
        status: "success",
        transactionHash: regTxHash,
        blockHash: regBlockHash,
        blockNumber: regBlock,
        logs: [rawLog],
      };
    },
    async getBlock() {
      return { number: regBlock, hash: regBlockHash };
    },
    async getCode() {
      return codeToReturn;
    },
  } as unknown as PublicClient;

  const resolved = await authenticatedRegistrationBlock({
    client: chainClient,
    profile,
    through: 36_855_000n,
    currentEvidence: {
      document: "{}",
      log: {
        args: { ...rev1Args, revision: 2n },
        blockNumber: 36_854_900n,
        blockHash: ("0x" + "72".repeat(32)) as Hex,
        transactionHash: ("0x" + "82".repeat(32)) as Hex,
        logIndex: 0,
      },
    },
  });
  assert.equal(resolved, regBlock);

  // 3. Tampered directory code at registration block fails closed
  codeToReturn = "0x6002600055";
  await assert.rejects(
    authenticatedRegistrationBlock({
      client: chainClient,
      profile,
      through: 36_855_000n,
    }),
    /directory_code_changed/,
  );

  // 4. Bounded page budget returns undefined instead of scanning unbounded history
  let boundedLogCalls = 0;
  const bounded = await authenticatedRegistrationBlock({
    client: {
      ...chainClient,
      async getLogs({
        fromBlock,
        toBlock,
      }: {
        fromBlock: bigint;
        toBlock: bigint;
      }) {
        if (toBlock - fromBlock > 9_999n) {
          throw new Error("block range is too wide (limited to 10000 blocks)");
        }
        boundedLogCalls++;
        return [];
      },
    } as unknown as PublicClient,
    profile: { ...profile, deploymentBlock: 1_000_000n },
    through: 36_855_000n,
    maxPages: 2,
  });
  assert.equal(bounded, undefined);
  assert.equal(boundedLogCalls, 2);
});

test("publicSongs falls back to unclamped profile on transient registrationBlock RPC error but fails closed on provenance refusal", async () => {
  const { db, dispose } = await createIndexDb();
  const communityId = ("0x" + "de".repeat(32)) as Hex;
  const postsAddress = "0x6666666666666666666666666666666666666666" as const;
  const postsCode = "0x6001600055" as Hex;
  const profile: PostsProfile = {
    address: postsAddress,
    runtimeCodeHash: keccak256(postsCode),
    deploymentBlock: 36_850_000n,
  };
  const config = fixtureConfig(communityId, postsAddress);
  try {
    const headBlock = 36_854_800n;
    const scannedRanges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
    const client = {
      async getChainId() {
        return 6343;
      },
      async getBlockNumber() {
        return headBlock + 1n;
      },
      async getCode() {
        return postsCode;
      },
      async readContract() {
        return config.directory;
      },
      async getBlock({ blockNumber }: { blockNumber: bigint }) {
        return {
          number: blockNumber,
          hash: ("0x" + blockNumber.toString(16).padStart(64, "0")) as Hex,
        };
      },
      async getLogs({
        fromBlock,
        toBlock,
      }: {
        fromBlock: bigint;
        toBlock: bigint;
      }) {
        scannedRanges.push({ fromBlock, toBlock });
        return [];
      },
    } as unknown as PublicClient;

    // Transient RPC availability failure falls back to unclamped Posts deployment block and persists cursor
    let anchorCalls = 0;
    const songs = await publicSongs(db, config, {
      client,
      profile,
      registrationBlock: async () => {
        anchorCalls++;
        throw Object.assign(new Error("RPC request timed out"), {
          name: "TimeoutError",
        });
      },
    });
    assert.deepEqual(songs, []);
    assert.equal(anchorCalls, 1);
    assert.deepEqual(scannedRanges, [
      { fromBlock: profile.deploymentBlock, toBlock: headBlock },
    ]);

    // Subsequent read retains the persisted incremental cursor without re-running anchor discovery
    const nextHead = headBlock + 25n;
    const advancedClient = {
      ...client,
      async getBlockNumber() {
        return nextHead + 1n;
      },
    } as unknown as PublicClient;
    const second = await publicSongs(db, config, {
      client: advancedClient,
      profile,
      registrationBlock: async () => {
        anchorCalls++;
        throw new Error("must_not_re_query_anchor_once_cursor_persisted");
      },
    });
    assert.deepEqual(second, []);
    assert.equal(anchorCalls, 1);
    assert.deepEqual(scannedRanges.at(-1), {
      fromBlock: headBlock + 1n,
      toBlock: nextHead,
    });

    // Clear cursor and verify bounded incomplete scan (maxPages budget exceeded)
    // cleanly returns undefined and uses the unclamped fallback
    await db.prepare("DELETE FROM chain_scan_state").run();
    const dirProfile = {
      chainId: 6343 as const,
      directory: config.directory,
      registry: "0x2222222222222222222222222222222222222222" as const,
      communityId,
      deploymentBlock: 1_000_000n,
      directoryCodeHash: keccak256(postsCode),
    };
    const budgetSongs = await publicSongs(db, config, {
      client,
      profile,
      registrationBlock: () =>
        authenticatedRegistrationBlock({
          client: {
            async getLogs({
              fromBlock,
              toBlock,
            }: {
              fromBlock: bigint;
              toBlock: bigint;
            }) {
              if (toBlock - fromBlock > 9_999n) {
                throw new Error("block range is too wide (limited to 10000 blocks)");
              }
              return [];
            },
          } as unknown as PublicClient,
          profile: dirProfile,
          through: headBlock,
          maxPages: 2,
        }),
    });
    assert.deepEqual(budgetSongs, []);

    // Clear cursor and verify ALL protocol/integrity/unclassified failures fail closed:
    const { CommunityError } = await import("../packages/community/common.ts");

    // 1. removed_configuration_event thrown by real configurationLogPages via authenticatedRegistrationBlock
    await db.prepare("DELETE FROM chain_scan_state").run();
    await assert.rejects(
      publicSongs(db, config, {
        client,
        profile,
        registrationBlock: () =>
          authenticatedRegistrationBlock({
            client: {
              async getLogs() {
                return [
                  {
                    args: {
                      communityId,
                      revision: 1n,
                      controller: config.controller,
                      publisher: config.publisher,
                      operatorPayments: config.operatorPayments,
                      learningRecords: config.learningRecords,
                      sha256Digest: ("0x" + "11".repeat(32)) as Hex,
                      uri: "ipfs://bafkreifc2yn3rmqyexqzynj7fudqgdf73k3bmhwj7birrk7w7rqcgcerqy",
                    },
                    blockNumber: headBlock - 10n,
                    blockHash: ("0x" + "71".repeat(32)) as Hex,
                    transactionHash: ("0x" + "81".repeat(32)) as Hex,
                    logIndex: 0,
                    removed: true,
                  },
                ];
              },
            } as unknown as PublicClient,
            profile: { ...dirProfile, deploymentBlock: headBlock - 100n },
            through: headBlock,
          }),
      }),
      /removed_configuration_event/,
    );

    // 2. Completed scan returning configuration_history_missing fails closed (distinct from incomplete budget scan)
    await assert.rejects(
      publicSongs(db, config, {
        client,
        profile,
        registrationBlock: () =>
          authenticatedRegistrationBlock({
            client: {
              async getLogs() {
                return [];
              },
            } as unknown as PublicClient,
            profile: { ...dirProfile, deploymentBlock: headBlock - 100n },
            through: headBlock,
          }),
      }),
      /configuration_history_missing/,
    );

    // 3. Provenance refusal (directory_code_changed) fails closed
    await assert.rejects(
      publicSongs(db, config, {
        client,
        profile,
        registrationBlock: async () => {
          throw new CommunityError("directory_code_changed", 503);
        },
      }),
      /directory_code_changed/,
    );

    // 4. Wrapped CommunityError inside a generic transport-looking wrapper still fails closed
    await assert.rejects(
      publicSongs(db, config, {
        client,
        profile,
        registrationBlock: async () => {
          throw new Error("RPC timed out", {
            cause: new CommunityError("removed_configuration_event", 503),
          });
        },
      }),
      /RPC timed out/,
    );

    // 5. directory_not_confirmed thrown by real authenticatedRegistrationBlock (head <= deploymentBlock) fails closed
    await assert.rejects(
      publicSongs(db, config, {
        client,
        profile,
        registrationBlock: () =>
          authenticatedRegistrationBlock({
            client: {
              async getBlockNumber() {
                return dirProfile.deploymentBlock;
              },
            } as unknown as PublicClient,
            profile: dirProfile,
          }),
      }),
      /directory_not_confirmed/,
    );

    // 6. Real viem HttpRequestError with explicit non-transient status (400/401/403/404),
    // including wrapped causes, fails closed while 429 and 503 allow fallback
    for (const status of [400, 401, 403, 404]) {
      const httpErr = new HttpRequestError({
        url: "https://rpc.example",
        status,
        details: "HTTP client error",
      });
      assert.equal(
        isRegistrationAnchorFallbackAllowed(httpErr),
        false,
        `HttpRequestError(${status}) must fail closed`,
      );
      assert.equal(
        isRegistrationAnchorFallbackAllowed(
          new Error("RPC request timed out", { cause: httpErr }),
        ),
        false,
        `wrapped HttpRequestError(${status}) must fail closed`,
      );
      await assert.rejects(
        publicSongs(db, config, {
          client,
          profile,
          registrationBlock: async () => {
            throw httpErr;
          },
        }),
        HttpRequestError,
      );
    }
    for (const status of [429, 503]) {
      const transientHttp = new HttpRequestError({
        url: "https://rpc.example",
        status,
        details: status === 429 ? "Too Many Requests" : "Service Unavailable",
      });
      assert.equal(
        isRegistrationAnchorFallbackAllowed(transientHttp),
        true,
        `HttpRequestError(${status}) must allow fallback`,
      );
    }
    assert.equal(
      isRegistrationAnchorFallbackAllowed(
        new HttpRequestError({
          url: "https://rpc.example",
          cause: Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        }),
      ),
      true,
      "network-level HttpRequestError without HTTP status must allow fallback",
    );

    // 7. Unclassified non-availability error fails closed instead of silently falling back
    await assert.rejects(
      publicSongs(db, config, {
        client,
        profile,
        registrationBlock: async () => {
          throw new Error("unexpected_log_decoder_failure");
        },
      }),
      /unexpected_log_decoder_failure/,
    );

    // None of the fail-closed refusals above may persist a chain_scan_state cursor
    const persistedCursor = await db
      .prepare("SELECT next_block FROM chain_scan_state")
      .first<{ next_block: string }>();
    assert.equal(
      persistedCursor,
      null,
      "fail-closed anchor refusals must never persist a chain_scan_state cursor",
    );

    // Confirm real HttpRequestError(429) and HttpRequestError(503) actually fall back cleanly
    for (const status of [429, 503]) {
      await db.prepare("DELETE FROM chain_scan_state").run();
      const recovered = await publicSongs(db, config, {
        client,
        profile,
        registrationBlock: async () => {
          throw new HttpRequestError({
            url: "https://rpc.example",
            status,
            details:
              status === 429 ? "Too Many Requests" : "Service Unavailable",
          });
        },
      });
      assert.deepEqual(recovered, []);
    }
  } finally {
    await dispose();
  }
});
