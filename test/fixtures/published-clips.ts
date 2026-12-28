import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { encodeFunctionData, type Hex } from "viem";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { postsAbi } from "../../packages/community/post-chain.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../packages/dance/contracts.ts";
import { songKeyOf } from "../../packages/protocol/records.ts";
import { DANCE_HOST_INPUTS_SCHEMA_PROPOSAL } from "../../services/dance-account-facts-store.ts";
import { DANCE_SOURCE3_BINDINGS_SCHEMA_PROPOSAL } from "../../services/dance-source3-bindings.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { web2Publisher } from "./web2-first-song-chain.ts";

const DAY = 86_400_000;
const frames = (count: number) => {
  // 48 kHz MPEG-1 Layer III frames, 128 kbit/s.
  const bytes = new Uint8Array(count * 384);
  for (let i = 0; i < count; i++) bytes.set([0xff, 0xfb, 0x94, 0], i * 384);
  return bytes;
};

const audio = frames(1600);
/** A song that is long enough to take a clip from. */
export const clipSong = { title: "Feed song", audio, instrumental: audio, vocals: audio };

/** The tables and the policy that videos need, for a site with a published song. */
export async function enableClips(f: Awaited<ReturnType<typeof web2FirstSongFixture>>) {
    const { env, deployment, db } = f.application;
    const config = f.application.configuration();
    // An installed site has the media tables already.
    const media = await db.prepare("SELECT 1 AS found FROM sqlite_schema WHERE name='community_media_recovery'").first();
    for (const sql of [
      ...(media ? [] : [await readFile(new URL("../../apps/community-wizard/infra/migrations/0015_community_media.sql", import.meta.url), "utf8")]),
      await readFile(new URL("../../packages/dance/schema.sql", import.meta.url), "utf8"),
      DANCE_HOST_INPUTS_SCHEMA_PROPOSAL,
      DANCE_SOURCE3_BINDINGS_SCHEMA_PROPOSAL,
    ])
      await db.batch(
        sql
          .replace(/--[^\n]*/g, "")
          .trim()
          .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => db.prepare(s)),
      );

    const consent = "Private recordings stay private to your account.";
    const policy = {
      version: "pirate.dance-private-policy/2" as const,
      configurationRevision: config.configurationRevision,
      rulesEpoch: 1,
      mediaEpoch: 1,
      captureTtlMs: 900_000,
      consent: {
        version: "pirate.dance-private-consent/2",
        termsHash: hashText(consent),
        publicityPolicyHash: hashText("private-only"),
        text: consent,
        admission: "admitted" as const,
      },
      rulesDocument: "Follow the selected routine.",
      rubricText: "Private practice take.",
      mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
    };
    // The policy belongs to one configuration revision. After another one,
    // everything private or new is refused until the matching policy is installed.
    const installPolicy = (configurationRevision: number) => {
      const current = { ...policy, configurationRevision };
      Object.assign(env, {
        DANCE_PRIVATE_V2_INPUTS: {
          policy: current,
          renderer: { fetch: async () => assert.fail("a feed read never renders") },
        },
        COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
          schema: "pirate.community-private-practice/1",
          communityId: config.communityId,
          installationId: deployment.directoryProfile.installationId,
          deploymentDigest: hashJson(deployment),
          activities: {
            study: null,
            karaoke: null,
            dance: { kind: "private-v2", policyHash: hashJson(current) },
          },
        }),
      });
    };
    installPolicy(config.configurationRevision);

    return installPolicy;
}

export async function clipHost(f: Awaited<ReturnType<typeof web2FirstSongFixture>>) {
    const installPolicy = await enableClips(f);
    const { env, db } = f.application;
    const config = f.application.configuration();
    const row = await db
      .prepare(`SELECT s.post_id,s.account_id,s.author_id FROM media_submissions s
        JOIN publication_jobs j ON j.submission_id=s.submission_id WHERE j.phase='published' LIMIT 1`)
      .first<{ post_id: Hex; account_id: string; author_id: Hex }>();
    assert.ok(row);
    const song = await f.chain.client.readContract({
      address: config.postsContract,
      abi: postsAbi,
      functionName: "getPost",
      args: [config.communityId, row.post_id],
    });
    const audioPin = await preparePin(audio, "audio/mpeg");
    const songKey = songKeyOf({
      chainId: 6343,
      posts: config.postsContract,
      communityId: config.communityId,
      postId: row.post_id,
    });
    /** One video of that song, rendered and in local storage. */
    const save = async (id: string, bytes: Uint8Array, changes: Record<string, unknown>) => {
      const now = Date.now(),
        { sha256, byteLength } = await preparePin(bytes, "video/mp4"),
        renditionKey = `community-media/${encodeURIComponent(config.communityId)}/${id}/rendition`;
      await env.MEDIA.put(renditionKey, bytes);
      const record = {
        version: "pirate.community-media/1",
        id,
        communityId: config.communityId,
        accountId: row.account_id,
        requestId: `feed_clip_${id}`,
        revision: 1,
        state: "ready",
        purpose: "public-feed",
        publicConsent: true,
        publicationConsent: "pirate.public-video/1",
        songKey,
        songRevision: 1,
        audioSha256: audioPin.sha256.slice(2),
        recordingSha256: sha256.slice(2),
        startSample: 0,
        durationSamples: 6 * 48_000,
        mediaPolicyVersion: "song-clip/1",
        publicSong: {
          postId: row.post_id,
          manifestSha256: song.manifestSha256,
          durationSamples: 1600 * 1152,
        },
        sourceBytes: byteLength,
        createdAt: now,
        uploadExpiresAt: now + DAY,
        expiresAt: now + 30 * DAY,
        attempts: 1,
        renditionKey,
        readyAt: now,
        rendition: { sha256: sha256.slice(2), bytes: byteLength, durationMs: 6000,
          width: 320, height: 240, videoCodec: "h264", audioCodec: "aac" },
        ...changes,
      };
      await f.application.db
        .prepare(
          `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(id, record.communityId, record.accountId, record.requestId, 1, record.state,
          "public-feed", record.expiresAt, record.readyAt, JSON.stringify(record))
        .run();
    };
    return {
      config, row, song, audioPin, save, installPolicy,
      /** A video whose post has not begun. Its queue message does the rest. */
      async unposted() {
        const id = crypto.randomUUID();
        await save(id, new TextEncoder().encode(`explicit fixture video ${id}`), { state: "publishing" });
        return id;
      },
    };
}

/** One published song and `clips` published videos behind the real installed
 * routes. Every authority, song and video read reaches the local chain. */
export async function publishedClips(clips: number, allowsDerivatives = true) {
  const f = await web2FirstSongFixture({
    http: true,
    authorizationVersion: 2,
    allowsDerivatives,
    song: clipSong,
  });
  try {
    const owner = await f.login();
    await f.publish(owner);
    const { config, row, song, audioPin, save, installPolicy } = await clipHost(f);
    const ids: string[] = [];
    for (let index = 0; index < clips; index++) {
      const id = crypto.randomUUID(),
        bytes = new TextEncoder().encode(`explicit fixture video ${id}`),
        { uri, sha256, byteLength } = await preparePin(bytes, "video/mp4"),
        video = { uri, sha256, byteLength, mediaType: "video/mp4" as const },
        postId = hashText(`feed clip ${id}`);
      const manifest = new TextEncoder().encode(
        canonical({
          schema: "pirate.community-video/1",
          chainId: 6343,
          postsContract: config.postsContract,
          communityId: config.communityId,
          postId,
          authorId: row.author_id,
          configurationRevision: config.configurationRevision,
          kind: 1,
          revision: 1,
          visibility: "public",
          video,
          song: {
            postId: row.post_id,
            manifestSha256: song.manifestSha256,
            revision: 1,
            audioSha256: audioPin.sha256,
            startSample: 0,
            durationSamples: 6 * 48_000,
            sampleRate: 48_000,
          },
          clip: "song",
          referenceId: null,
        }),
      );
      const pin = await preparePin(manifest, "application/json");
      f.chain.contents.set(pin.uri.slice(7), manifest);
      const transactionHash = await f.chain.client.sendRawTransaction({
        serializedTransaction: await web2Publisher.signTransaction({
          chainId: 6343,
          type: "eip1559",
          nonce: await f.chain.client.getTransactionCount({
            address: web2Publisher.address,
            blockTag: "pending",
          }),
          gas: 1_000_000n,
          maxFeePerGas: 10_000_000_000n,
          maxPriorityFeePerGas: 0n,
          to: config.postsContract,
          data: encodeFunctionData({
            abi: postsAbi,
            functionName: "publishRevision",
            args: [config.communityId, postId, 0n, BigInt(config.configurationRevision),
              row.author_id, 1, pin.sha256, pin.uri],
          }),
        }),
      });
      const receipt = await f.chain.client.waitForTransactionReceipt({ hash: transactionHash });
      assert.equal(receipt.status, "success");
      await save(id, bytes, {
        requestId: `feed_clip_${index}`,
        videoPost: {
          postId,
          authorId: row.author_id,
          configurationRevision: config.configurationRevision,
          video,
          manifest: pin,
          transactionHash,
        },
        readyAt: Date.now() + index,
      });
      ids.unshift(id);
    }
    // The clips need one more confirmed block before a reader accepts them.
    await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
    return {
      f,
      ids,
      owner,
      renewPolicy: () => installPolicy(f.application.configuration().configurationRevision),
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}
