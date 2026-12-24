import { publicAuthorSongs, publicSongs } from "../services/community-public.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  CommunityError,
  canonical,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { preparePin, type IpfsTransport } from "../packages/community/ipfs.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { validatePost } from "../packages/community/post-manifest.ts";
import { DanceStore } from "../packages/dance/store.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { DANCE_HOST_INPUTS_SCHEMA_PROPOSAL } from "../services/dance-account-facts-store.ts";
import type { DanceSelectedSong } from "../services/dance-selected-catalogue.ts";
import { createDanceSongResources } from "../services/dance-song-resources.ts";
import { dh, dw } from "./dance-fixture.ts";
import { MemorySqliteD1 } from "./dance-sqlite-fixture.ts";

async function makeMovingHeadFixture(options: {
  seedCursor?: { nextBlock: string; checkpointHash: string | null } | null;
  seedPostRow?: boolean;
  /** Kind 0 are whole songs of the same author, each with its own manifest. */
  extraEvents?: { kind: 0 | 1; count: number; block?: (index: number) => bigint };
  latestBlock?: bigint;
  registrationBlock?: bigint;
} = {}) {
  const db = new MemorySqliteD1();
  db.sqlite.exec("CREATE TABLE setup_schema(version INTEGER)");
  for (const name of [
    "0002_first_song.sql",
    "0008_karaoke.sql",
    "0013_learning_authorization.sql",
    "0018_learning_authority.sql",
  ]) {
    db.sqlite.exec(
      readFileSync(
        new URL("../apps/community-wizard/infra/migrations/" + name, import.meta.url),
        "utf8",
      ),
    );
  }
  db.sqlite.exec(
    readFileSync(new URL("../packages/dance/schema.sql", import.meta.url), "utf8"),
  );
  db.sqlite.exec(DANCE_HOST_INPUTS_SCHEMA_PROPOSAL);

  const origin = "https://community.invalid";
  const code = "0x6000" as Hex;
  const communityId = dh(1) as Hex;
  const postsContract = dw(23) as Address;
  const config: CommunityConfig = {
    schema: "pirate.community-config/1",
    chainId: 6343,
    directory: dw(21) as Address,
    communityId,
    registry: dw(27) as Address,
    tld: "fixture",
    configurationRevision: 1,
    postsContract,
    controller: dw(28) as Address,
    publisher: dw(24) as Address,
    operatorPayments: dw(29) as Address,
    learningRecords: dw(22) as Address,
    app: {
      label: "fixture",
      tokenGeneration: "0",
      origin,
      httpsAlias: null,
      hnsIngress: "none",
    },
    feed: { endpoint: origin + "/feed", signingKeyId: "fixture" },
    policies: {
      admission: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      moderationSigner: dw(30) as Address,
    },
    publisherRevocations: [],
  };

  const audio = await preparePin(
    new TextEncoder().encode("fixture canonical song bytes"),
    "audio/mpeg",
  );
  const post = validatePost({
    schema: "pirate.community-post/3",
    chainId: 6343,
    postsContract,
    communityId,
    postId: dh(400) as Hex,
    authorId: dh(401) as Hex,
    kind: "song",
    revision: 1,
    configurationRevision: 1,
    publishedAt: Date.now(),
    title: "Moving Head Song",
    language: "und",
    rating: "general",
    media: [{ role: "audio", ...audio }],
    admission: {
      policyVersion: UNREGISTERED_OWNER_POLICY_VERSION,
      policySha256: UNREGISTERED_OWNER_POLICY_HASH,
      decision: "publish",
      rating: "general",
      coverDisplayed: false,
      evidenceSha256: dh(402) as Hex,
      automatedContent: "deferred",
      declarationSource: "operator_declared",
    },
    registration: { status: "absent", reason: "deferred_for_launch" },
  });
  const manifestBytes = new TextEncoder().encode(canonical(post));
  const manifest = await preparePin(manifestBytes, "application/json");
  const songKey = songKeyOf({
    chainId: 6343,
    communityId,
    posts: postsContract,
    postId: post.postId,
  });
  const probeReceipt = canonical({
    fixtureOnly: true,
    audioSha256: audio.sha256,
    sampleCount: 4800000,
  });
  const selected: DanceSelectedSong = {
    version: "pirate.dance-selected-song/1",
    postId: post.postId,
    songRevision: 1,
    manifestSha256: manifest.sha256,
    audioSha256: audio.sha256,
    songDurationSamples: 4800000,
    probeEvidenceSha256: hashText(probeReceipt),
    startSample: 48000,
    durationSamples: 480000,
    reference: null,
    offerProgramId: null,
    offer: null,
  };

  const postBlock = 100n;
  const blockHashes = new Map<bigint, Hex>();
  const hashForBlock = (n: bigint): Hex => {
    const existing = blockHashes.get(n);
    if (existing) return existing;
    const computed = keccak256(
      new TextEncoder().encode(`fixture-block-${n.toString()}`),
    );
    blockHashes.set(n, computed);
    return computed;
  };
  const postBlockHash = hashForBlock(postBlock);

  db.sqlite
    .prepare("INSERT INTO dance_host_song_keys VALUES(?,?,?)")
    .run(communityId, songKey, post.postId);
  db.sqlite
    .prepare("INSERT INTO dance_host_audio_probes VALUES(?,?,?,?,?)")
    .run(
      communityId,
      audio.sha256,
      selected.probeEvidenceSha256,
      selected.songDurationSamples,
      probeReceipt,
    );
  db.sqlite
    .prepare("INSERT INTO dance_host_selections VALUES(?,?,'','',1,?)")
    .run(communityId, songKey, JSON.stringify(selected));

  if (options.seedPostRow !== false) {
    db.sqlite
      .prepare(
        "INSERT INTO public_post_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)",
      )
      .run(
        communityId,
        post.postId,
        1,
        post.authorId,
        1,
        manifest.uri,
        manifest.sha256,
        canonical(post),
        postBlock.toString(),
        postBlockHash,
        dh(501),
        0,
      );
  }
  const seedCursor =
    options.seedCursor === undefined
      ? { nextBlock: "101", checkpointHash: postBlockHash }
      : options.seedCursor;
  if (seedCursor !== null) {
    db.sqlite
      .prepare("INSERT INTO chain_scan_state VALUES(6343,?,?,?)")
      .run(postsContract, seedCursor.nextBlock, seedCursor.checkpointHash);
  }

  const publishedLog = {
    address: postsContract,
    blockNumber: postBlock,
    blockHash: postBlockHash,
    transactionHash: dh(501) as Hex,
    logIndex: 0,
    transactionIndex: 0,
    removed: false,
    args: {
      communityId,
      postId: post.postId,
      authorId: post.authorId,
      kind: 0,
      revision: 1n,
      configurationRevision: 1n,
      manifestSha256: manifest.sha256,
      manifestURI: manifest.uri,
    },
    topics: encodeEventTopics({
      abi: postsAbi,
      eventName: "PostRevisionPublished",
      args: {
        communityId,
        postId: post.postId,
        authorId: post.authorId,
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
      [0, 1n, 1n, manifest.sha256, manifest.uri],
    ),
  };

  const extra = options.extraEvents;
  const songs = await Promise.all(
    Array.from({ length: extra?.kind === 0 ? extra.count : 0 }, async (_, index) => {
      const song = validatePost({ ...post, postId: dh(1000 + index), title: `Song ${index}` }),
        bytes = new TextEncoder().encode(canonical(song)),
        pinned = await preparePin(bytes, "application/json"),
        blockNumber = extra!.block?.(index) ?? postBlock;
      return {
        bytes,
        uri: pinned.uri,
        log: {
          ...publishedLog,
          blockNumber,
          blockHash: hashForBlock(blockNumber),
          transactionHash: dh(3000 + index) as Hex,
          logIndex: index + 1,
          args: {
            ...publishedLog.args,
            postId: song.postId,
            manifestSha256: pinned.sha256,
            manifestURI: pinned.uri,
          },
          topics: encodeEventTopics({
            abi: postsAbi,
            eventName: "PostRevisionPublished",
            args: { communityId, postId: song.postId, authorId: song.authorId },
          }),
          data: encodeAbiParameters(
            [
              { type: "uint8" },
              { type: "uint64" },
              { type: "uint64" },
              { type: "bytes32" },
              { type: "string" },
            ],
            [0, 1n, 1n, pinned.sha256, pinned.uri],
          ),
        },
      };
    }),
  );

  const state = {
    songReads: 0,
    latestBlock: options.latestBlock ?? 101n,
    blockNumberSequence: [] as bigint[],
    getLogsCalls: [] as Array<{ fromBlock: bigint; toBlock: bigint }>,
    registrationBlockCalls: 0,
  };

  const client = {
    getChainId: async () => 6343,
    getBlockNumber: async () => {
      if (state.blockNumberSequence.length > 0) {
        return state.blockNumberSequence.shift()!;
      }
      return state.latestBlock;
    },
    getCode: async () => code,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber,
      hash: hashForBlock(blockNumber),
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
      transactions: [],
    }),
    getLogs: async (args: { fromBlock: bigint; toBlock: bigint }) => {
      state.getLogsCalls.push({
        fromBlock: args.fromBlock,
        toBlock: args.toBlock,
      });
      if (extra?.kind === 0)
        return [publishedLog, ...songs.map(({ log }) => log)].filter(
          (log) => args.fromBlock <= log.blockNumber && log.blockNumber <= args.toBlock,
        );
      if (args.fromBlock <= postBlock && postBlock <= args.toBlock) {
        if (!extra) return [publishedLog];
        const events = Array.from({ length: extra.count }, (_, index) => ({
          ...publishedLog,
          logIndex: index + 1,
          args: { ...publishedLog.args, kind: extra.kind, postId: dh(1000 + index) },
        }));
        return [publishedLog, ...events];
      }
      return [];
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const log = songs.find((song) => song.log.transactionHash === hash)?.log ?? publishedLog;
      return {
        status: "success",
        transactionHash: log.transactionHash,
        blockHash: log.blockHash,
        blockNumber: log.blockNumber,
        logs: [log],
      };
    },
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      switch (functionName) {
        case "directory":
          return config.directory;
        case "getPost": {
          state.songReads++;
          const song = songs.find(({ log }) => log.args.postId === args?.[1]);
          return {
            authorId: post.authorId,
            kind: 0,
            revision: 1n,
            configurationRevision: 1n,
            manifestSha256: song?.log.args.manifestSha256 ?? manifest.sha256,
            manifestURI: song?.uri ?? manifest.uri,
          };
        }
        default:
          throw new Error("unsupported simulation read " + functionName);
      }
    },
  } as unknown as PublicClient;

  const manifestCid = manifest.uri.slice("ipfs://".length);
  const transport: IpfsTransport = async (request) => {
    const path = new URL(request.url).pathname,
      song = songs.find(({ uri }) => path.endsWith("/" + uri.slice("ipfs://".length)));
    if (song)
      return new Response(song.bytes, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (path.endsWith("/" + manifestCid)) {
      return new Response(manifestBytes, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const reads = {
    client,
    profile: {
      address: postsContract,
      runtimeCodeHash: keccak256(code),
      deploymentBlock: 1n,
    },
    transport,
    ...(options.registrationBlock !== undefined
      ? {
          registrationBlock: async () => {
            state.registrationBlockCalls++;
            return options.registrationBlock;
          },
        }
      : {}),
  };
  const resources = createDanceSongResources({ db: db.asD1(), config, reads });

  const readCursor = () =>
    db.sqlite
      .prepare(
        "SELECT next_block, checkpoint_hash FROM chain_scan_state WHERE chain_id=6343 AND contract_address=?",
      )
      .get(postsContract) as
      | { next_block: string; checkpoint_hash: string | null }
      | undefined;

  return {
    db,
    config,
    post,
    songKey,
    selected,
    resources,
    state,
    blockHashes,
    hashForBlock,
    readCursor,
    reads,
    close: () => db.close(),
  };
}

test("caught-up Dance publication fast path does not trigger extra getLogs sync", async (t) => {
  const f = await makeMovingHeadFixture({ latestBlock: 101n });
  t.after(() => f.close());

  const pub = await f.resources.publication(f.songKey, f.selected);
  assert.equal(pub.title, "Moving Head Song");
  assert.equal(f.state.getLogsCalls.length, 0);
  assert.equal(f.readCursor()?.next_block, "101");
});

test("lagging chain_scan_state cursor refreshes via publicSongs when empty blocks advance head", async (t) => {
  const f = await makeMovingHeadFixture({ latestBlock: 104n });
  t.after(() => f.close());
  assert.equal(f.readCursor()?.next_block, "101");

  const pub = await f.resources.publication(f.songKey, f.selected);
  assert.equal(pub.title, "Moving Head Song");
  assert.deepEqual(f.state.getLogsCalls, [{ fromBlock: 101n, toBlock: 103n }]);
  const cursor = f.readCursor();
  assert.equal(cursor?.next_block, "104");
  assert.equal(cursor?.checkpoint_hash, f.hashForBlock(103n));

  await new DanceStore(f.db.asD1()).assert([pub.fence]);
});

test("a publication fence survives forward index progress and refuses every other index change", async (t) => {
  const f = await makeMovingHeadFixture({ latestBlock: 104n });
  t.after(() => f.close());
  const store = new DanceStore(f.db.asD1());
  const { fence } = await f.resources.publication(f.songKey, f.selected);
  assert.equal(f.readCursor()?.next_block, "104");
  const refuses = (label: string) =>
    assert.rejects(
      store.assert([fence]),
      { code: "dance_fence_changed", status: 409 },
      label,
    );

  // The real indexer moves the cursor. 1001 sorts before 104 as text.
  for (const latestBlock of [105n, 1001n, 1002n]) {
    f.state.latestBlock = latestBlock;
    await publicSongs(f.db.asD1(), f.config, f.reads);
    assert.equal(f.readCursor()?.next_block, latestBlock.toString());
    await store.assert([fence]);
  }

  const setCursor = (next: string, hash: string | null) =>
    f.db.sqlite
      .prepare("UPDATE chain_scan_state SET next_block=?,checkpoint_hash=?")
      .run(next, hash);
  // 99 sorts after 104 as text.
  for (const [label, next, hash] of [
    ["behind", "103", f.hashForBlock(102n)],
    ["far behind", "99", f.hashForBlock(98n)],
    ["same height, another checkpoint", "104", dh(997)],
    ["same height, no checkpoint", "104", null],
    ["ahead, no checkpoint", "105", null],
    ["ahead, empty checkpoint", "105", ""],
    ["malformed", "105x", f.hashForBlock(104n)],
    ["empty", "", f.hashForBlock(104n)],
  ] as const) {
    setCursor(next, hash);
    await refuses(label);
  }
  setCursor("105", f.hashForBlock(104n));
  await store.assert([fence]);

  // Index progress never hides a change to the post itself.
  f.db.sqlite.prepare("UPDATE public_post_revisions SET quarantined=1").run();
  await refuses("quarantined");
  f.db.sqlite.prepare("UPDATE public_post_revisions SET quarantined=0").run();
  f.db.sqlite
    .prepare("UPDATE public_post_revisions SET block_hash=?")
    .run(dh(996));
  await refuses("changed provenance");
  f.db.sqlite
    .prepare("UPDATE public_post_revisions SET block_hash=?")
    .run(f.hashForBlock(100n));
  await store.assert([fence]);
  f.db.sqlite
    .prepare(
      `INSERT INTO public_post_revisions
       SELECT community_id,post_id,2,author_id,configuration_revision,manifest_uri,
         manifest_sha256,manifest_json,'104',block_hash,transaction_hash,log_index,0
       FROM public_post_revisions`,
    )
    .run();
  await refuses("newer revision");
  f.db.sqlite.prepare("DELETE FROM public_post_revisions WHERE revision=2").run();
  await store.assert([fence]);

  f.db.sqlite.prepare("DELETE FROM chain_scan_state").run();
  await refuses("missing cursor");
});

test("absent chain_scan_state cursor initializes via publicSongs using registrationBlock anchor", async (t) => {
  const f = await makeMovingHeadFixture({
    seedCursor: null,
    seedPostRow: false,
    latestBlock: 104n,
    registrationBlock: 95n,
  });
  t.after(() => f.close());
  assert.equal(f.readCursor(), undefined);

  const pub = await f.resources.publication(f.songKey, f.selected);
  assert.equal(pub.title, "Moving Head Song");
  assert.equal(f.state.registrationBlockCalls, 1);
  assert.deepEqual(f.state.getLogsCalls, [{ fromBlock: 95n, toBlock: 103n }]);
  assert.equal(f.readCursor()?.next_block, "104");
  assert.equal(f.readCursor()?.checkpoint_hash, f.hashForBlock(103n));
});

test("still-lagging cursor after refresh fails closed with 503 dance_publication_index_pending", async (t) => {
  const f = await makeMovingHeadFixture({ latestBlock: 104n });
  t.after(() => f.close());
  // publication() sees latestBlock=104 (head=103), while syncPublicPosts() inside publicSongs()
  // sees an inconsistent lagging RPC replica at latestBlock=101 (head=100), so chain_scan_state
  // stays at next_block=101 <= 103 after refresh.
  f.state.blockNumberSequence.push(104n, 101n);

  await assert.rejects(
    () => f.resources.publication(f.songKey, f.selected),
    (err: unknown) => {
      assert(err instanceof CommunityError);
      assert.equal(err.status, 503);
      assert.equal(err.message, "dance_publication_index_pending");
      return true;
    },
  );
  assert.equal(f.readCursor()?.next_block, "101");
});

test("unbounded lag (>80,000 blocks) fails closed with 503 public_index_catching_up", async (t) => {
  const f = await makeMovingHeadFixture({ latestBlock: 90_000n });
  t.after(() => f.close());

  await assert.rejects(
    () => f.resources.publication(f.songKey, f.selected),
    (err: unknown) => {
      assert(err instanceof CommunityError);
      assert.equal(err.status, 503);
      assert.equal(err.message, "public_index_catching_up");
      return true;
    },
  );
  assert.equal(f.state.getLogsCalls.length, 8);
});

test("reorg checkpoint mismatch and malformed cursor fail closed", async (t) => {
  // 1. Block 100 was replaced, and the node still names its old log: the index
  //    starts again, but saves neither the log nor a cursor.
  const reorgLag = await makeMovingHeadFixture({ latestBlock: 104n });
  t.after(() => reorgLag.close());
  reorgLag.blockHashes.set(100n, dh(999) as Hex);

  await assert.rejects(
    () => reorgLag.resources.publication(reorgLag.songKey, reorgLag.selected),
    (err: unknown) => {
      assert(err instanceof CommunityError);
      assert.equal(err.status, 503);
      assert.equal(err.message, "public_post_block_changed");
      return true;
    },
  );
  assert.equal(reorgLag.state.getLogsCalls.length, 1);
  assert.equal(reorgLag.readCursor(), undefined);

  // 2. Caught-up cursor whose checkpoint_hash mismatches canonical block 100 -> 503 dance_publication_checkpoint_changed.
  const reorgCaughtUp = await makeMovingHeadFixture({ latestBlock: 101n });
  t.after(() => reorgCaughtUp.close());
  reorgCaughtUp.blockHashes.set(100n, dh(998) as Hex);

  await assert.rejects(
    () =>
      reorgCaughtUp.resources.publication(
        reorgCaughtUp.songKey,
        reorgCaughtUp.selected,
      ),
    (err: unknown) => {
      assert(err instanceof CommunityError);
      assert.equal(err.status, 503);
      assert.equal(err.message, "dance_publication_checkpoint_changed");
      return true;
    },
  );
  assert.equal(reorgCaughtUp.state.getLogsCalls.length, 0);

  // 3. Malformed non-numeric next_block or null checkpoint_hash when next_block > head -> 503 dance_publication_index_pending.
  const malformed = await makeMovingHeadFixture({
    seedCursor: { nextBlock: "not-a-number", checkpointHash: dh(500) },
    latestBlock: 101n,
  });
  t.after(() => malformed.close());
  await assert.rejects(
    () => malformed.resources.publication(malformed.songKey, malformed.selected),
    (err: unknown) => {
      assert(err instanceof CommunityError);
      assert.equal(err.status, 503);
      assert.equal(err.message, "dance_publication_index_pending");
      return true;
    },
  );
  assert.equal(malformed.state.getLogsCalls.length, 0);

  const nullCheckpoint = await makeMovingHeadFixture({
    seedCursor: { nextBlock: "101", checkpointHash: null },
    latestBlock: 101n,
  });
  t.after(() => nullCheckpoint.close());
  await assert.rejects(
    () =>
      nullCheckpoint.resources.publication(
        nullCheckpoint.songKey,
        nullCheckpoint.selected,
      ),
    (err: unknown) => {
      assert(err instanceof CommunityError);
      assert.equal(err.status, 503);
      assert.equal(err.message, "dance_publication_index_pending");
      return true;
    },
  );
  assert.equal(nullCheckpoint.state.getLogsCalls.length, 0);

  // 4. Lagging numeric cursor with NULL or empty checkpoint_hash must NOT enter
  //    publicSongs (which skips previous-block verification when checkpoint_hash
  //    is absent); it must fail closed with 503 dance_publication_index_pending,
  //    zero getLogs calls, and zero cursor rewrite.
  for (const badCheckpoint of [null, ""] as const) {
    const laggingMalformed = await makeMovingHeadFixture({
      seedCursor: { nextBlock: "101", checkpointHash: badCheckpoint },
      latestBlock: 104n,
    });
    t.after(() => laggingMalformed.close());
    await assert.rejects(
      () =>
        laggingMalformed.resources.publication(
          laggingMalformed.songKey,
          laggingMalformed.selected,
        ),
      (err: unknown) => {
        assert(err instanceof CommunityError);
        assert.equal(err.status, 503);
        assert.equal(err.message, "dance_publication_index_pending");
        return true;
      },
    );
    assert.equal(laggingMalformed.state.getLogsCalls.length, 0);
    assert.deepEqual({ ...laggingMalformed.readCursor() }, {
      next_block: "101",
      checkpoint_hash: badCheckpoint,
    });
  }
});

test("a song remains discoverable among more than 100 video revisions", async (t) => {
  const f = await makeMovingHeadFixture({
    seedCursor: null,
    seedPostRow: false,
    latestBlock: 104n,
    registrationBlock: 95n,
    extraEvents: { kind: 1, count: 101 },
  });
  t.after(() => f.close());

  const pub = await f.resources.publication(f.songKey, f.selected);
  assert.equal(pub.title, "Moving Head Song");
  assert.equal(f.readCursor()?.next_block, "104");
  assert.equal(f.readCursor()?.checkpoint_hash, f.hashForBlock(103n));
  const rows = f.db.sqlite.prepare("SELECT post_id FROM public_post_revisions").all();
  assert.deepEqual(rows.map((row) => row.post_id), [f.post.postId]);
});

test("more than 100 songs in one block are indexed together", async (t) => {
  const f = await makeMovingHeadFixture({
    seedCursor: null,
    seedPostRow: false,
    latestBlock: 104n,
    registrationBlock: 95n,
    extraEvents: { kind: 0, count: 100 },
  });
  t.after(() => f.close());

  const pub = await f.resources.publication(f.songKey, f.selected);
  assert.equal(pub.title, "Moving Head Song");
  assert.equal(f.readCursor()?.next_block, "104");
  assert.equal(f.db.sqlite.prepare("SELECT 1 FROM public_post_revisions").all().length, 101);
});

test("a window with more than 100 songs is indexed in parts that end with a block", async (t) => {
  const f = await makeMovingHeadFixture({
    seedCursor: null,
    seedPostRow: false,
    latestBlock: 200n,
    extraEvents: { kind: 0, count: 240, block: (index) => 101n + BigInt(Math.floor(index / 60)) },
  });
  t.after(() => f.close());

  // The feed still shows the newest hundred.
  assert.equal((await publicSongs(f.db.asD1(), f.config, f.reads)).length, 100);
  assert.deepEqual(f.state.getLogsCalls.map((call) => call.fromBlock), [1n, 102n, 103n, 104n]);
  assert.equal(f.readCursor()?.next_block, "200");
  assert.equal(f.readCursor()?.checkpoint_hash, f.hashForBlock(199n));
  assert.equal(f.db.sqlite.prepare("SELECT 1 FROM public_post_revisions").all().length, 241);
});

test("an author's oldest songs are found behind the newest hundred, and only the page is proved", async (t) => {
  const f = await makeMovingHeadFixture({
    seedCursor: null,
    seedPostRow: false,
    latestBlock: 200n,
    extraEvents: { kind: 0, count: 130 },
  });
  t.after(() => f.close());
  const withdrawn = dh(1000);
  f.db.sqlite
    .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
    .run(`publicSong:${f.config.communityId}:${withdrawn}`, JSON.stringify({ withdrawnAt: 1 }));

  const read = async (author: string, take: number) => {
    let all: string[] = [];
    const views = await publicAuthorSongs(f.db.asD1(), f.config, f.reads, author, async (songs) => {
      all = songs.map((song) => song.postId);
      return all.slice(-take);
    });
    return { all, shown: views.map((view) => view.manifest.postId) };
  };
  const last = await read(f.post.authorId, 20);
  assert.equal(last.all.length, 130);
  assert.ok(!last.all.includes(withdrawn));
  assert.equal(last.all.at(-1), f.post.postId);
  assert.deepEqual(last.shown, last.all.slice(-20));
  assert.equal(f.state.songReads, 20);
  assert.deepEqual(await read(dh(999), 20), { all: [], shown: [] });
});

test("a caller-pinned Song read uses the historical height with a newer cursor", async (t) => {
  const f = await makeMovingHeadFixture({ latestBlock: 104n });
  t.after(() => f.close());
  const read = (blockNumber: bigint, blockHash = f.hashForBlock(blockNumber)) =>
    publicSongs(f.db.asD1(), f.config, f.reads, undefined, { blockNumber, blockHash });
  assert.equal((await read(103n)).length, 1);
  assert.deepEqual(await read(99n), []);
  assert.equal((await read(100n))[0]!.post.postId, f.post.postId);
  await assert.rejects(read(104n), /posts_not_confirmed/);
  await assert.rejects(read(100n, f.hashForBlock(101n)), /video_head_changed/);
  assert.equal(f.readCursor()?.next_block, "104");
});
