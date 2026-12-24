// A new configuration revision leaves the installed Dance policy behind. What was
// published before must stay visible; everything private or new must stop.
//
// Ways this can fail:
// - public clips, the feed or the verdict list go dark until a new policy is installed;
// - the page is told there are no videos, or that people may post one;
// - a private clip, which has the same playback address, plays without the policy;
// - a new take, a review or a new upload is accepted without the policy;
// - a hidden clip, or a clip of a revoked publisher, comes back;
// - a clip that can be watched cannot be removed by its author or the community owner;
// - a stranger or a former community owner removes one;
// - a removed clip is still shown because a later step of the removal failed;
// - that later step is never tried again, or its retry touches any other clip;
// - the answer waits for storage or the chain, or comes before the clip is gone;
// - a removal that stays unfinished is told to nobody, or to somebody else;
// - a clip whose confirmation got lost is hidden by its deadline although it was posted;
// - the ordinary worker sends its old bytes, or bytes that were never sent;
// - one that was refused stays in publishing, keeps its fee or is asked about for ever;
// - a hide signed for the old revision, which the contract refuses, is sent or paid for.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, encodeFunctionData, keccak256, parseTransaction, type Hex } from "viem";
import { postsAbi } from "../packages/community/post-chain.ts";
import { FILES_LOST_PATH } from "../packages/community/lost-files.ts";
import { VIDEO_PIN_PATH } from "../packages/community-media/video-pin.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { withMediaRoom } from "./fixtures/media-room.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Other, web2Publisher } from "./fixtures/web2-first-song-chain.ts";

type Clips = Awaited<ReturnType<typeof publishedClips>>;
/** The site asks its pin service about its songs too. None was in a lost bucket. */
const songsKept = (request: Request) =>
  new URL(request.url).pathname === FILES_LOST_PATH ? Response.json({ lost: false }) : undefined;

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

const removed = [410, "media_unavailable"];
const revoke = (account: Clips["owner"], id: string) =>
  account.write(`/api/media/${id}/revoke`, "POST", "");
const withdraw = (account: Clips["owner"], id: string) =>
  account.write(`/api/media/${id}`, "DELETE", "");
const stateOf = ({ f }: Clips, id: string) =>
  f.application.db
    .prepare("SELECT state FROM community_media WHERE id=?")
    .bind(id)
    .first<string>("state");

test("after a new revision only the author and the community owner remove a public clip", { timeout: 180_000 }, async (t) => {
  const clips = await publishedClips(3),
    { f, ids, owner: author } = clips,
    [first, second, third] = ids as [string, string, string];
  t.after(f.close);
  const stranger = await f.login("other"),
    controller = await f.login("controller"),
    taken = await privateClip(clips);
  await f.chain.nextRevision();

  await t.test("the author's own list shows the public clips, and only to the author", async () => {
    const list = async (account: Clips["owner"]) => {
      const response = await f.application.fetch("/api/media", { headers: { cookie: account.cookie } });
      assert.equal(response.status, 200, await response.clone().text());
      return ((await response.json()) as { items: { id: string }[] }).items.map((item) => item.id);
    };
    assert.deepEqual(await list(author), ids);
    assert.deepEqual(await list(stranger), []);
    assert.equal((await f.application.fetch("/api/media")).status, 401);
  });
  await t.test("a stranger, a signed-out visitor and a request without its token remove nothing", async () => {
    assert.deepEqual(await errorOf(await withdraw(stranger, first)), [404, "media_not_found"]);
    assert.deepEqual(await errorOf(await revoke(stranger, first)), [403, "media_review_forbidden"]);
    const { origin } = f.application.configuration().app;
    for (const headers of [{ origin }, { origin, cookie: author.cookie }])
      for (const [path, method] of [[`/api/media/${first}`, "DELETE"], [`/api/media/${first}/revoke`, "POST"]] as const) {
        const { status } = await f.application.fetch(path, { method, headers: headers as Record<string, string> });
        assert.ok(status === 401 || status === 403, `${method} answered ${status}`);
      }
    assert.deepEqual(await feed(clips), [200, ids]);
  });
  await t.test("a private clip still needs the policy", async () => {
    const refused = [503, "dance_private_policy_changed"];
    assert.deepEqual(await errorOf(await withdraw(author, taken)), refused);
    assert.deepEqual(await errorOf(await revoke(controller, taken)), refused);
    assert.equal(await stateOf(clips, taken), "ready");
  });
  await t.test("the author removes one, and it is gone at once", async () => {
    const response = await withdraw(author, first);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await errorOf(await play(clips, first)), removed);
    assert.deepEqual(await feed(clips), [200, [second, third]]);
  });
  await t.test("the community owner removes one, and it is gone at once", async () => {
    assert.equal((await revoke(controller, second)).status, 204);
    assert.deepEqual(await errorOf(await play(clips, second)), removed);
    assert.deepEqual(await feed(clips), [200, [third]]);
  });
  await t.test("it is gone even when storage and the pin service fail", async () => {
    const { env } = f.application,
      media = env.MEDIA;
    let failures = 0;
    const fail = async (): Promise<never> => {
      failures++;
      throw new Error("fixture outage");
    };
    env.COMMUNITY_PIN_SERVICE = { fetch: fail } as unknown as Fetcher;
    env.MEDIA = new Proxy(media, {
      get(target, name) {
        if (name === "delete" || name === "list") return fail;
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.equal((await revoke(controller, third)).status, 204);
    assert.ok(failures > 0, "a later step failed");
    assert.equal(await stateOf(clips, third), "revoked");
    assert.deepEqual(await errorOf(await play(clips, third)), removed);
    assert.deepEqual(await feed(clips), [200, []]);
  });
});

test("a removal that failed is finished by the schedule after a new revision, and nothing else is", { timeout: 180_000 }, async (t) => {
  const clips = await publishedClips(3),
    { f, ids, owner: author } = clips,
    [gone, watched, posting] = ids as [string, string, string],
    { env, db } = f.application,
    media = env.MEDIA;
  t.after(f.close);
  const save = (record: { id: string; state: string }) =>
    db
      .prepare("UPDATE community_media SET state=?,body=? WHERE id=?")
      .bind(record.state, JSON.stringify(record), record.id)
      .run();
  const taken = await privateClip(clips);
  await save({ ...(await recordOf(clips, taken)), state: "withdrawn", erasePending: true });
  await save({ ...(await recordOf(clips, posting)), state: "publishing" });
  const others = async () =>
    Promise.all([watched, posting, taken].map((id) => recordOf(clips, id)));
  const untouched = await others(),
    clip = await recordOf(clips, gone),
    { communityId, postsContract } = f.application.configuration();
  const onChain = (postId: Hex) =>
    f.chain.client.readContract({
      address: postsContract,
      abi: postsAbi,
      functionName: "getPost",
      args: [communityId, postId],
    });

  let down = true;
  const pins: string[] = [];
  env.COMMUNITY_PIN_SERVICE = {
    async fetch(request: Request) {
      if (down) throw new Error("fixture outage");
      const kept = songsKept(request);
      if (kept) return kept;
      const body = new Uint8Array(await request.arrayBuffer()),
        length = new DataView(body.buffer).getUint32(0),
        { message } = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
      assert.equal(message.scope.postId, clip.videoPost.postId, "only the removed clip");
      pins.push(`${message.action} ${message.scope.role}`);
      return Response.json(message.action === "pin" ? { retained: message.intent } : { removed: true });
    },
  } as unknown as Fetcher;
  env.MEDIA = new Proxy(media, {
    get(target, name) {
      if (down && (name === "delete" || name === "list"))
        return async () => {
          throw new Error("fixture outage");
        };
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const response = await withdraw(author, gone);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await recordOf(clips, gone)).erasePending, true);
  assert.ok(await media.head(clip.renditionKey), "the file is still there");
  assert.equal((await onChain(clip.videoPost.postId)).revision, 1n);

  await f.chain.nextRevision();
  down = false;
  // The schedule still reports that the policy does not match.
  const tick = () =>
    assert.rejects(communityScheduled(env), (error: unknown) =>
      (error instanceof AggregateError ? error.errors : [error]).some(
        (each) => each instanceof Error && each.message === "dance_private_policy_changed",
      ),
    );
  const sent = f.chain.effects.broadcasts;
  // The first run sends the hide, which is not confirmed yet.
  await tick();
  assert.equal(f.chain.effects.broadcasts, sent + 1);
  const sending = await recordOf(clips, gone),
    { hide } = sending.videoPost;
  assert.equal(JSON.parse(hide.request_json).publication.configurationRevision, 2);
  assert.equal(sending.videoPost.hideHistory, undefined, "exactly one hide is signed");
  assert.equal(sending.erasePending, true);
  assert.notEqual(sending.videoPost.removed, true);
  assert.deepEqual(await feed(clips), [200, [watched]]);

  // The next one confirms it and sends nothing more.
  await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] }, [
    JSON.parse(hide.prepared_json).replay.transactionHash,
  ]);
  await tick();
  assert.equal(f.chain.effects.broadcasts, sent + 1);
  assert.equal((await onChain(clip.videoPost.postId)).revision, 2n);
  assert.equal(await media.head(clip.renditionKey), null);
  assert.deepEqual([...new Set(pins)].sort(), ["pin hidden", "remove manifest", "remove video"]);
  const finished = await recordOf(clips, gone);
  assert.equal(finished.erasePending, false);
  assert.equal(finished.state, "withdrawn");
  assert.equal(finished.videoPost.removed, true);

  await tick();
  assert.deepEqual(await recordOf(clips, gone), finished, "a finished removal is left alone");
  assert.equal(f.chain.effects.broadcasts, sent + 1);
  assert.equal((await onChain(clip.videoPost.postId)).revision, 2n);
  assert.deepEqual(await others(), untouched);
  for (const { videoPost } of [untouched[0], untouched[1]])
    assert.equal((await onChain(videoPost.postId)).revision, 1n);
  assert.deepEqual(await feed(clips), [200, [watched]]);
});

test("a removal answers before storage and the chain, and the owner is told if they stay behind", { timeout: 180_000 }, async (t) => {
  const clips = await publishedClips(3),
    { f, ids, owner: author } = clips,
    [hidden, own, left] = ids as [string, string, string],
    { env, db } = f.application;
  t.after(f.close);
  const controller = await f.login("controller");
  await f.chain.nextRevision();
  let up = false,
    fail!: (error: Error) => void;
  const held = new Promise<never>((_, reject) => { fail = reject; });
  held.catch(() => {});
  env.COMMUNITY_PIN_SERVICE = {
    async fetch(request: Request) {
      // The question for free disk space goes to the same service.
      if (new URL(request.url).pathname !== VIDEO_PIN_PATH) return new Response(null, { status: 404 });
      if (!up) return held;
      const body = new Uint8Array(await request.arrayBuffer()),
        length = new DataView(body.buffer).getUint32(0),
        { message } = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
      return Response.json(message.action === "pin" ? { retained: message.intent } : { removed: true });
    },
  } as unknown as Fetcher;
  const behind: Promise<unknown>[] = [];
  env.LIVE_WAIT_UNTIL = (work) => { behind.push(work); };

  // Storage does not answer at all, so an answer here did not wait for it.
  assert.equal((await revoke(controller, hidden)).status, 204);
  assert.deepEqual(await errorOf(await play(clips, hidden)), removed);
  assert.deepEqual(await feed(clips), [200, [own, left]]);
  const mine = await withdraw(author, own);
  assert.deepEqual([mine.status, ((await mine.json()) as { state: string }).state], [200, "withdrawn"]);
  assert.deepEqual(await errorOf(await play(clips, own)), removed);
  assert.deepEqual(await feed(clips), [200, [left]]);
  for (const id of [hidden, own]) assert.equal((await recordOf(clips, id)).erasePending, true);

  // As after a restart: the work behind the answers ended without a result.
  fail(new Error("fixture outage"));
  await Promise.all(behind);
  env.LIVE_WAIT_UNTIL = undefined;
  const told = async ({ cookie }: Clips["owner"]) => {
    const response = await f.application.fetch("/api/notifications", { headers: { cookie } }),
      { items } = (await response.json()) as { items: { kind: string; id: string }[] };
    return items.filter(({ kind }) => kind === "removal_unfinished").map(({ id }) => id).sort();
  };
  assert.deepEqual(await told(controller), [], "not while it may still be on its way");
  await db
    .prepare("UPDATE community_media SET body=json_set(body,'$.removedAt',?) WHERE state IN ('withdrawn','revoked')")
    .bind(Date.now() - 11 * 60_000)
    .run();
  assert.deepEqual(await told(controller), [hidden, own].sort());
  assert.deepEqual(await told(author), []);

  up = true;
  const tick = () => assert.rejects(communityScheduled(env)); // The policy does not match.
  for (let run = 0; run < 6 && (await told(controller)).length; run++) {
    await tick();
    await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
  }
  assert.deepEqual(await told(controller), []);
  for (const id of [hidden, own]) {
    const { erasePending, videoPost } = await recordOf(clips, id);
    assert.deepEqual([erasePending, videoPost.removed], [false, true]);
    assert.equal(
      (await f.chain.client.readContract({
        address: f.application.configuration().postsContract,
        abi: postsAbi,
        functionName: "getPost",
        args: [f.application.configuration().communityId, videoPost.postId],
      })).revision,
      2n,
    );
  }
  assert.deepEqual(await feed(clips), [200, [left]]);
});

test("a hide is not touched while the node reports an earlier revision than it was signed for", { timeout: 180_000 }, async (t) => {
  const clips = await publishedClips(1),
    { f, ids, owner: author } = clips,
    id = ids[0]!,
    { env, db } = f.application;
  t.after(f.close);
  env.COMMUNITY_PIN_SERVICE = {
    fetch: withMediaRoom(async (request) => {
      const kept = songsKept(request);
      if (kept) return kept;
      const body = new Uint8Array(await request.arrayBuffer()),
        length = new DataView(body.buffer).getUint32(0),
        { message } = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
      return Response.json(message.action === "pin" ? { retained: message.intent } : { removed: true });
    }),
  } as unknown as Fetcher;
  // The hide is signed and its transaction is lost on the way.
  f.chain.dropNextBroadcast();
  assert.equal((await withdraw(author, id)).status, 200);
  const signed = await recordOf(clips, id);
  assert.equal(signed.erasePending, true);

  // Its bytes are signed for the next revision, which the node does not report
  // yet. That proves nothing about the hide, so the run waits.
  const ahead = f.application.configuration().configurationRevision + 1,
    request = JSON.parse(signed.videoPost.hide.request_json),
    prepared = JSON.parse(signed.videoPost.hide.prepared_json),
    lost = prepared.replay.transactionHash as Hex,
    { nonce, gas, gasPrice, to, data } = parseTransaction(prepared.replay.signedTransaction as Hex),
    { args } = decodeFunctionData({ abi: postsAbi, data: data! }) as { args: readonly unknown[] };
  assert.equal(args[3], BigInt(ahead - 1));
  const signedTransaction = await web2Publisher.signTransaction({
      type: "legacy", chainId: 6343, nonce: nonce!, gas: gas!, gasPrice: gasPrice!, to: to!,
      data: encodeFunctionData({ abi: postsAbi, functionName: "publishRevision", args: args.with(3, BigInt(ahead)) as never }),
    }),
    transactionHash = keccak256(signedTransaction),
    hide = {
      ...signed.videoPost.hide,
      request_json: JSON.stringify({ ...request, publication: { ...request.publication, configurationRevision: ahead } }),
      prepared_json: JSON.stringify({ ...prepared, replay: { ...prepared.replay, signedTransaction, transactionHash } }),
    };
  const [, claim] = await db.batch([
    db.prepare("UPDATE community_media SET body=? WHERE id=?")
      .bind(JSON.stringify({ ...signed, videoPost: { ...signed.videoPost, hide } }), id),
    db.prepare("UPDATE transaction_guards SET guard_id=replace(guard_id,?1,?2) WHERE guard_id LIKE 'publisher:%:nonce:%' AND substr(guard_id,-66)=?1")
      .bind(lost, transactionHash),
  ]);
  assert.equal(claim!.meta.changes, 1, "the bytes own their nonce");
  // Its nonce is open in every block that is asked about.
  await f.chain.mine({ method: "anvil_mine", params: ["0x4", "0x0"] });
  const fees = async () =>
      (await db.prepare("SELECT * FROM spending_reservations ORDER BY reservation_id").all()).results,
    sent = f.chain.effects.broadcasts,
    paid = await fees();
  await communityScheduled(env);
  assert.equal(f.chain.effects.broadcasts, sent, "no transaction is sent");
  assert.deepEqual(await fees(), paid);
  const after = await recordOf(clips, id);
  assert.equal(after.erasePending, true);
  assert.deepEqual(after.videoPost.hide, hide);
  assert.equal(await env.MEDIA.head(signed.renditionKey), null, "its file is gone all the same");
  assert.deepEqual(await errorOf(await play(clips, id)), removed);

  // Only that held it. A node that has caught up gets these bytes, once.
  await f.chain.nextRevision();
  const before = f.chain.effects.broadcasts;
  await assert.rejects(communityScheduled(env)); // The policy does not match.
  assert.equal(f.chain.effects.broadcasts, before + 1);
  assert.equal((await f.chain.client.waitForTransactionReceipt({ hash: transactionHash })).status, "success");
});

// What became of the hide that was signed before the new revision.
for (const [fate, sends] of [
  ["lost on the way", 2], // Its own bytes once more, to use up the nonce, and the new hide.
  ["never sent", 1],
  ["arrived but not confirmed", 0],
] as const)
  test(`a removal is finished after a new revision when its hide was ${fate}`, { timeout: 240_000 }, async (t) => {
    const clips = await publishedClips(2),
      { f, ids, owner: author } = clips,
      [id, watched] = ids as [string, string],
      { env, db } = f.application,
      { communityId, postsContract, publisher } = f.application.configuration();
    t.after(f.close);
    env.COMMUNITY_PIN_SERVICE = {
      async fetch(request: Request) {
        const kept = songsKept(request);
        if (kept) return kept;
        const body = new Uint8Array(await request.arrayBuffer()),
          length = new DataView(body.buffer).getUint32(0),
          { message } = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
        return Response.json(message.action === "pin" ? { retained: message.intent } : { removed: true });
      },
    } as unknown as Fetcher;
    const onChain = (postId: Hex) =>
      f.chain.client.readContract({
        address: postsContract, abi: postsAbi, functionName: "getPost", args: [communityId, postId],
      });
    const other = await recordOf(clips, watched);

    if (fate !== "arrived but not confirmed") f.chain.dropNextBroadcast();
    assert.equal((await withdraw(author, id)).status, 200);
    const signed = await recordOf(clips, id),
      { hide } = signed.videoPost;
    assert.equal(signed.erasePending, true);
    assert.equal(JSON.parse(hide.request_json).publication.configurationRevision, 1);
    if (fate === "never sent") {
      // The process ended between signing and the last write before a send.
      await db.batch([
        db.prepare("UPDATE community_media SET body=? WHERE id=?")
          .bind(JSON.stringify({ ...signed, videoPost: { ...signed.videoPost, hide: { ...hide, retryAt: null } } }), id),
        db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'publisher:%' AND substr(guard_id,-66)=?")
          .bind(JSON.parse(hide.prepared_json).replay.transactionHash),
      ]);
    }
    if (fate === "arrived but not confirmed") {
      // Anvil accepts a transaction before its block. The new revision must not overtake it.
      const { replay } = JSON.parse(hide.prepared_json);
      assert.equal((await f.chain.client.waitForTransactionReceipt({ hash: replay.transactionHash })).status, "success");
    }
    await f.chain.nextRevision();

    const sent = f.chain.effects.broadcasts;
    let finished = await recordOf(clips, id);
    for (let run = 0; run < 5 && finished.erasePending; run++) {
      await assert.rejects(communityScheduled(env), "the policy is still reported");
      await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
      finished = await recordOf(clips, id);
    }
    assert.equal(finished.erasePending, false, "the removal is finished");
    assert.equal(finished.videoPost.removed, true);
    const post = await onChain(finished.videoPost.postId);
    assert.equal(post.revision, 2n);
    assert.equal(post.configurationRevision, sends ? 2n : 1n);
    assert.equal(f.chain.effects.broadcasts - sent, sends);

    // No fee stays held, and the next post finds a free nonce.
    const held = await db
      .prepare("SELECT count(*) AS n FROM spending_reservations WHERE asset='post_fee_wei' AND status='reserved'")
      .first<number>("n");
    assert.equal(held, 0);
    const next = await f.chain.client.getTransactionCount({ address: publisher, blockTag: "latest" });
    const claimed = await db
      .prepare("SELECT count(*) AS n FROM transaction_guards WHERE guard_id GLOB ?")
      .bind(`publisher:6343:${publisher}:nonce:${next}:*`)
      .first<number>("n");
    assert.equal(claimed, 0);

    // A finished removal is left alone, and so is the other clip.
    await assert.rejects(communityScheduled(env));
    assert.deepEqual(await recordOf(clips, id), finished);
    assert.equal(f.chain.effects.broadcasts - sent, sends);
    assert.deepEqual(await recordOf(clips, watched), other);
    assert.equal((await onChain(other.videoPost.postId)).revision, 1n);
  });

// A clip that was on its way when the revision changed, long past its deadline.
for (const fate of ["posted", "refused", "never sent"] as const)
  test(`a clip of the earlier revision that was ${fate} comes to its proven end`, { timeout: 240_000 }, async (t) => {
    const posted = fate === "posted", sends = fate === "refused" ? 1 : 0;
    const clips = await publishedClips(1),
      { f, ids } = clips,
      [id] = ids as [string],
      { env, db } = f.application;
    t.after(f.close);
    t.mock.method(console, "warn", () => {});
    const waiting: unknown[] = [];
    env.JOBS = { send: async (job: unknown) => void waiting.push(job) } as unknown as typeof env.JOBS;
    env.COMMUNITY_PIN_SERVICE = {
      async fetch(request: Request) {
        const kept = songsKept(request);
        if (kept) return kept;
        const body = new Uint8Array(await request.arrayBuffer()),
          length = new DataView(body.buffer).getUint32(0),
          { message } = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
        if (message.action === "pin")
          f.chain.contents.set(message.intent.uri.slice(7), body.slice(4 + length));
        return Response.json(message.action === "pin" ? { retained: message.intent } : { removed: true });
      },
    } as unknown as Fetcher;
    const store = (record: Record<string, unknown>) =>
      db.prepare("UPDATE community_media SET state=?,expires_at=?,body=? WHERE id=?")
        .bind(record.state, record.expiresAt, JSON.stringify(record), id).run();
    const work = async () => {
      for (const body of waiting.splice(0))
        await communityQueue({ messages: [{ body, ack() {}, retry() {} }] } as never, env);
    };
    const pass = async () => {
      const failure = await communityScheduled(env).then(() => null, (error: unknown) => error);
      await work();
      await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
      return failure;
    };

    const { videoPost, readyAt, ...ready } = await recordOf(clips, id);
    await store({ ...ready, state: "publishing" });
    f.chain.dropNextBroadcast();
    waiting.push({ kind: "community-media/1", communityId: ready.communityId, mediaId: id });
    await work();
    const lost = await recordOf(clips, id);
    assert.equal(lost.state, "publishing");
    assert.equal(typeof lost.videoPost.operation.retryAt, "number", "it may have been sent");
    const { replay } = JSON.parse(lost.videoPost.operation.prepared_json);
    if (posted) {
      await f.chain.client.sendRawTransaction({ serializedTransaction: replay.signedTransaction });
      await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
    }
    await f.chain.nextRevision();
    clips.renewPolicy();
    const late = { ...lost, expiresAt: Date.now() - 1_000 };
    if (fate === "never sent") {
      // The process ended between signing and the last write before a send.
      late.videoPost.operation.retryAt = null;
      await db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'publisher:%' AND substr(guard_id,-66)=?")
        .bind(replay.transactionHash).run();
    }
    await store(late);

    f.chain.unavailable(true);
    await assert.rejects(communityScheduled(env));
    assert.deepEqual(await recordOf(clips, id), late, "a silent chain changes nothing");
    f.chain.unavailable(false);

    const sent = f.chain.effects.broadcasts;
    waiting.push({ kind: "community-media/1", communityId: ready.communityId, mediaId: id });
    await work();
    assert.equal(f.chain.effects.broadcasts, sent, "the ordinary worker never sends the old bytes");
    if (fate === "refused") {
      // The first pass only sends the old bytes. Their receipt is not confirmed.
      await pass();
      assert.equal((await recordOf(clips, id)).state, "publishing", "the deadline does not end it");
    }
    let after = await recordOf(clips, id);
    for (let run = 0; run < 5 && !(posted ? after.state === "ready" : after.videoPost.removed); run++) {
      await pass();
      after = await recordOf(clips, id);
      if (posted) assert.notEqual(after.state, "expired");
    }
    assert.equal(after.state, posted ? "ready" : "expired");
    assert.equal(after.videoPost.transactionHash, posted ? replay.transactionHash : undefined);
    assert.equal(after.videoPost.operation.revertedHash, sends ? replay.transactionHash : undefined);
    assert.equal(after.videoPost.hide, undefined);
    assert.equal(f.chain.effects.broadcasts - sent, sends);
    let cost = "0";
    if (fate === "never sent")
      await assert.rejects(f.chain.client.getTransaction({ hash: replay.transactionHash }));
    else {
      const receipt = await f.chain.client.getTransactionReceipt({ hash: replay.transactionHash });
      assert.equal(receipt.status, posted ? "success" : "reverted");
      cost = (receipt.gasUsed * receipt.effectiveGasPrice).toString();
    }
    const fee = await db
      .prepare("SELECT status,actual FROM spending_reservations WHERE reservation_id=?")
      .bind(lost.videoPost.operation.operation_id + ":fee").first();
    assert.deepEqual({ ...fee }, { status: "settled", actual: cost });
    assert.deepEqual(await feed(clips), [200, posted ? [id] : []]);

    await pass();
    // Every sweep looks at an ended clip's files again and counts its revision up.
    const again = await recordOf(clips, id);
    assert.deepEqual({ ...again, revision: 0 }, { ...after, revision: 0 }, "a second pass changes nothing");
    assert.equal(f.chain.effects.broadcasts - sent, sends);
  });

test("after the community changes hands the former owner removes nothing, the new one does", { timeout: 180_000 }, async (t) => {
  const clips = await publishedClips(1),
    { f, ids } = clips,
    id = ids[0]!;
  t.after(f.close);
  const former = await f.login("controller"),
    next = await f.login("other");
  assert.deepEqual(await errorOf(await revoke(next, id)), [403, "media_review_forbidden"]);
  await f.chain.transferController(web2Other);
  assert.deepEqual(await errorOf(await revoke(former, id)), [403, "media_review_forbidden"]);
  assert.deepEqual(await feed(clips), [200, ids]);
  assert.equal((await revoke(next, id)).status, 204);
  assert.deepEqual(await errorOf(await play(clips, id)), removed);
  assert.deepEqual(await feed(clips), [200, []]);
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
