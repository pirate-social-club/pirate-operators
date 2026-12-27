// Songs that reach the local chain after another one and push it out of the
// newest hundred, each in its own transaction.
import assert from "node:assert/strict";
import { createWalletClient, http, type Hex } from "viem";
import { canonical, hashJson } from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { postsAbi } from "../../packages/community/post-chain.ts";
import type { PostManifest } from "../../packages/community/post-manifest.ts";
import type { web2FirstSongFixture } from "./web2-first-song.ts";
import { web2Publisher } from "./web2-first-song-chain.ts";

export async function postNewer(
  { chain }: Pick<Awaited<ReturnType<typeof web2FirstSongFixture>>, "chain">,
  like: PostManifest,
  count: number,
  /** With it each song also has its finished catalogue entry, and is listed.
   * Without, it is on the chain and still waits for one. */
  listedIn?: D1Database,
  options?: { seed?: string; titleFor?: (index: number) => string },
) {
  const { client, contents } = chain,
    wallet = createWalletClient({
      account: web2Publisher, chain: client.chain,
      transport: http(client.chain!.rpcUrls.default.http[0]),
    });
  let nonce = await client.getTransactionCount({ address: web2Publisher.address }),
    last: Hex | undefined;
  for (let index = 0; index < count; index++) {
    const postId = hashJson(options?.seed ? ["newer song", options.seed, index] : ["newer song", index]) as Hex,
      // Lyrics name their song, so each one brings its own.
      media = await Promise.all(like.media.map(async (file) => {
        if (file.role !== "lyrics") return file;
        const lyrics = JSON.parse(new TextDecoder().decode(contents.get(file.uri.slice(7))!)),
          text = new TextEncoder().encode(canonical({ ...lyrics, postId })),
          own = await preparePin(text, "application/json");
        contents.set(own.uri.slice(7), text);
        return { ...file, uri: own.uri, sha256: own.sha256, byteLength: text.length };
      })),
      title = options?.titleFor ? options.titleFor(index) : `Newer song ${index}`,
      post = { ...like, postId, title, media,
        ...(like.recognition ? { recognition: { ...like.recognition,
          reservationId: hashJson(options?.seed ? ["newer reservation", options.seed, index] : ["newer reservation", index]) as Hex,
          intentSha256: hashJson(options?.seed ? ["newer intent", options.seed, index] : ["newer intent", index]) as Hex } } : {}) },
      bytes = new TextEncoder().encode(canonical(post)),
      pin = await preparePin(bytes, "application/json");
    contents.set(pin.uri.slice(7), bytes);
    if (listedIn) await enterCatalogue(listedIn, like.postId, post);
    last = await wallet.writeContract({
      address: like.postsContract as Hex, abi: postsAbi, functionName: "publishRevision",
      args: [like.communityId as Hex, post.postId, 0n, BigInt(like.configurationRevision),
        like.authorId as Hex, 0, pin.sha256, pin.uri],
      nonce: nonce++, gas: 1_000_000n, gasPrice: 1_000_000n,
    });
  }
  assert.equal((await client.waitForTransactionReceipt({ hash: last! })).status, "success");
  await chain.rpc("anvil_mine", ["0x40", "0x0"]);
}

/** The records of a published song, copied for another one. */
async function enterCatalogue(db: D1Database, from: string, post: PostManifest) {
  const id = `newer-${post.postId.slice(2, 34)}`,
    copy = async (table: string, where: string, value: string, changes: Record<string, string>) => {
      const row = { ...(await db.prepare(`SELECT * FROM ${table} WHERE ${where}=?`).bind(value)
          .first<Record<string, string | number | null>>())!, ...changes },
        names = Object.keys(row);
      await db.prepare(`INSERT INTO ${table}(${names}) VALUES(${names.map(() => "?")})`).bind(...Object.values(row)).run();
    },
    source = (await db.prepare(`SELECT s.submission_id,j.job_id FROM media_submissions s
      JOIN publication_jobs j ON j.submission_id=s.submission_id WHERE s.post_id=?`)
      .bind(from).first<{ submission_id: string; job_id: string }>())!;
  await copy("media_submissions", "submission_id", source.submission_id,
    { submission_id: id, post_id: post.postId, object_key: id, idempotency_key: id });
  await copy("publication_jobs", "job_id", source.job_id, { job_id: id, submission_id: id });
  await copy("publication_catalog_obligations", "job_id", source.job_id,
    { job_id: id, reservation_id: post.recognition!.reservationId, intent_sha256: post.recognition!.intentSha256 });
}
