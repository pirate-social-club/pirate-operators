/** How the age of the Posts contract could still stop rewards for a song, written
 * before the change:
 * 1. A song is refused because the contract is older than some number of blocks.
 * 2. Every result reads the chain from the deployment on, so each takes longer
 *    from month to month until the page or the provider gives up.
 * 3. A block that the saved index names is believed without the chain.
 * 4. A song that the index has not reached yet, or without an index, is not found.
 * 5. One request asks for more blocks than a provider answers.
 * The index is the real one, filled by its own sync. The chain and IPFS are stand-ins. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { encodeFunctionData, type Hex, type PublicClient } from "viem";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { accounts } from "../harness/runtime.ts";
import { isSectionCue } from "../packages/alignment/elevenlabs-response.ts";
import { canonical } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { validateLyrics } from "../packages/community/lyric-manifest.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { syncPublicPosts } from "../packages/community/post-index.ts";
import { digest } from "../packages/protocol/index.ts";
import type { KaraokeManifest } from "../packages/protocol/payments.ts";
import { sourceAuthenticator } from "../packages/records/source-authentication.ts";
import { studySourceReader } from "../packages/records/study-source-authentication.ts";
import { historicalDanceSong } from "../services/dance-reward-source.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";

const PUBLISHED = 100n, AGE = 12_000_000n;
const load = async (path: string) => JSON.parse(await readFile(path, "utf8"));

async function oldContract(t: TestContext) {
  const plan = "docs/deployments/first-song-managed-20261105.";
  const first = validateConfig((await load(plan + "configuration.json")).configuration);
  const config = validateConfig((await load(plan + "curated-configuration.json")).configuration, [first]);
  const post = await load("fixtures/first-song/post-manifest.json");
  const lyrics = validateLyrics(await load("fixtures/first-song/lyrics-manifest.json"));
  const documents = new Map<string, Uint8Array<ArrayBuffer>>();
  const pin = async (bytes: Uint8Array<ArrayBuffer>, type: "application/json" | "audio/mpeg") => {
    const { uri, sha256, byteLength } = await preparePin(bytes, type);
    documents.set(uri.slice(7), bytes);
    return { uri, sha256, byteLength };
  };
  const media = (role: string) => post.media.find((item: { role: string }) => item.role === role);
  const text = (value: unknown) => new TextEncoder().encode(canonical(value));
  Object.assign(media("lyrics"), await pin(text(lyrics), "application/json"));
  Object.assign(media("audio"), await pin(new TextEncoder().encode("stand-in audio"), "audio/mpeg"));
  post.registration.contentSha256 = media("audio").sha256;
  const manifest = await pin(text(post), "application/json");
  const posts = releasePostsFixture(accounts[3], config);
  // Read only by the stand-in chain, never sent to a public one.
  await posts.client.sendRawTransaction({ serializedTransaction: await accounts[3].signTransaction({
    chainId: 6343, nonce: 3, to: config.postsContract, value: 0n, gas: 300000n, maxFeePerGas: 1000000n, maxPriorityFeePerGas: 0n,
    data: encodeFunctionData({ abi: postsAbi, functionName: "publishRevision", args: [post.communityId, post.postId,
      BigInt(post.revision - 1), BigInt(post.configurationRevision), post.authorId, 0, manifest.sha256, manifest.uri] }),
  }) });
  posts.mine();

  const chain = { head: AGE, reads: 0 };
  const placed = <T extends object>(log: T) => ({ ...log, removed: false, transactionIndex: 0 });
  const client = { ...posts.client,
    getBlockNumber: async () => chain.head,
    getLogs: async (range: { fromBlock: bigint; toBlock: bigint }) => {
      chain.reads++;
      assert.ok(range.fromBlock <= range.toBlock && range.toBlock - range.fromBlock < 10_000n, "a provider refuses this range");
      return (await posts.client.getLogs(range as never) as object[]).map(placed);
    },
    getTransactionReceipt: async (input: { hash: Hex }) => {
      const receipt = await posts.client.getTransactionReceipt(input);
      return { ...receipt, logs: receipt.logs.map(placed) };
    },
  } as unknown as PublicClient;
  const transport = async (request: Request) => {
    const bytes = documents.get(new URL(request.url).pathname.split("/").at(-1)!);
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  };

  const sqlite = openSqliteD1(":memory:");
  t.after(() => sqlite.close());
  const schema = await readFile("apps/community-wizard/infra/migrations/0002_first_song.sql", "utf8");
  for (const table of ["public_post_revisions", "chain_scan_state", "transaction_guards"])
    await sqlite.exec(new RegExp(`CREATE TABLE ${table} \\([\\s\\S]*?\\n\\);`).exec(schema)![0]);
  const db = sqlite as unknown as D1Database;

  const history = [first, config], song = { chainId: 6343n, posts: config.postsContract, communityId: lyrics.communityId as Hex,
    postId: lyrics.postId as Hex };
  const karaoke = { song: { ...song, chainId: 6343 }, source: { lyricsSha256: media("lyrics").sha256, lyricsRevision: lyrics.revision },
    lines: lyrics.lines.filter((line) => !isSectionCue(line.text)) } as unknown as KaraokeManifest;
  /** What each reader says about the song, and how often it asked for logs. */
  const read = async (index: D1Database | undefined, head: bigint) => {
    const source = { db: index, client, posts: posts.profile, head, history, transport };
    const counted = async (run: () => Promise<unknown>) => { chain.reads = 0; return [!!(await run()), chain.reads]; };
    const dance = historicalDanceSong({ db: index, client, posts: posts.profile, history: async () => history, transport });
    const { hash } = await client.getBlock({ blockNumber: head });
    return {
      dance: await counted(() => dance({ ...song, revision: BigInt(post.revision), manifestSha256: manifest.sha256,
        audioSha256: media("audio").sha256 }, head, hash!)),
      karaoke: await counted(() => sourceAuthenticator(source)(karaoke)),
      study: await counted(() => studySourceReader(source)(digest(lyrics), song)),
    };
  };
  const all = (...expected: [boolean, number]) => ({ dance: expected, karaoke: expected, study: expected });
  return { db, chain, read, all, sync: () => syncPublicPosts(db, client, posts.profile, history, config, transport) };
}

test("a song is found far beyond 5,000,000 blocks with one short read", { timeout: 60_000 }, async (t) => {
  const { db, chain, read, all, sync } = await oldContract(t);
  while (!(await sync()).caughtUp);
  assert.deepEqual(await read(db, AGE - 1n), all(true, 1));
  // A result older than the index's last block, and one that is newer than it.
  assert.deepEqual(await read(db, PUBLISHED), all(true, 1));
  chain.head = AGE + 25_000n;
  const { dance, karaoke, study } = await read(db, chain.head);
  assert.deepEqual([karaoke, study], [[true, 1], [true, 1]]);
  assert.equal(dance[0], true);
  assert.ok((dance[1] as number) <= 4, "only what the index has not read is left");
  // Before the song was published nothing vouches for it.
  assert.deepEqual(await read(db, PUBLISHED - 1n), all(false, 0));
});

test("the saved index only says where to look", { timeout: 60_000 }, async (t) => {
  const { db, read, all, sync } = await oldContract(t);
  while (!(await sync()).caughtUp);
  await db.prepare("UPDATE public_post_revisions SET block_number='5000'").run();
  assert.deepEqual(await read(db, AGE - 1n), all(false, 1));
  // Without the row, or without any index, the chain itself still answers.
  await db.prepare("UPDATE chain_scan_state SET next_block='1'").run();
  await db.prepare("DELETE FROM public_post_revisions").run();
  for (const index of [db, undefined]) {
    const { dance, karaoke, study } = await read(index, AGE - 1n);
    assert.deepEqual([dance[0], karaoke, study], [true, [true, 1], [true, 1]]);
  }
});
