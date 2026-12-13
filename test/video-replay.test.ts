import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  type Hex,
  type PublicClient,
} from "viem";
import { canonical, CommunityError } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import * as replay from "../packages/community-media/video-post.ts";

const id = (byte: string): Hex => `0x${byte.repeat(32)}`;
const config = {
  chainId: 6343,
  communityId: id("11"),
  configurationRevision: 1,
  postsContract: `0x${"12".repeat(20)}`,
  directory: `0x${"13".repeat(20)}`,
  publisher: `0x${"14".repeat(20)}`,
  publisherRevocations: [] as CommunityConfig["publisherRevocations"],
} as CommunityConfig;
const identity = {
  schema: "pirate.community-video/1",
  chainId: 6343,
  postsContract: config.postsContract,
  communityId: config.communityId,
  kind: 1,
  authorId: id("15"),
  configurationRevision: 1,
  postId: id("16"),
};
const song = {
  postId: id("17"),
  manifestSha256: id("18"),
  revision: 3,
  audioSha256: id("19"),
  startSample: 48000,
  durationSamples: 288000,
  sampleRate: 48000,
};
const facts = {
  communityId: config.communityId,
  songKey: songKeyOf({
    chainId: 6343,
    communityId: config.communityId,
    posts: config.postsContract,
    postId: song.postId,
  }),
  songRevision: song.revision,
  audioSha256: song.audioSha256.slice(2),
  title: "Source",
  durationSamples: 480000,
  publication: { postId: song.postId, manifestSha256: song.manifestSha256 },
};
const location = {
  address: config.postsContract,
  blockNumber: 20n,
  blockHash: id("20"),
  transactionHash: id("21"),
  logIndex: 7,
};
const head = { blockNumber: 22n, blockHash: id("22") };
const hidden = { ...identity, revision: 2, visibility: "hidden" };

// Simulate a single receipt with several publications. Encode real event bytes
// and use the actual UnixFS reader with an in-memory transport.
async function fixture() {
  const video = await preparePin(new Uint8Array([1, 2, 3]), "video/mp4");
  const routine = {
    ...identity,
    revision: 1,
    visibility: "public",
    song,
    video,
    clip: "routine",
    referenceId: id("23"),
  };
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const posts = new Map<
    Hex,
    {
      authorId: Hex;
      kind: number;
      revision: bigint;
      configurationRevision: bigint;
      manifestURI: string;
      manifestSha256: Hex;
    }
  >();
  const add = async <T extends typeof identity & { revision: number }>(
    body: T,
    logIndex: number,
  ) => {
    const bytes = new TextEncoder().encode(canonical(body));
    const pin = await preparePin(bytes, "application/json");
    objects.set(pin.uri.slice(7), bytes);
    const { communityId, postId, authorId, kind } = body;
    const revision = BigInt(body.revision);
    posts.set(postId, {
      authorId,
      kind,
      revision,
      configurationRevision: 1n,
      manifestURI: pin.uri,
      manifestSha256: pin.sha256,
    });
    return {
      ...location,
      logIndex,
      removed: false,
      topics: encodeEventTopics({
        abi: postsAbi,
        eventName: "PostRevisionPublished",
        args: { communityId, postId, authorId },
      }),
      data: encodeAbiParameters(
        [
          { type: "uint8" },
          { type: "uint64" },
          { type: "uint64" },
          { type: "bytes32" },
          { type: "string" },
        ],
        [kind, revision, 1n, pin.sha256, pin.uri],
      ),
    };
  };
  const log = await add(routine, location.logIndex);
  const receipt = {
    ...location,
    status: "success",
    logs: [await add({ ...routine, postId: id("24"), kind: 0 }, 5), log],
  };
  const chain = {
    tip: 23n,
    hash: head.blockHash,
    sourceHash: location.blockHash,
    tips: 0,
    blocks: [] as bigint[],
    fetches: 0,
    missing: false,
    receipts: 0,
  };
  const client = {
    getChainId: async () => 6343,
    getBlockNumber: async () => {
      chain.tips++;
      return chain.tip;
    },
    getCode: async ({ blockNumber }: { blockNumber: bigint }) => {
      chain.blocks.push(blockNumber);
      return "0x6000";
    },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber,
      hash:
        blockNumber === location.blockNumber ? chain.sourceHash : chain.hash,
    }),
    getTransactionReceipt: async () => {
      chain.receipts++;
      if (chain.missing) throw Error("unavailable");
      return receipt;
    },
    readContract: async ({
      functionName,
      args,
      blockNumber,
    }: {
      functionName: string;
      args: Hex[];
      blockNumber: bigint;
    }) => {
      chain.blocks.push(blockNumber);
      return functionName === "directory"
        ? config.directory
        : posts.get(args[1]!);
    },
  } as unknown as PublicClient;
  const reads = {
    client,
    profile: {
      address: config.postsContract,
      runtimeCodeHash: keccak256("0x6000"),
      deploymentBlock: 2n,
    },
    transport: async (req: Request) => {
      chain.fetches++;
      const bytes = objects.get(new URL(req.url).pathname.slice(6));
      return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    },
  };
  const read = (logs: replay.IndexedLog[] = [location]) =>
    replay.readVideoRevisions(logs, config, reads, async () => facts);
  return { routine, log, add, objects, posts, receipt, chain, reads, read };
}

test("Goldsky accepts an indexed video inside a batch without reading the outer transaction", async () => {
  const f = await fixture();
  assert.deepEqual(
    await replay.goldskyVideo(location, config, f.reads, async () => facts),
    f.routine,
  );
  await assert.rejects(
    replay.goldskyVideo(location, config, f.reads, async () => ({
      ...facts,
      songRevision: 4,
    })),
    /video_song_changed/,
  );
});

test("one pinned snapshot isolates bad items and matches only an unambiguous routine", async () => {
  const f = await fixture();
  const bad = await f.add(
    { ...f.routine, postId: id("25"), referenceId: null },
    8,
  );
  const performance = await f.add(
    { ...f.routine, postId: id("26"), clip: "performance" },
    9,
  );
  const foreign = await f.add(
    { ...f.routine, postId: id("27"), communityId: id("28") },
    10,
  );
  f.receipt.logs.push(bad, performance, foreign);
  const { results, head: pinned } = await replay.readVideoRevisions(
    [f.receipt.logs[0]!, bad, location, performance, foreign],
    config,
    f.reads,
    async (key, revision, snapshot) => {
      assert.deepEqual([key, revision, snapshot], [facts.songKey, 3, head]);
      return facts;
    },
  );
  assert.deepEqual(pinned, head);
  assert.equal(f.chain.tips, 1);
  assert.ok(
    f.chain.blocks.length >= 5 &&
      f.chain.blocks.every((height) => height === 22n),
  );
  assert.deepEqual(
    results.map((r) => r.kind),
    ["ignore", "suppressed", "upsert", "upsert", "ignore"],
  );
  const malformed = results[1];
  assert.ok(malformed?.kind === "suppressed");
  assert.equal(malformed.reason, "video_manifest_invalid");
  assert.equal(malformed.event.postId, id("25"));
  await assert.rejects(
    replay.goldskyVideo(bad, config, f.reads, async () => facts),
    /video_manifest_invalid/,
  );
  const [routine, clip] = results.flatMap((r) =>
    r.kind === "upsert" ? [r.video] : [],
  );
  assert.ok(routine && clip);
  assert.deepEqual(routine, f.routine);
  assert.equal(replay.matchVideoRoutine(clip, [routine]), routine);
  assert.equal(
    replay.matchVideoRoutine(clip, [routine, structuredClone(routine)]),
    routine,
  );
  assert.equal(
    replay.matchVideoRoutine(clip, [
      routine,
      { ...routine, video: { ...routine.video, sha256: id("47") } },
    ]),
    null,
  );
  assert.equal(
    replay.matchVideoRoutine({ ...clip, referenceId: null }, [routine]),
    null,
  );
  assert.equal(
    replay.matchVideoRoutine(clip, [routine, { ...routine, postId: id("29") }]),
    null,
  );
  for (const difference of [
    { postId: id("30") },
    { manifestSha256: id("31") },
    { revision: 4 },
    { audioSha256: id("32") },
    { startSample: 0 },
    { durationSamples: 336000 },
    { sampleRate: 44100 },
  ])
    assert.equal(
      replay.matchVideoRoutine(clip, [
        // Deliberately include a stored row with an invalid sample rate.
        {
          ...routine,
          song: { ...routine.song, ...difference } as typeof routine.song,
        },
      ]),
      null,
    );
  for (const difference of [
    { chainId: 31337 },
    { postsContract: config.directory },
    { communityId: id("33") },
    { referenceId: id("34") },
  ])
    assert.equal(
      replay.matchVideoRoutine(clip, [{ ...routine, ...difference }]),
      null,
    );
});

test("recently mined, unavailable receipt and missing bytes remain retryable", async () => {
  const f = await fixture();
  f.chain.tip = 20n;
  assert.equal((await f.read()).results[0]?.kind, "retry");
  assert.equal(f.chain.fetches, 0);
  assert.equal(
    await replay.goldskyVideo(location, config, f.reads, async () => facts),
    null,
  );
  f.chain.tip = 23n;
  f.chain.missing = true;
  assert.equal((await f.read()).results[0]?.kind, "retry");
  f.chain.missing = false;
  assert.equal((await f.read()).results[0]?.kind, "upsert");
  f.objects.clear();
  assert.equal((await f.read()).results[0]?.kind, "retry");
});

test("only a canonical, current and exact revision two authenticates a hide", async () => {
  const f = await fixture();
  const hide = await f.add(hidden, 8);
  f.receipt.logs.push(hide);
  const { results } = await replay.readVideoRevisions(
    [hide, location],
    config,
    f.reads,
    async () => {
      throw Error("hide needs no song");
    },
  );
  assert.deepEqual(
    results.map((r) => r.kind),
    ["hidden", "suppressed"],
  );
  assert.ok(results[0]?.kind === "hidden");
  assert.equal(results[0].event.postId, identity.postId);
  assert.equal(results[0].event.revision, 2);
  assert.equal(f.chain.fetches, 1);
  assert.equal(
    await replay.goldskyVideo(hide, config, f.reads, async () => facts),
    null,
  );
  const malformed = { ...hidden, video: f.routine.video };
  const extra = await f.add(malformed, 9);
  f.receipt.logs.push(extra);
  const [withheld, forged] = (await f.read([extra, { ...extra, logIndex: 99 }]))
    .results;
  assert.ok(withheld?.kind === "suppressed");
  assert.equal(withheld.reason, "video_manifest_invalid");
  assert.equal(withheld.event.postId, identity.postId);
  assert.equal(withheld.event.revision, 2);
  assert.deepEqual(forged, {
    kind: "invalid",
    reason: "video_provenance_invalid",
  });
  assert.equal(
    await replay.goldskyVideo(extra, config, f.reads, async () => facts),
    null,
  );
  f.objects.clear();
  assert.equal((await f.read([extra])).results[0]?.kind, "retry");
});

test("receipt and log provenance, unique index and pinned post state must all agree", async () => {
  const f = await fixture();
  const original = { ...f.receipt };
  for (const delta of [
    { status: "reverted" },
    { transactionHash: id("35") },
    { blockHash: id("36") },
    { blockNumber: 19n },
    { logs: [f.log, f.log] },
    ...[
      { removed: true },
      { address: config.directory },
      { logIndex: 1 },
      { transactionHash: id("37") },
      { blockNumber: 19n },
      { blockHash: id("38") },
      { data: "0x" },
    ].map((d) => ({ logs: [{ ...f.log, ...d }] })),
  ]) {
    Object.assign(f.receipt, original, delta);
    assert.equal((await f.read()).results[0]?.kind, "invalid");
  }
  Object.assign(f.receipt, original);
  const post = f.posts.get(identity.postId)!;
  for (const delta of [
    { manifestSha256: id("39") },
    { authorId: id("40") },
    { configurationRevision: 2n },
    { kind: 0 },
    { manifestURI: f.routine.video.uri },
  ]) {
    f.posts.set(identity.postId, { ...post, ...delta });
    assert.equal((await f.read()).results[0]?.kind, "invalid");
  }
  assert.equal(f.chain.fetches, 0);
});

test("a removal hint alone cannot roll back a row, and a changed head discards the batch", async () => {
  const f = await fixture();
  const hint = { ...location, removed: true };
  assert.equal((await f.read([hint])).results[0]?.kind, "ignore");
  f.chain.sourceHash = id("41");
  assert.deepEqual(
    (await f.read([hint, location])).results.map((r) => r.kind),
    ["removed", "removed"],
  );
  f.chain.sourceHash = location.blockHash;
  const result = await replay.readVideoRevisions(
    [location, location],
    config,
    f.reads,
    async () => {
      f.chain.hash = id("42");
      return facts;
    },
  );
  assert.deepEqual(
    result.results.map((r) => r.kind),
    ["reorg", "reorg"],
  );
  assert.equal(result.head, null);
});

test("historical publisher cutoffs apply to hides and uploads before hydration", async () => {
  for (const hide of [false, true]) {
    const f = await fixture();
    const log = hide ? await f.add(hidden, 8) : f.log;
    if (hide) f.receipt.logs.push(log);
    const rotated = {
      ...config,
      configurationRevision: 2,
      publisher: config.directory,
      publisherRevocations: [
        {
          postsContract: config.postsContract,
          publisher: config.publisher,
          fromBlock: "20",
        },
      ],
    };
    const read = async (history: CommunityConfig[]) =>
      (
        await replay.readVideoRevisions(
          [log],
          rotated,
          { ...f.reads, configurationHistory: async () => history },
          async () => facts,
        )
      ).results[0];
    assert.equal((await read([rotated]))?.kind, "retry");
    const result = await read([config, rotated]);
    assert.ok(result?.kind === "suppressed" && result.reason === "quarantined");
    assert.equal(f.chain.fetches, 0);
    rotated.publisherRevocations[0]!.fromBlock = "21";
    assert.equal(
      (await read([config, rotated]))?.kind,
      hide ? "hidden" : "upsert",
    );
  }
});

test("changed or disallowed song suppresses the video while availability failures retry", async () => {
  const f = await fixture();
  for (const delta of [
    { songRevision: 4 },
    { audioSha256: "00".repeat(32) },
    { durationSamples: 300000 },
    { allowsDerivatives: false },
    { publication: { ...facts.publication, manifestSha256: id("43") } },
  ]) {
    const { results } = await replay.readVideoRevisions(
      [location],
      config,
      f.reads,
      async () => ({ ...facts, ...delta }),
    );
    assert.equal(results[0]?.kind, "suppressed");
  }
  const { results } = await replay.readVideoRevisions(
    [location],
    config,
    f.reads,
    async () => {
      throw Error("unavailable");
    },
  );
  assert.equal(results[0]?.kind, "retry");
});

test("invalid input, unsupported revisions and unconfirmed removals cannot mask a valid item", async () => {
  const f = await fixture();
  const future = await f.add(
    { ...f.routine, postId: id("44"), revision: 3 },
    10,
  );
  f.receipt.logs.push(future);
  const { results } = await f.read([
    { ...location, address: config.directory },
    { ...location, logIndex: -1 },
    { ...location, blockNumber: 23n, removed: true },
    future,
    location,
  ]);
  assert.deepEqual(
    results.map((r) => r.kind),
    ["ignore", "invalid", "retry", "suppressed", "upsert"],
  );
  assert.equal(f.chain.fetches, 1);
});

async function journalFixture() {
  const f = await fixture();
  const clip = {
    ...f.routine,
    postId: id("45"),
    clip: "song",
    referenceId: null,
  };
  const log = await f.add(clip, 11);
  const unrelated: typeof log = {
    ...log,
    logIndex: 10,
    topics: [...log.topics],
  };
  unrelated.topics[0] = id("46");
  f.receipt.logs.push(unrelated, log);
  const post = f.posts.get(clip.postId)!;
  const bytes = f.objects.get(post.manifestURI.slice(7))!;
  const record = {
    communityId: config.communityId,
    publicSong: {
      ...facts.publication,
      durationSamples: facts.durationSamples,
    },
    songRevision: facts.songRevision,
    audioSha256: facts.audioSha256,
    startSample: song.startSample,
    durationSamples: song.durationSamples,
    rendition: {
      bytes: clip.video.byteLength,
      sha256: clip.video.sha256.slice(2),
    },
    videoPost: {
      transactionHash: location.transactionHash,
      postId: clip.postId,
      authorId: clip.authorId,
      configurationRevision: 1,
      video: clip.video,
      manifest: await preparePin(bytes, "application/json"),
    },
  } as MediaRecord;
  return { ...f, record, clip, bytes };
}

test("journal playback selects the published video after unrelated logs and verifies cached manifest bytes", async () => {
  const f = await journalFixture();
  const { record, clip, bytes } = f;
  f.objects.clear();
  const verify = (cached: Uint8Array<ArrayBuffer>) =>
    replay.verifiedVideo(
      record,
      config,
      {
        ...f.reads,
        contentCache: { read: async () => cached, write: async () => {} },
      },
      async () => facts,
    );
  assert.deepEqual(await verify(bytes), clip.video);
  assert.equal(f.chain.receipts, 1);
  assert.equal(f.chain.fetches, 0);
  await assert.rejects(
    verify(new Uint8Array(bytes.length)),
    /public_ipfs_unavailable/,
  );
});

test("a supplied confirmed head binds every read even after the tip advances", async () => {
  const f = await fixture();
  f.chain.tip = 30n;
  const batch = await replay.readVideoRevisions(
    [location, { ...location, blockNumber: 23n }],
    config,
    f.reads,
    async (_key, _revision, snapshot) => {
      assert.deepEqual(snapshot, head);
      return facts;
    },
    head,
  );
  assert.deepEqual(batch.head, head);
  assert.equal(batch.results[0]?.kind, "upsert");
  assert.equal(batch.results[1]?.kind, "retry");
  assert.deepEqual(f.chain.blocks, [22n, 22n, 22n]);
  assert.equal(f.chain.receipts, 1);
});

test("unconfirmed, future, predeployment and malformed pins never hydrate", async () => {
  const f = await fixture();
  for (const blockNumber of [23n, 24n, 1n, 1, null]) {
    const batch = await replay.readVideoRevisions(
      [location],
      config,
      f.reads,
      async () => facts,
      { ...head, blockNumber: blockNumber as bigint },
    );
    assert.equal(batch.head, null);
    const [result] = batch.results;
    assert.ok(result?.kind === "retry");
    if (typeof blockNumber === "bigint")
      assert.equal(result.reason, "posts_not_confirmed");
  }
  assert.deepEqual(f.chain.blocks, []);
  assert.equal(f.chain.receipts, 0);
});

test("a supplied pin detects a reorg before deployment reads and after hydration", async () => {
  const f = await fixture();
  const read = () =>
    replay.readVideoRevisions(
      [location],
      config,
      f.reads,
      async () => {
        f.chain.hash = id("48");
        return facts;
      },
      head,
    );
  const discarded = { head: null, results: [{ kind: "reorg" }] };
  f.chain.hash = id("49");
  assert.deepEqual(await read(), discarded);
  assert.deepEqual(f.chain.blocks, []);
  assert.equal(f.chain.receipts, 0);
  f.chain.hash = head.blockHash;
  assert.deepEqual(await read(), discarded);
  assert.equal(f.chain.fetches, 1);
});

test("malformed low heights cannot pass as predeployment logs", async () => {
  const f = await fixture();
  const { results } = await f.read(
    [1, "1", null, 1n].map((blockNumber) => ({
      ...location,
      blockNumber: blockNumber as bigint,
    })),
  );
  assert.deepEqual(
    results.map((result) => result.kind),
    ["invalid", "invalid", "invalid", "ignore"],
  );
  assert.equal(f.chain.receipts, 0);
});

test("performance duration must be a whole number of milliseconds", async () => {
  const f = await fixture();
  const performance = { ...f.routine, clip: "performance", referenceId: null };
  const bad = await f.add(
    {
      ...performance,
      postId: id("50"),
      song: { ...song, durationSamples: 288001 },
    },
    8,
  );
  const good = await f.add({ ...performance, postId: id("51") }, 9);
  f.receipt.logs.push(bad, good);
  const [withheld, publicClip] = (await f.read([bad, good])).results;
  assert.ok(withheld?.kind === "suppressed");
  assert.equal(withheld.reason, "video_manifest_invalid");
  assert.equal(publicClip?.kind, "upsert");
});

test("deterministic audio rejection suppresses the post, transient song failures retry", async () => {
  const f = await fixture();
  for (const code of [
    "dance_song_audio_changed",
    "dance_song_audio_unsupported",
    "dance_song_configuration_changed",
  ]) {
    const { results } = await replay.readVideoRevisions(
      [location],
      config,
      f.reads,
      async () => {
        throw new CommunityError(code, 503);
      },
    );
    const result = results[0];
    if (code === "dance_song_configuration_changed") {
      assert.ok(result?.kind === "retry");
      assert.equal(result.reason, code);
    } else {
      assert.ok(result?.kind === "suppressed");
      assert.equal(result.reason, "video_song_changed");
    }
  }
});

test("journal retry, confirmation lag and reorg remain distinct from supersession", async () => {
  const f = await journalFixture();
  const verify = (resolve = async () => facts) =>
    replay.verifiedVideo(f.record, config, f.reads, resolve);
  const unavailable = (code: string) => ({ code, status: 503 });
  f.chain.missing = true;
  await assert.rejects(verify(), unavailable("video_read_unavailable"));
  f.chain.missing = false;
  f.chain.tip = location.blockNumber;
  await assert.rejects(verify(), unavailable("posts_not_confirmed"));
  f.chain.tip = 23n;
  f.chain.sourceHash = id("52");
  await assert.rejects(verify(), unavailable("video_chain_reorganized"));
  f.chain.sourceHash = location.blockHash;
  await assert.rejects(
    verify(async () => {
      f.chain.hash = id("53");
      return facts;
    }),
    unavailable("video_chain_reorganized"),
  );
  f.chain.hash = head.blockHash;
  await assert.rejects(
    verify(async () => {
      throw new CommunityError("dance_song_configuration_changed", 503);
    }),
    unavailable("dance_song_configuration_changed"),
  );
  // Dependency errors with the same spelling as a permanent rejection
  // cannot turn a retry into a 410 in the Dance lease handler.
  for (const code of [
    "video_post_missing",
    "video_post_unavailable",
    "video_song_changed",
    "video_manifest_invalid",
  ]) {
    await assert.rejects(
      verify(async () => {
        throw new CommunityError(code, 503);
      }),
      unavailable("video_read_unavailable"),
    );
  }
  assert.deepEqual(await verify(), f.clip.video);
  f.receipt.logs.push(await f.add({ ...hidden, postId: f.clip.postId }, 12));
  await assert.rejects(verify(), unavailable("video_post_unavailable"));
});
