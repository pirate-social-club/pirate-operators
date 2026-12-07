import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, keccak256, type Hex, type PublicClient } from "viem";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { preparePin, type IpfsTransport } from "../packages/community/ipfs.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { postsAbi, type PostsProfile } from "../packages/community/post-chain.ts";
import {
  ABSENT_REGISTRATION,
  validatePost,
  type PostManifest,
} from "../packages/community/post-manifest.ts";
import {
  publicSongResource,
  publicSongViews,
} from "../services/community-public.ts";

// Minimal valid JPEG SOI + APP0 + EOI bytes (starts with 0xFF 0xD8 0xFF).
const VALID_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const NON_JPEG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const AUDIO_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
const POSTS_ADDRESS = "0x6666666666666666666666666666666666666666" as const;
const AUTHOR_ID = ("0x" + "cd".repeat(32)) as Hex;
const POST_WITH_COVER = ("0x" + "11".repeat(32)) as Hex;
const POST_WITHOUT_COVER = ("0x" + "22".repeat(32)) as Hex;
const POST_INVALID_ARTWORK = ("0x" + "33".repeat(32)) as Hex;
const RUNTIME_CODE = "0x6001600055" as Hex;
const HEAD_BLOCK = 36_855_000n;
const BLOCK_HASH = ("0x" + HEAD_BLOCK.toString(16).padStart(64, "0")) as Hex;

function fixtureConfig(): CommunityConfig {
  return {
    schema: "pirate.community-config/1",
    chainId: 6343,
    directory: "0x1111111111111111111111111111111111111111",
    communityId: COMMUNITY_ID,
    registry: "0x2222222222222222222222222222222222222222",
    tld: "example",
    configurationRevision: 1,
    postsContract: POSTS_ADDRESS,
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
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      moderationSigner: "0x5555555555555555555555555555555555555555",
    },
    publisherRevocations: [],
  };
}

async function createPublicArtworkFixture(options?: {
  includeInvalidImagePost?: boolean;
  tamperArtworkCid?: boolean;
}) {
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

  const ipfsStore = new Map<string, Uint8Array>();
  const audioPin = await preparePin(AUDIO_BYTES, "audio/mpeg");
  const coverPin = await preparePin(VALID_JPEG, "image/jpeg");
  const badImagePin = await preparePin(NON_JPEG, "image/jpeg");
  ipfsStore.set(audioPin.uri.slice("ipfs://".length), AUDIO_BYTES);
  ipfsStore.set(
    coverPin.uri.slice("ipfs://".length),
    options?.tamperArtworkCid ? new Uint8Array([0xff, 0xd8, 0xff, 0x00]) : VALID_JPEG,
  );
  ipfsStore.set(badImagePin.uri.slice("ipfs://".length), NON_JPEG);

  const buildManifest = (
    postId: Hex,
    title: string,
    artwork?: { uri: string; sha256: Hex; byteLength: number },
  ): PostManifest =>
    validatePost({
      schema: "pirate.community-post/3",
      chainId: 6343,
      postsContract: POSTS_ADDRESS,
      communityId: COMMUNITY_ID,
      postId,
      authorId: AUTHOR_ID,
      kind: "song",
      revision: 1,
      configurationRevision: 1,
      publishedAt: 1796567150,
      title,
      language: "en",
      rating: "general",
      media: [
        {
          role: "audio",
          uri: audioPin.uri,
          sha256: audioPin.sha256,
          byteLength: audioPin.byteLength,
          mediaType: "audio/mpeg",
        },
        ...(artwork
          ? [
              {
                role: "artwork" as const,
                uri: artwork.uri,
                sha256: artwork.sha256,
                byteLength: artwork.byteLength,
                mediaType: "image/jpeg",
              },
            ]
          : []),
      ],
      admission: {
        policyVersion: UNREGISTERED_OWNER_POLICY_VERSION,
        policySha256: UNREGISTERED_OWNER_POLICY_HASH,
        decision: "publish",
        rating: "general",
        coverDisplayed: Boolean(artwork),
        evidenceSha256: ("0x" + "ee".repeat(32)) as Hex,
        automatedContent: "deferred",
        declarationSource: "operator_declared",
      },
      registration: ABSENT_REGISTRATION,
    });

  const manifests: Array<{ manifest: PostManifest; logIndex: number }> = [
    {
      manifest: buildManifest(POST_WITH_COVER, "Harbor Lights", coverPin),
      logIndex: 1,
    },
    {
      manifest: buildManifest(POST_WITHOUT_COVER, "Low Tide"),
      logIndex: 2,
    },
    ...(options?.includeInvalidImagePost
      ? [
          {
            manifest: buildManifest(POST_INVALID_ARTWORK, "Corrupt Cover", badImagePin),
            logIndex: 3,
          },
        ]
      : []),
  ];

  await sqlite
    .prepare(
      "INSERT INTO chain_scan_state(chain_id, contract_address, next_block, checkpoint_hash) VALUES(6343, ?, ?, ?)",
    )
    .bind(POSTS_ADDRESS, String(HEAD_BLOCK + 1n), BLOCK_HASH)
    .run();

  const postRecords = new Map<
    Hex,
    {
      authorId: Hex;
      manifestURI: string;
      manifestSha256: Hex;
      txHash: Hex;
      logIndex: number;
    }
  >();

  for (const { manifest, logIndex } of manifests) {
    const manifestJson = canonical(manifest);
    const manifestBytes = new TextEncoder().encode(manifestJson);
    const manifestPin = await preparePin(manifestBytes, "application/json");
    assert.equal(manifestPin.sha256, hashJson(manifest));
    const txHash = ("0x" + String(logIndex).repeat(64)) as Hex;
    postRecords.set(manifest.postId, {
      authorId: AUTHOR_ID,
      manifestURI: manifestPin.uri,
      manifestSha256: manifestPin.sha256,
      txHash,
      logIndex,
    });
    await sqlite
      .prepare(
        `INSERT INTO public_post_revisions(
          community_id, post_id, revision, author_id, configuration_revision,
          manifest_uri, manifest_sha256, manifest_json,
          block_number, block_hash, transaction_hash, log_index, quarantined
        ) VALUES(?, ?, 1, ?, 1, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .bind(
        COMMUNITY_ID,
        manifest.postId,
        AUTHOR_ID,
        manifestPin.uri,
        manifestPin.sha256,
        manifestJson,
        String(HEAD_BLOCK),
        BLOCK_HASH,
        txHash,
        logIndex,
      )
      .run();
  }

  const profile: PostsProfile = {
    address: POSTS_ADDRESS,
    runtimeCodeHash: keccak256(RUNTIME_CODE),
    deploymentBlock: 35_319_754n,
  };
  const config = fixtureConfig();
  const publishedEvent = postsAbi[3];
  const client = {
    async getChainId() {
      return 6343;
    },
    async getBlockNumber() {
      return HEAD_BLOCK + 1n;
    },
    async getCode() {
      return RUNTIME_CODE;
    },
    async readContract(args: { functionName: string; args?: readonly unknown[] }) {
      if (args.functionName === "directory") return config.directory;
      if (args.functionName === "getPost") {
        const postId = args.args?.[1] as Hex;
        const rec = postRecords.get(postId);
        if (!rec) throw new Error("missing fixture post");
        return {
          authorId: rec.authorId,
          kind: 0,
          revision: 1n,
          configurationRevision: 1n,
          manifestSha256: rec.manifestSha256,
          manifestURI: rec.manifestURI,
        };
      }
      return config.directory;
    },
    async getTransactionReceipt(args: { hash: Hex }) {
      const entry = [...postRecords.entries()].find(
        ([, rec]) => rec.txHash === args.hash,
      );
      if (!entry) throw new Error("missing fixture receipt");
      const [postId, rec] = entry;
      const topics = encodeEventTopics({
        abi: postsAbi,
        eventName: "PostRevisionPublished",
        args: {
          communityId: COMMUNITY_ID,
          postId,
          authorId: rec.authorId,
        },
      });
      const data = encodeAbiParameters(
        publishedEvent.inputs.filter((i) => !i.indexed),
        [0, 1n, 1n, rec.manifestSha256, rec.manifestURI],
      );
      return {
        status: "success",
        transactionHash: rec.txHash,
        blockHash: BLOCK_HASH,
        blockNumber: HEAD_BLOCK,
        logs: [
          {
            address: POSTS_ADDRESS,
            topics,
            data,
            logIndex: rec.logIndex,
            transactionHash: rec.txHash,
            blockHash: BLOCK_HASH,
            blockNumber: HEAD_BLOCK,
          },
        ],
      };
    },
    async getBlock() {
      return { hash: BLOCK_HASH };
    },
    async getLogs() {
      return [];
    },
  } as unknown as PublicClient;

  const transport: IpfsTransport = async (request) => {
    const cid = new URL(request.url).pathname.split("/ipfs/")[1];
    const bytes = cid ? ipfsStore.get(cid) : undefined;
    if (!bytes) return new Response("not found", { status: 404 });
    return new Response(bytes, { status: 200 });
  };

  return {
    db: sqlite as unknown as D1Database,
    config,
    ports: { client, profile, transport },
    coverSha256: coverPin.sha256,
    dispose: () => sqlite.close(),
  };
}

test("publicSongViews exposes artworkUrl only for posts with admitted cover art and publicSongResource serves verified JPEG bytes", async () => {
  const f = await createPublicArtworkFixture();
  try {
    const views = await publicSongViews(f.db, f.config, f.ports);
    const withCover = views.find((v) => v.manifest.postId === POST_WITH_COVER);
    const withoutCover = views.find((v) => v.manifest.postId === POST_WITHOUT_COVER);
    assert.ok(withCover, "published post with admitted cover art must be projected");
    assert.ok(withoutCover, "published post without cover art must be projected");
    assert.equal(
      (withCover as { artworkUrl?: string }).artworkUrl,
      `/api/public/posts/${POST_WITH_COVER}/artwork`,
    );
    assert.equal((withoutCover as { artworkUrl?: string }).artworkUrl, undefined);

    const artRes = await publicSongResource(
      new Request(`https://fixture.example/api/public/posts/${POST_WITH_COVER}/artwork`),
      f.db,
      f.config,
      f.ports,
    );
    assert.ok(artRes, "publicSongResource must handle /artwork");
    assert.equal(artRes.status, 200);
    assert.equal(artRes.headers.get("content-type"), "image/jpeg");
    assert.equal(artRes.headers.get("cache-control"), "no-store");
    assert.equal(artRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(artRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(artRes.headers.get("etag"), `"${f.coverSha256}"`);
    assert.equal(artRes.headers.get("content-length"), String(VALID_JPEG.length));
    assert.deepEqual(new Uint8Array(await artRes.arrayBuffer()), VALID_JPEG);

    const headRes = await publicSongResource(
      new Request(`https://fixture.example/api/public/posts/${POST_WITH_COVER}/artwork`, {
        method: "HEAD",
      }),
      f.db,
      f.config,
      f.ports,
    );
    assert.ok(headRes);
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-length"), String(VALID_JPEG.length));
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    await assert.rejects(
      () =>
        publicSongResource(
          new Request(`https://fixture.example/api/public/posts/${POST_WITHOUT_COVER}/artwork`),
          f.db,
          f.config,
          f.ports,
        ),
      (error: { status?: number; code?: string }) =>
        error.status === 404 && error.code === "public_artwork_not_found",
    );

    await assert.rejects(
      () =>
        publicSongResource(
          new Request(`https://fixture.example/api/public/posts/${POST_WITH_COVER}/artwork?x=1`),
          f.db,
          f.config,
          f.ports,
        ),
      (error: { status?: number; code?: string }) =>
        error.status === 405 && error.code === "method_not_allowed",
    );

    await assert.rejects(
      () =>
        publicSongResource(
          new Request(`https://fixture.example/api/public/posts/${POST_WITH_COVER}/artwork`, {
            method: "POST",
          }),
          f.db,
          f.config,
          f.ports,
        ),
      (error: { status?: number; code?: string }) =>
        error.status === 405 && error.code === "method_not_allowed",
    );
  } finally {
    f.dispose();
  }
});

test("publicSongResource fails closed when artwork bytes fail digest or JPEG header validation", async () => {
  const tampered = await createPublicArtworkFixture({ tamperArtworkCid: true });
  try {
    await assert.rejects(
      () =>
        publicSongResource(
          new Request(`https://fixture.example/api/public/posts/${POST_WITH_COVER}/artwork`),
          tampered.db,
          tampered.config,
          tampered.ports,
        ),
      (error: { status?: number }) => error.status === 503,
    );
  } finally {
    tampered.dispose();
  }

  const invalidImage = await createPublicArtworkFixture({ includeInvalidImagePost: true });
  try {
    await assert.rejects(
      () =>
        publicSongResource(
          new Request(`https://fixture.example/api/public/posts/${POST_INVALID_ARTWORK}/artwork`),
          invalidImage.db,
          invalidImage.config,
          invalidImage.ports,
        ),
      (error: { status?: number; code?: string }) =>
        error.status === 503 && error.code === "public_artwork_invalid_image",
    );
  } finally {
    invalidImage.dispose();
  }
});
