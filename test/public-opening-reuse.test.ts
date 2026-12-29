// What Home waits for before it shows anything, over the real installed routes
// and a local chain, on a fake clock for the reuse only. Guarded here: a chain
// read when Home opens warm, an answer kept past 90 s or past a refusal, and a
// removed clip or song that any of the opening answers still shows.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BaseError,
  BlockNotFoundError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  ExecutionRevertedError,
  HttpRequestError,
  TransactionReceiptNotFoundError,
  type Hex,
} from "viem";
import { CommunityError } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import type { PublicReadPorts } from "../services/community-public.ts";
import { ChainUnreachable } from "../services/public-chain-watch.ts";
import { saveCheckedState } from "../services/public-checked-state.ts";
import { PUBLIC_RESULT_OUTAGE_MAX_MS } from "../services/public-result-store.ts";
import { createPublicResults, publicConfiguration, publicSongFeed } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";

const CLIENT = "/.well-known/pirate-client.json",
  COMMUNITY = "/api/public/community";
/** Each way a clip stops being public, as its own row then says it. */
const REMOVALS = {
  withdrawn: "state='withdrawn',body=json_set(body,'$.state','withdrawn')",
  revoked: "state='revoked',body=json_set(body,'$.state','revoked')",
  // Its time is over, and no recovery sweep has marked the row yet.
  expired: "expires_at=1,body=json_set(body,'$.expiresAt',1)",
  "made private": "purpose='private-review',body=json_set(body,'$.purpose','private-review')",
} as const;

test("Home opens on kept answers, and none of them shows what was removed", { timeout: 300_000 }, async (t) => {
  const kinds = Object.keys(REMOVALS) as (keyof typeof REMOVALS)[],
    { f, ids } = await publishedClips(kinds.length + 1);
  t.after(f.close);
  const { env, db } = f.application,
    { communityId } = f.application.configuration(),
    member = await f.login("other");
  let now = Date.now(),
    refreshes: Promise<unknown>[] = [];
  const ask = async (path: string, headers: Record<string, string> = {}) => {
      const start = f.chain.rpcMethods.length,
        response = await f.application.fetch(path, { headers }),
        text = await response.text();
      return {
        status: response.status,
        text,
        cookie: response.headers.get("set-cookie"),
        // Before the refresh behind it is awaited, so only what the reader waited for.
        chainReads: f.chain.rpcMethods.length - start,
      };
    },
    refreshed = async () => {
      await Promise.all(refreshes);
      refreshes = [];
    },
    songs = (text: string) => (JSON.parse(text) as { posts: unknown[] }).posts.length,
    clips = (text: string) => (JSON.parse(text) as { items: { id: string }[] }).items.map((item) => item.id);

  await ask("/api/media/feed"); // Bring the song index up to the chain first.
  const plain = { client: await ask(CLIENT), community: await ask(COMMUNITY) };
  assert.deepEqual([plain.client.status, plain.community.status, songs(plain.community.text)], [200, 200, 1]);
  assert.ok(plain.client.chainReads > 0 && plain.community.chainReads > 0, "nothing is kept without the store");
  const store = createPublicResults(() => now);
  env.PUBLIC_RESULTS = store;
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };

  await t.test("one check of the songs prepares both answers the page waits for", async () => {
    const cold = await ask(COMMUNITY);
    await refreshed();
    assert.ok(cold.chainReads > 0);
    assert.deepEqual([cold.status, JSON.parse(cold.text)], [200, JSON.parse(plain.community.text)]);
    const client = await ask(CLIENT);
    assert.deepEqual([client.status, client.text, client.chainReads], [200, plain.client.text, 0]);
  });

  await t.test("opening warm makes 0 chain calls, with the same answers for a visitor and a member", async () => {
    await ask("/api/media/feed");
    await refreshed();
    for (const headers of [{}, { cookie: member.cookie }] as Record<string, string>[]) {
      const client = await ask(CLIENT, headers),
        community = await ask(COMMUNITY, headers),
        page = await ask("/api/media/feed", headers),
        first = await ask(`/api/media/${ids[0]}/playback`, headers);
      assert.deepEqual([client.status, client.text, client.cookie], [200, plain.client.text, null]);
      assert.deepEqual([community.status, JSON.parse(community.text), community.cookie], [200, JSON.parse(plain.community.text), null]);
      assert.deepEqual([page.status, clips(page.text), first.status], [200, ids, 200]);
      assert.deepEqual([client, community, page, first].map((answer) => answer.chainReads), [0, 0, 0, 0]);
    }
    assert.equal(refreshes.length, 0);
  });

  for (const [index, kind] of kinds.entries())
    await t.test(`a clip that is ${kind} is in no opening answer from the next request on`, async () => {
      const id = ids[index]!,
        left = ids.slice(index + 1),
        { post } = (await db
          .prepare("SELECT json_extract(body,'$.videoPost.postId') AS post FROM community_media WHERE id=?")
          .bind(id)
          .first<{ post: string }>())!;
      assert.deepEqual(clips((await ask("/api/media/feed")).text), [id, ...left], "it is on show until then");
      assert.equal((await ask(`/api/media/${id}/playback`)).status, 200);
      await refreshed();
      await db.prepare(`UPDATE community_media SET ${REMOVALS[kind]} WHERE id=?`).bind(id).run();
      // First without the chain: what was kept must not bring it back.
      for (const outage of [true, false]) {
        f.chain.unavailable(outage);
        const client = await ask(CLIENT),
          community = await ask(COMMUNITY),
          page = await ask("/api/media/feed"),
          clip = await ask(`/api/media/${id}/playback`);
        assert.deepEqual([client.status, client.chainReads, community.status, community.chainReads], [200, 0, 200, 0]);
        for (const { text } of [client, community, page]) assert.ok(!text.includes(id) && !text.includes(post), text);
        assert.notEqual(clip.status, 200);
        if (!outage) assert.deepEqual([page.status, clips(page.text)], [200, left]);
        await refreshed();
      }
    });

  await t.test("an outage is bridged up to 24 h after the last proof, not longer", async () => {
    store.drop(`songs:${communityId}`);
    await ask(COMMUNITY);
    await refreshed();
    f.chain.unavailable(true);
    now += 89_000;
    const held = [await ask(CLIENT), await ask(COMMUNITY)];
    await refreshed();
    now += 2_000;
    const stale = [await ask(CLIENT), await ask(COMMUNITY)];
    await refreshed();
    now += PUBLIC_RESULT_OUTAGE_MAX_MS;
    const over = [await ask(CLIENT), await ask(COMMUNITY)];
    f.chain.unavailable(false);
    await refreshed();
    assert.deepEqual(held.map((answer) => answer.status), [200, 200]);
    assert.deepEqual(stale.map((answer) => answer.status), [200, 200]);
    for (const answer of over) assert.notEqual(answer.status, 200);
    assert.deepEqual([(await ask(CLIENT)).status, (await ask(COMMUNITY)).status], [200, 200]);
    await refreshed();
  });

  await t.test("a configuration changed on the chain is taken over by the next check of the songs", async () => {
    const kept = () => store.peek<{ config: CommunityConfig }>(`configuration:${communityId}`)?.config.configurationRevision,
      before = kept();
    assert.ok(before);
    await f.chain.nextRevision();
    now += 20_000;
    assert.equal((await ask(COMMUNITY)).status, 200);
    await refreshed();
    assert.equal(kept(), before + 1);
    assert.deepEqual([(await ask(CLIENT)).status, (await ask(CLIENT)).chainReads], [200, 0]);
  });

  await t.test("a song removed from the community's database is gone at the next opening, also in an outage", async () => {
    assert.equal(songs((await ask(COMMUNITY)).text), 1);
    await refreshed();
    await db.prepare("DELETE FROM public_post_revisions").run();
    f.chain.unavailable(true);
    const out = await ask(COMMUNITY);
    f.chain.unavailable(false);
    assert.ok(out.status !== 200 || songs(out.text) === 0, out.text);
    await refreshed();
    assert.equal(songs((await ask(COMMUNITY)).text), 0);
    await refreshed();
  });
});

test("dropped connections and a stalled chain keep the answer and saved state; only real refusals drop them", async () => {
  const communityId = "community",
    config = { communityId, configurationRevision: 1 } as unknown as CommunityConfig,
    stateKey = `public-checked-state/v1/${communityId}.json`,
    hash = ("0x" + "22".repeat(32)) as Hex;
  let now = 1_000,
    read: () => Promise<CommunityConfig> = async () => config;
  const store = createPublicResults(() => now),
    objects = new Map<string, string>([[stateKey, '{"saved":true}']]),
    bucket = {
      delete: async (key: string) => { objects.delete(key); },
    } as unknown as R2Bucket,
    input = { store, communityId, configuration: () => read(), background: () => {} },
    checkSongs = () => publicSongFeed({ ...input, renew: true, db: {} as D1Database, reads: {} as PublicReadPorts }),
    held = () => store.peek(`configuration:${communityId}`);

  assert.equal(await publicConfiguration(input), config);
  const outages: [string, unknown][] = [
    ["ChainUnreachable", new ChainUnreachable("chain_unreachable", { cause: new CommunityError("no_chain", 503) })],
    ["workerd dropped connection", new Error("Network connection lost.")],
    ["viem HttpRequestError without status", new HttpRequestError({ url: "https://rpc.example", cause: new TypeError("Network connection lost.") })],
    ["stalled chain", new CommunityError("community_authority_unavailable", 503)],
    ["IPFS gateway outage", new CommunityError("public_ipfs_unavailable", 503)],
  ];
  for (const [label, failure] of outages) {
    read = async () => { throw failure; };
    await assert.rejects(checkSongs());
    assert.ok(held(), `${label}: kept configuration stays`);
    assert.equal(store.refused(`configuration:${communityId}`), false, `${label}: way back stays open`);
    assert.equal(await saveCheckedState({ store, db: {} as D1Database, bucket, communityId, now: () => now }), "unchanged", `${label}: saved state stays`);
    assert.ok(objects.has(stateKey), `${label}: R2 file stays on disk`);
  }
  // Kept answer lives its 90 seconds, not longer.
  now += 89_000;
  assert.ok(held(), "still served at 89 s");
  now += 2_000;
  assert.equal(held(), undefined, "gone after 90 s");
  assert.equal(store.refused(`configuration:${communityId}`), false, "expiry is not a refusal");

  // Every real authority refusal kind drops the held configuration, marks refused, and deletes R2.
  const refusals: [string, unknown][] = [
    ["CommunityError configuration changed", new CommunityError("community_configuration_changed", 503)],
    ["CommunityError invalid configuration document", new CommunityError("invalid_directory_configuration", 503)],
    ["CommunityError invalid post manifest", new CommunityError("invalid_post_manifest", 503)],
    ["direct CommunityError ipfs_digest_mismatch (synthetic, not via fetchPublicIpfs)", new CommunityError("ipfs_digest_mismatch", 503)],
    ["ContractFunctionRevertedError", new ContractFunctionRevertedError({
      abi: postsAbi,
      functionName: "getPost",
      data: encodeErrorResult({ abi: postsAbi, errorName: "UnknownPost" }),
    })],
    ["ExecutionRevertedError", new BaseError("call failed", { cause: new ExecutionRevertedError({ message: "execution reverted" }) })],
    ["TransactionReceiptNotFoundError", new TransactionReceiptNotFoundError({ hash })],
    ["BlockNotFoundError", new BlockNotFoundError({ blockNumber: 1n })],
  ];
  for (const [label, failure] of refusals) {
    now += 1_000;
    objects.set(stateKey, '{"saved":true}');
    read = async () => config;
    assert.equal(await publicConfiguration(input), config);
    read = async () => { throw failure; };
    await assert.rejects(checkSongs());
    assert.equal(held(), undefined, `${label}: drops kept configuration`);
    assert.equal(store.refused(`configuration:${communityId}`), true, `${label}: marks refused`);
    assert.equal(await saveCheckedState({ store, db: {} as D1Database, bucket, communityId, now: () => now }), "removed", `${label}: deletes saved state`);
    assert.equal(objects.has(stateKey), false, `${label}: R2 file deleted`);
  }
});
