// A new configuration revision leaves the installed Dance policy behind. What was
// published before must stay visible; everything private or new must stop.
//
// Ways this can fail:
// - public clips, the feed or the verdict list go dark until a new policy is installed;
// - the page is told there are no videos, or that people may post one;
// - a private clip, which has the same playback address, plays without the policy;
// - a new take, a review or a new upload is accepted without the policy;
// - a hidden clip, or a clip of a revoked publisher, comes back.
import assert from "node:assert/strict";
import test from "node:test";
import { encodeFunctionData, type Hex } from "viem";
import { postsAbi } from "../packages/community/post-chain.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Other, web2Publisher } from "./fixtures/web2-first-song-chain.ts";

type Clips = Awaited<ReturnType<typeof publishedClips>>;

const errorOf = async (response: Response) => [
  response.status,
  ((await response.json()) as { error?: string }).error,
];
const play = ({ f }: Clips, id: string, init?: RequestInit) =>
  f.application.fetch(`/api/media/${id}/playback`, init);
async function feed({ f }: Clips) {
  const response = await f.application.fetch("/api/media/feed"),
    body = (await response.json()) as { items?: { id: string }[] };
  return [response.status, body.items?.map((item) => item.id)];
}
async function recordOf({ f }: Clips, id: string) {
  const body = await f.application.db
    .prepare("SELECT body FROM community_media WHERE id=?")
    .bind(id)
    .first<string>("body");
  assert.ok(body);
  return JSON.parse(body);
}
/** A finished private take of the owner, at the same kind of address. */
async function privateClip(clips: Clips) {
  const { publicationConsent, publicSong, videoPost, ...rest } = await recordOf(clips, clips.ids[0]!),
    record = {
      ...rest,
      id: crypto.randomUUID(),
      requestId: "private_take",
      purpose: "private-review",
      publicConsent: false,
    };
  await clips.f.application.db
    .prepare(
      `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(record.id, record.communityId, record.accountId, record.requestId, 1, "ready",
      "private-review", record.expiresAt, record.readyAt, JSON.stringify(record))
    .run();
  return record.id as string;
}

test("after a new revision published clips stay, and everything private or new needs its policy", { timeout: 180_000 }, async (t) => {
  const clips = await publishedClips(2),
    { f, ids, owner } = clips;
  t.after(f.close);
  const taken = await privateClip(clips),
    signedIn = { headers: { cookie: owner.cookie } },
    old = f.application.configuration().configurationRevision;
  assert.deepEqual(await feed(clips), [200, ids]);
  const before = await play(clips, ids[0]!),
    bytes = await before.arrayBuffer();
  assert.equal(before.status, 200);
  assert.deepEqual(await errorOf(await play(clips, taken)), [401, "media_authentication_required"]);
  const told = async (path: string) => {
    const response = await f.application.fetch(path);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()) as Record<string, unknown>;
  };
  assert.equal((await told("/api/capabilities")).publicVideo, true);

  await f.chain.nextRevision();
  assert.equal(f.application.configuration().configurationRevision, old + 1);

  await t.test("the feed, playback, HEAD and a byte range answer as before", async () => {
    assert.deepEqual(await feed(clips), [200, ids]);
    const after = await play(clips, ids[0]!);
    assert.equal(after.status, 200);
    assert.deepEqual(await after.arrayBuffer(), bytes);
    assert.equal((await play(clips, ids[0]!, { method: "HEAD" })).status, 200);
    const part = await play(clips, ids[0]!, { headers: { range: "bytes=2-5" } });
    assert.equal(part.status, 206);
    assert.deepEqual(await part.arrayBuffer(), bytes.slice(2, 6));
  });
  await t.test("the page is told to show videos and to offer no posting or Dance", async () => {
    assert.equal((await told("/.well-known/pirate-client.json")).publicVideo, true);
    const capabilities = await told("/api/capabilities");
    assert.equal(capabilities.publicVideo, true);
    assert.equal(capabilities.publicVideoPublishing, false);
    assert.equal(capabilities.dance, undefined);
  });
  await t.test("the published verdicts can be read", async () => {
    const response = await f.application.fetch("/api/public/dance/verdicts");
    assert.equal(response.status, 200, await response.clone().text());
  });
  await t.test("a private clip is refused, signed out and to its own owner", async () => {
    for (const init of [undefined, signedIn, { ...signedIn, method: "HEAD" }]) {
      const response = await play(clips, taken, init);
      assert.equal(response.status, 503);
      if (init !== undefined && "method" in init) continue;
      assert.deepEqual(await errorOf(response), [503, "dance_private_policy_changed"]);
    }
  });
  await t.test("takes, reviews and uploads are refused", async () => {
    const refused = [503, "dance_private_policy_changed"];
    assert.deepEqual(await errorOf(await f.application.fetch("/api/dance/queue", signedIn)), refused);
    assert.deepEqual(await errorOf(await f.application.fetch("/api/media", signedIn)), refused);
    for (const path of ["/api/dance/captures", "/api/dance/reviews", "/api/media"])
      assert.deepEqual(
        await errorOf(await owner.write(path, "POST", "{}", { "content-type": "application/json" })),
        refused,
        path,
      );
  });
  await t.test("a clip hidden on the chain stays hidden", async () => {
    const { videoPost } = await recordOf(clips, ids[1]!),
      config = f.application.configuration();
    const hash = await f.chain.client.sendRawTransaction({
      serializedTransaction: await web2Publisher.signTransaction({
        chainId: 6343,
        type: "eip1559",
        nonce: await f.chain.client.getTransactionCount({ address: web2Publisher.address, blockTag: "pending" }),
        gas: 1_000_000n,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 0n,
        to: config.postsContract,
        data: encodeFunctionData({
          abi: postsAbi,
          functionName: "publishRevision",
          args: [config.communityId, videoPost.postId as Hex, 1n, BigInt(config.configurationRevision),
            videoPost.authorId as Hex, 1, videoPost.manifest.sha256, videoPost.manifest.uri],
        }),
      }),
    });
    assert.equal((await f.chain.client.waitForTransactionReceipt({ hash })).status, "success");
    await f.chain.rpc("anvil_mine", ["0x40", "0x0"]);
    assert.deepEqual(await feed(clips), [200, [ids[0]]]);
    assert.notEqual((await play(clips, ids[1]!)).status, 200);
    assert.equal((await play(clips, ids[0]!)).status, 200);
  });
});

test("a revision that revokes the publisher takes its clips down", { timeout: 180_000 }, async (t) => {
  const clips = await publishedClips(1),
    { f, ids } = clips;
  t.after(f.close);
  assert.deepEqual(await feed(clips), [200, ids]);
  const { publisher, postsContract } = f.application.configuration();
  await f.chain.nextRevision({
    publisher: web2Other.address.toLowerCase() as Hex,
    publisherRevocations: [{ postsContract, publisher, fromBlock: "0" }],
  });
  assert.deepEqual(await feed(clips), [200, []]);
  assert.notEqual((await play(clips, ids[0]!)).status, 200);
});
