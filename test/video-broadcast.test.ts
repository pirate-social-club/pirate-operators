import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  keccak256,
  parseTransaction,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { capturePublishedState } from "../harness/published-state.ts";
import {
  assertRetainedRows,
  deriveSideBaseline,
  type Rows,
} from "../harness/retained-state-rules.ts";
import { actor, fixture, reviewer } from "./community-media-fixture.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";
import { CommunityMedia } from "../services/community-media.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { canonical, hashJson } from "../packages/community/common.ts";
import {
  executePosting,
  preparePosting,
  reconcilePosting,
  type PostingPorts,
} from "../packages/community/publication-posting.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import {
  claimOwnerWindow,
  ownerGrantDigest,
  reserveOwnerBudget,
  settleOwnerBudget,
  validateOwnerGrant,
} from "../packages/release/owner-grant.ts";
import { preparePin } from "../packages/community/ipfs.ts";

async function setup(t: TestContext) {
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const { configuration: config, posts } = owner;
  // Exercise the shared Web2 publisher while leaving the historical Song
  // fixture and its original configuration available for replay checks.
  const web2 = {
    ...config,
    schema: "pirate.community-config/4" as const,
    chainId: 6343 as const,
    communityKey: hashJson("community"),
    installationId: hashJson("installation"),
  };
  const posting: PostingPorts = {
    ...owner.ports.posting,
    config: web2,
    currentConfiguration: async () => web2,
  };
  const f = await fixture(t, {
    communityId: config.communityId,
    songKey: songKeyOf({
      chainId: 6343,
      communityId: config.communityId,
      posts: config.postsContract,
      postId: hashJson("source"),
    }),
    songRevision: 1,
    publication: {
      postId: hashJson("source"),
      manifestSha256: hashJson("manifest"),
    },
  });
  f.allowPublic();
  await f.db
    .prepare("INSERT INTO community_accounts VALUES(?,?,?)")
    .bind(actor.accountId, owner.session.author_id, Date.now())
    .run();

  // Simulate the pin endpoint and gateway. The existing offline chain fixture
  // verifies signed calls and exposes receipts only after explicit mining.
  const pins = new Map<string, Uint8Array>();
  f.service.ports.video = {
    posting: () => posting,
    currentConfiguration: posting.currentConfiguration,
    reads: {
      client: posts.client,
      profile: posts.profile,
      transport: async (req) => {
        const bytes = pins.get("ipfs://" + new URL(req.url).pathname.slice(6));
        return bytes
          ? new Response(Uint8Array.from(bytes))
          : new Response(null, { status: 404 });
      },
    },
    async pin(req) {
      const body = await req.arrayBuffer();
      const offset = 4 + new DataView(body).getUint32(0);
      const {
        message: { action, intent },
      } = JSON.parse(new TextDecoder().decode(body.slice(4, offset)));
      if (action === "pin") {
        pins.set(intent.uri, new Uint8Array(body, offset));
        return Response.json({ retained: intent });
      }
      pins.delete(intent.uri);
      return Response.json({ removed: true });
    },
  };
  async function queue(requestId: string) {
    const { id } = await f.reserve({
      requestId,
      purpose: "public-feed",
      publicConsent: true,
      publicationConsent: "pirate.public-video/1",
    });
    await f.service.upload(id, actor, f.source);
    return id;
  }
  const sent: Hex[] = [];
  const send = posts.client.sendRawTransaction.bind(posts.client);
  const blockNext = () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const index = sent.length;
    posts.client.sendRawTransaction = async (input) => {
      sent.push(input.serializedTransaction);
      if (sent.length === index + 1) {
        entered.resolve();
        await release.promise;
        await send(input);
        throw Error("offline lost send reply");
      }
      return send(input);
    };
    return {
      async during(work: Promise<unknown>, inspect: () => Promise<void>) {
        try {
          await Promise.race([
            entered.promise,
            work.then(() => assert.fail("send never reached")),
          ]);
          await inspect();
        } finally {
          release.resolve();
          await work;
        }
      },
    };
  };
  const logs = () =>
    posts.client.getLogs({
      address: config.postsContract,
      event: postsAbi[3],
      fromBlock: 1n,
      toBlock: 200n,
      strict: true,
    });
  return { ...f, owner, posting, posts, queue, pins, sent, blockNext, logs };
}

for (const action of ["withdraw", "revoke"] as const) {
  test(
    action +
      " keeps an invisible create pending until the exact post is hidden",
    async (t) => {
      const f = await setup(t);
      const id = await f.queue("deferred_video");
      const restarted = new CommunityMedia(f.service.ports);
      await f.blockNext().during(f.service.process(id), async () => {
        if (action === "withdraw") await restarted.withdraw(id, actor);
        else await restarted.revoke(id, reviewer);
        f.setNow(f.now() + 3_600_000);
        await restarted.recover();
        const row = await f.repository.get(id);
        assert.equal(
          row.state,
          action === "withdraw" ? "withdrawn" : "revoked",
        );
        assert.equal(f.pins.size, 0);
        assert.equal(row.erasePending, true);
        f.ports.quota.perAccount = 1;
        await assert.rejects(f.queue("quota_blocked"), /media_capacity_full/);
        assert.ok(!row.videoPost?.removed && !row.videoPost?.hide);
        assert.equal((await restarted.feed()).items.length, 0);
        await restarted.process(id);
        assert.equal(f.sent.length, 1);
      });
      await restarted.recover();
      assert.equal((await f.repository.get(id)).erasePending, true);
      f.posts.mine();
      await f.blockNext().during(restarted.recover(), async () => {
        await f.service.recover();
        assert.equal(f.sent.length, 2);
        assert.equal((await f.repository.get(id)).erasePending, true);
      });
      f.posts.mine();
      await restarted.recover();
      await restarted.recover();
      const row = await f.repository.get(id);
      assert.equal(row.erasePending, false);
      assert.equal(row.videoPost?.removed, true);
      const events = await f.logs();
      assert.deepEqual(
        events.map((e) => [e.args.postId, e.args.revision, e.transactionHash]),
        [
          [row.videoPost.postId, 1n, keccak256(f.sent[0]!)],
          [row.videoPost.postId, 2n, keccak256(f.sent[1]!)],
        ],
      );
      assert.equal(
        JSON.parse(
          new TextDecoder().decode(f.pins.get(events[1]!.args.manifestURI)),
        ).visibility,
        "hidden",
      );
      assert.equal(f.sent.length, 2);
      await f.queue("quota_released");
    },
  );
}

// An explicit abandonment can finish a pin request, but cannot stand
// in for a confirmed hide, a successful local erase, or a lost reply.
test("impossible pin cleanup releases quota only after hide and local erasure", async (t) => {
  const f = await setup(t);
  const id = await f.queue("abandoned_video");
  f.ports.receiptPause = async () => f.posts.mine();
  await f.service.process(id);
  const ready = await f.repository.get(id);
  assert.equal(ready.state, "ready");
  f.ports.receiptPause = async () => {};
  f.ports.quota.perAccount = 1;
  const video = f.service.ports.video!, pin = video.pin;
  let uncertain = true, requests = 0;
  video.pin = async req => {
    const data = await req.clone().arrayBuffer();
    const offset = 4 + new DataView(data).getUint32(0);
    const { message } = JSON.parse(new TextDecoder().decode(data.slice(4, offset)));
    if (message.action !== "remove") return pin(req);
    requests++;
    if (uncertain && message.intent.uri === ready.videoPost!.video.uri)
      return Response.json({ removed: false });
    return Response.json({ removed: false, impossible: true });
  };
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => warnings.push(message));
  const blocked = async () => {
    assert.equal((await f.repository.get(id)).erasePending, true);
    await assert.rejects(f.queue("still_blocked"), /media_capacity_full/);
  };
  await f.service.withdraw(id, actor);
  await blocked();
  f.posts.mine();
  await f.service.recover();
  assert.deepEqual((await f.logs()).map(log => log.args.revision), [1n, 2n]);
  await blocked();
  uncertain = false;
  const bucket = f.ports.bucket;
  let failed = false;
  f.ports.bucket = new Proxy(bucket, {
    get(target, property) {
      if (property === "delete") return async () => { failed = true; throw Error("disk busy"); };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await f.service.recover();
  assert.ok(failed);
  await blocked();
  f.ports.bucket = bucket;
  const settled = requests;
  for (let pass = 0; pass < 2; pass++) {
    await new CommunityMedia(f.service.ports).recover();
    const row = await f.repository.get(id);
    assert.equal(row.erasePending, false);
    assert.equal(row.renditionKey, undefined);
    assert.equal(await f.media.head(ready.renditionKey!), null);
    assert.partialDeepStrictEqual(row.videoPost, { pinsNotRemoved: [ready.videoPost!.video.uri, ready.videoPost!.manifest.uri] });
    assert.equal(requests, settled);
    assert.equal(f.posts.broadcasts(), 2);
  }
  assert.ok(warnings.some(line => line.includes("video_pins_not_removed") && line.includes(ready.videoPost!.video.uri)));
  assert.ok(f.pins.has(ready.videoPost!.video.uri));
  await f.queue("quota_released");
});

test("a video mined just after its send is ready in the run that sent it", async (t) => {
  const f = await setup(t);
  const id = await f.queue("mined_at_once");
  f.ports.receiptPause = async () => f.posts.mine();
  await f.service.process(id);
  const row = await f.repository.get(id);
  assert.equal(row.state, "ready");
  assert.equal(row.receiptWakes, undefined);
  assert.equal(f.posts.broadcasts(), 1);
  assert.equal((await f.logs()).length, 1);
});

test("withdraw before final authorization cancels a prepared create without sending it", async (t) => {
  const f = await setup(t);
  const id = await f.queue("cancel_video");
  let checked = false;
  f.posting.beforeBroadcast = async () => {
    checked = true;
    await f.service.withdraw(id, actor);
  };
  await f.service.process(id);
  await f.service.recover();
  const row = await f.repository.get(id);
  assert.ok(checked && row.videoPost?.operation);
  assert.equal(row.erasePending, false);
  assert.equal(f.posts.broadcasts(), 0);
});

test("competing deliveries wait for the publisher and resume with distinct nonces", async (t) => {
  const f = await setup(t);
  const first = await f.queue("first_video");
  const second = await f.queue("second_video");
  const competitor = new CommunityMedia(f.service.ports);
  await f.blockNext().during(f.service.process(first), async () => {
    await competitor.process(first);
    await competitor.process(second);
    assert.equal(f.sent.length, 1);
  });
  f.posts.mine();
  await competitor.process(first);
  await competitor.process(second);
  f.posts.mine();
  await f.service.process(second);
  assert.deepEqual(
    f.sent.map((raw) => parseTransaction(raw).nonce),
    [3, 4],
  );
  assert.equal((await f.repository.get(first)).state, "ready");
  assert.equal((await f.repository.get(second)).state, "ready");
});

async function prepareSong(
  f: Awaited<ReturnType<typeof setup>>,
  posting = f.posting,
  label = "song",
) {
  const manifest = await preparePin(
    new TextEncoder().encode("{}"),
    "application/json",
  );
  const request = {
    publication: {
      communityId: f.owner.configuration.communityId,
      postId: hashJson(label),
      authorId: f.owner.session.author_id,
      configurationRevision: f.owner.configuration.configurationRevision,
      manifestURI: manifest.uri,
      manifestSha256: manifest.sha256,
    },
  };
  const song: ExternalOperation = {
    operation_id: hashJson(label + " publication"),
    job_id: "offline-song",
    step: "publication",
    request_json: canonical(request),
    request_hash: hashJson(request),
    prepared_json: null,
    status: "running",
    provider_id: null,
    result_json: null,
  };
  song.prepared_json = canonical(await preparePosting(song, posting));
  return song;
}

test("a late fee reservation cannot reopen a superseded hide", async (t) => {
  const f = await setup(t);
  const id = await f.queue("late_hide_budget");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  const song = await prepareSong(f);
  const songPorts = { ...f.posting };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.posting.ownerReservationCondition = async () => {
    delete f.posting.ownerReservationCondition;
    entered.resolve();
    await release.promise;
    return { clause: "1", binds: [], code: "unexpected_refusal" };
  };
  const withdrawing = f.service.withdraw(id, actor);
  let first: string;
  try {
    await Promise.race([
      entered.promise,
      withdrawing.then(() => assert.fail("hide never requested its fee")),
    ]);
    first = (await f.repository.get(id)).videoPost!.hide!.operation_id;
    await assert.rejects(
      executePosting(song, songPorts),
      /publication_pending/,
    );
    f.posts.mine();
    assert.equal((await reconcilePosting(song, songPorts)).kind, "confirmed");
    await new CommunityMedia(f.service.ports).recover();
  } finally {
    release.resolve();
    await withdrawing;
  }
  f.posts.mine();
  await f.service.recover();
  const final = await f.repository.get(id);
  assert.equal(final.erasePending, false);
  assert.notEqual(final.videoPost!.hide!.operation_id, first);
  assert.deepEqual(await heldFees(f.posting), []);
  assert.deepEqual(
    (await f.logs()).map((e) => [e.args.kind, e.args.revision]),
    [
      [1, 1n],
      [0, 1n],
      [1, 2n],
    ],
  );
});

test("retiring a hide resumes after losing the archive write reply", async (t) => {
  const f = await setup(t);
  const id = await f.queue("hide_archive_restart");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  const song = await prepareSong(f);
  f.posting.beforeBroadcast = async () => {
    throw Error("stopped before claiming the nonce");
  };
  await f.service.withdraw(id, actor);
  delete f.posting.beforeBroadcast;
  const prior = (await f.repository.get(id)).videoPost!.hide!;
  const fee = prior.operation_id + ":fee";
  await assert.rejects(executePosting(song, f.posting), /publication_pending/);
  f.posts.mine();
  assert.equal((await reconcilePosting(song, f.posting)).kind, "confirmed");
  assert.deepEqual(await heldFees(f.posting), [fee]);

  // Only one maximum hide fee fits after other spending in this window.
  await reserveOwnerBudget(
    f.posting.db,
    f.owner.grant,
    "post_fee_wei",
    "already-spent:fee",
    hashJson("unrelated spend"),
    "89000000000000",
  );
  await settleOwnerBudget(
    f.posting.db,
    f.owner.grant,
    "post_fee_wei",
    "already-spent:fee",
    "89000000000000",
  );
  const save = f.repository.save.bind(f.repository);
  f.repository.save = async (record, changes) => {
    const result = await save(record, changes);
    if (changes.videoPost?.hideHistory?.length) {
      f.repository.save = save;
      throw Error("lost reply after saving the new attempt");
    }
    return result;
  };
  await f.service.recover();
  const journal = (await f.repository.get(id)).videoPost!;
  assert.equal(journal.hideHistory?.[0]?.operation.operation_id, prior.operation_id);
  assert.deepEqual(await heldFees(f.posting), [fee]);
  assert.equal(f.posts.broadcasts(), 2);
  const restarted = new CommunityMedia(f.service.ports);
  await restarted.recover();
  assert.deepEqual(await heldFees(f.posting), [journal.hide!.operation_id + ":fee"]);
  assert.equal((await feeRows(f.posting, fee))[0]?.actual, "0");
  f.posts.mine();
  await restarted.recover();
  assert.equal((await f.repository.get(id)).erasePending, false);
  assert.deepEqual(await heldFees(f.posting), []);
  assert.equal(f.posts.broadcasts(), 3);
});

async function assertSingleReplacement(
  f: Awaited<ReturnType<typeof setup>>,
  id: string,
  prior: VideoOperation,
  staleNonce: number,
) {
  const final = await f.repository.get(id);
  assert.equal(final.erasePending, false);
  assert.equal(final.videoPost?.removed, true);
  const nextHide = final.videoPost?.hide;
  assert.ok(nextHide);
  assert.notEqual(nextHide.operation_id, prior.operation_id);
  assert.equal(
    parseTransaction(
      JSON.parse(nextHide.prepared_json).replay.signedTransaction as Hex,
    ).nonce,
    staleNonce + 1,
  );
  const history = final.videoPost?.hideHistory;
  assert.equal(history?.length, 1);
  assert.equal(history![0]!.reason, "unsent");
  assert.equal(history![0]!.operation.operation_id, prior.operation_id);
  assert.equal(
    (await feeRows(f.posting, prior.operation_id + ":fee"))[0]?.actual,
    "0",
  );
  assert.deepEqual(await heldFees(f.posting), []);
  assert.equal(f.posts.broadcasts(), 3);
  assert.deepEqual(
    (await f.logs()).map((e) => [e.args.kind, e.args.revision]),
    [
      [1, 1n],
      [0, 1n],
      [1, 2n],
    ],
  );
}

test("pre-claim crash after retryAt save leaves nonce unclaimed before retryAt and recovers hide once", async (t) => {
  const f = await setup(t);
  const id = await f.queue("pre_claim_crash_hide");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
  assert.equal(f.posts.broadcasts(), 1);

  const save = f.repository.save.bind(f.repository);
  let crashed = false;
  f.repository.save = async (record, changes) => {
    const saved = await save(record, changes);
    const hide = changes.videoPost?.hide as
      | { retryAt?: number | null }
      | undefined;
    if (!crashed && typeof hide?.retryAt === "number") {
      crashed = true;
      f.repository.save = save;
      throw Error("crashed after beforeBroadcast retryAt save");
    }
    return saved;
  };
  await f.service.withdraw(id, actor);
  assert.equal(crashed, true);

  const crashedRow = await f.repository.get(id);
  assert.equal(crashedRow.erasePending, true);
  assert.ok(!crashedRow.videoPost?.removed);
  const prior = crashedRow.videoPost?.hide;
  assert.ok(prior);
  const retryAt = (prior as { retryAt?: number | null }).retryAt;
  assert.ok(typeof retryAt === "number" && retryAt > f.now());
  const staleNonce = parseTransaction(
    JSON.parse(prior.prepared_json).replay.signedTransaction as Hex,
  ).nonce!;
  assert.equal(f.posts.broadcasts(), 1);
  assert.deepEqual(await heldFees(f.posting), [prior.operation_id + ":fee"]);

  // An early sweep before retryAt must not claim the publisher nonce.
  const restarted = new CommunityMedia(f.service.ports);
  await restarted.recover();
  const early = await f.repository.get(id);
  assert.equal(early.erasePending, true);
  assert.deepEqual(early.videoPost?.hide, prior);
  assert.equal(f.posts.broadcasts(), 1);

  // A competing Song must still be able to claim and consume that nonce.
  const song = await prepareSong(f);
  assert.equal(
    parseTransaction(
      JSON.parse(song.prepared_json!).replay.signedTransaction as Hex,
    ).nonce,
    staleNonce,
  );
  await assert.rejects(executePosting(song, f.posting), /publication_pending/);
  assert.equal(f.posts.broadcasts(), 2);
  f.posts.mine();
  assert.equal((await reconcilePosting(song, f.posting)).kind, "confirmed");
  assert.deepEqual(await heldFees(f.posting), [prior.operation_id + ":fee"]);

  // Recover the hide once at the next nonce after the Song settles.
  await restarted.recover();
  const replacing = await f.repository.get(id);
  assert.equal(replacing.erasePending, true);
  assert.notEqual(replacing.videoPost?.hide?.operation_id, prior.operation_id);
  assert.equal(f.posts.broadcasts(), 3);
  f.posts.mine();
  await restarted.recover();
  await restarted.recover();

  await assertSingleReplacement(f, id, prior, staleNonce);
});

test("post-dispatch conflict on fee-refused hide retry avoids wasted signing in same sweep and recovers next tick", async (t) => {
  const f = await setup(t);
  const id = await f.queue("post_dispatch_conflict_hide");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
  assert.equal(f.posts.broadcasts(), 1);

  f.posting.ownerReservationCondition = async () => ({
    clause: "0",
    binds: [],
    code: "funding_cap_exhausted",
  });
  await f.service.withdraw(id, actor);
  delete f.posting.ownerReservationCondition;

  const held = await f.repository.get(id);
  assert.equal(held.erasePending, true);
  assert.ok(!held.videoPost?.removed);
  const prior = held.videoPost?.hide;
  assert.ok(prior);
  assert.equal((prior as { retryAt?: number | null }).retryAt, null);
  const staleNonce = parseTransaction(
    JSON.parse(prior.prepared_json).replay.signedTransaction as Hex,
  ).nonce!;
  assert.equal(f.posts.broadcasts(), 1);
  assert.deepEqual(await feeRows(f.posting, prior.operation_id + ":fee"), []);
  assert.deepEqual(await heldFees(f.posting), []);

  const songPorts: PostingPorts = { ...f.posting };
  const song = await prepareSong(f, songPorts);
  assert.equal(
    parseTransaction(
      JSON.parse(song.prepared_json!).replay.signedTransaction as Hex,
    ).nonce,
    staleNonce,
  );

  const publisher = f.posting.publisher;
  let signCalls = 0;
  f.posting.publisher = {
    ...publisher,
    signTransaction: ((
      ...args: Parameters<typeof publisher.signTransaction>
    ) => {
      signCalls++;
      return publisher.signTransaction(...args);
    }) as typeof publisher.signTransaction,
  };

  const save = f.repository.save.bind(f.repository);
  let raced = false;
  f.repository.save = async (record, changes) => {
    const saved = await save(record, changes);
    const hide = changes.videoPost?.hide as
      | { retryAt?: number | null }
      | undefined;
    if (!raced && typeof hide?.retryAt === "number") {
      raced = true;
      f.repository.save = save;
      await assert.rejects(
        executePosting(song, songPorts),
        /publication_pending/,
      );
      f.posts.mine();
      assert.equal(
        (await reconcilePosting(song, songPorts)).kind,
        "confirmed",
      );
    }
    return saved;
  };

  const restarted = new CommunityMedia(f.service.ports);
  await restarted.recover();
  assert.equal(raced, true);
  assert.equal(signCalls, 0);
  const afterConflict = await f.repository.get(id);
  assert.equal(afterConflict.erasePending, true);
  assert.equal(afterConflict.videoPost?.hide?.operation_id, prior.operation_id);
  assert.equal(
    typeof (afterConflict.videoPost?.hide as { retryAt?: number | null })
      ?.retryAt,
    "number",
  );
  assert.ok(!afterConflict.videoPost?.hideHistory?.length);
  assert.equal(f.posts.broadcasts(), 2);
  assert.equal(
    (await feeRows(f.posting, prior.operation_id + ":fee"))[0]?.actual,
    "0",
  );
  assert.deepEqual(await heldFees(f.posting), []);

  // The next sweep reads the committed journal and recovers cleanly once.
  await restarted.recover();
  assert.equal(signCalls, 1);
  assert.equal(f.posts.broadcasts(), 3);
  const replaced = await f.repository.get(id);
  assert.equal(replaced.erasePending, true);
  assert.notEqual(replaced.videoPost?.hide?.operation_id, prior.operation_id);
  f.posts.mine();
  await restarted.recover();
  await restarted.recover();

  await assertSingleReplacement(f, id, prior, staleNonce);
  assert.equal(signCalls, 1);
});

test("a claimed hide stays held when its hash disappears and counts advance", async (t) => {
  const f = await setup(t);
  const id = await f.queue("uncertain_hide");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  f.posts.client.sendRawTransaction = async (input) => {
    f.sent.push(input.serializedTransaction);
    throw Error("lost hide response");
  };
  await f.service.withdraw(id, actor);
  const prior = (await f.repository.get(id)).videoPost!.hide!;
  f.posts.client.getTransactionCount = async () => 5;
  f.setNow(f.now() + 3_600_000);
  const restarted = new CommunityMedia(f.service.ports);
  await restarted.recover();
  await restarted.recover();
  const current = await f.repository.get(id);
  assert.equal(current.erasePending, true);
  assert.deepEqual(current.videoPost!.hide, prior);
  assert.deepEqual(await heldFees(f.posting), [prior.operation_id + ":fee"]);
  assert.equal(f.sent.length, 1);
});

test("an owner Song passes application retained-state validation after publication", async (t) => {
  const f = await ownerSongFixture();
  t.after(f.dispose);
  const db = f.community.db;
  await db
    .prepare("INSERT INTO credential_bindings VALUES(?,?,?,?,?,?)")
    .bind(
      "owner-binding",
      f.session.account_id,
      "moss",
      6343,
      f.session.wallet.toLowerCase(),
      Date.now(),
    )
    .run();
  const rows = async () =>
    (await capturePublishedState(db, "application")).rows as Rows;
  const baseline = deriveSideBaseline("application", await rows());
  const start = Date.now();
  const { sealed } = await f.addSong("Retained song", "broadcast-song-0001");
  assert.equal((await f.drive(sealed.jobId)).phase, "published");
  const growth = assertRetainedRows(
    "application",
    await rows(),
    baseline,
    f.grant,
    Math.floor(Date.now() / 1000),
    start,
  );
  assert.equal(growth.spending_reservations, 1);
});

for (const outcome of ["confirmed", "dropped", "duplicate holds"]) {
  test(`withdrawal across grant renewal with ${outcome}`, async (t) => {
    const f = await setup(t);
    const dropped = outcome === "dropped";
    const id = await f.queue("renew_grant");
    await f.service.process(id);
    f.posts.mine();
    await f.service.process(id);
    assert.equal((await f.repository.get(id)).state, "ready");
    const send = f.posts.client.sendRawTransaction;
    f.posts.client.sendRawTransaction = async (input) => {
      f.sent.push(input.serializedTransaction);
      if (dropped && f.sent.length === 1) throw Error("offline dropped hide");
      return send(input);
    };
    await f.service.withdraw(id, actor);
    const hide = (await f.repository.get(id)).videoPost!.hide!;
    const fees = async () =>
      (
        await f.posting.db
          .prepare(
            "SELECT period,status,actual FROM spending_reservations WHERE reservation_id=? AND asset='post_fee_wei'",
          )
          .bind(hide.operation_id + ":fee")
          .all<{
            period: string;
            status: string;
            actual: string | null;
          }>()
      ).results;
    const prior = f.owner.grant;
    const period = `${prior.validFrom}-${prior.expiresAt}`;
    assert.deepEqual(await fees(), [
      { period, status: "reserved", actual: null },
    ]);
    t.mock.timers.enable({ apis: ["Date"], now: prior.expiresAt * 1000 });
    f.setNow(f.now() + 3_600_000);
    const restarted = new CommunityMedia(f.service.ports);
    if (dropped) {
      await restarted.recover();
      assert.equal(f.sent.length, 1);
    }
    const overlap = {
      ...prior,
      validFrom: prior.expiresAt - 1,
      expiresAt: prior.expiresAt + 3600,
    };
    overlap.sha256 = ownerGrantDigest(overlap);
    await assert.rejects(
      claimOwnerWindow(f.posting.db, validateOwnerGrant(overlap)),
      /owner_budget_window_overlap/,
    );
    assert.deepEqual(await fees(), [
      { period, status: "reserved", actual: null },
    ]);
    const next = {
      ...prior,
      validFrom: prior.expiresAt + 60,
      expiresAt: prior.expiresAt + 3600,
    };
    next.sha256 = ownerGrantDigest(next);
    f.posting.ownerGrant = validateOwnerGrant(next);
    f.posting.bounds = { ...f.posting.bounds, expiresAt: next.expiresAt };
    if (dropped) {
      // The replacement attachment is present, but not yet valid.
      await restarted.recover();
      assert.equal(f.sent.length, 1);
    }
    t.mock.timers.setTime(next.validFrom * 1000);
    await claimOwnerWindow(f.posting.db, next);
    if (outcome === "duplicate holds") {
      // Reproduce a persisted double reservation from an older service.
      await reserveOwnerBudget(
        f.posting.db,
        next,
        "post_fee_wei",
        hide.operation_id + ":fee",
        hide.request_hash,
        JSON.parse(hide.prepared_json).payload.maximumFee,
      );
      f.posts.mine();
      const before = await fees();
      assert.equal(before.length, 2);
      await restarted.recover();
      assert.equal((await f.repository.get(id)).erasePending, true);
      assert.deepEqual(await fees(), before);
      assert.equal(f.sent.length, 1);
      return;
    }
    if (dropped) {
      await restarted.recover();
      assert.deepEqual(f.sent, [f.sent[0], f.sent[0]]);
    }
    f.posts.mine();
    await restarted.recover();
    await restarted.recover();
    assert.equal((await f.repository.get(id)).erasePending, false);
    assert.deepEqual(
      (await f.logs()).map((e) => e.args.revision),
      [1n, 2n],
    );
    const receipt = await f.posts.client.getTransactionReceipt({
      hash: keccak256(f.sent[0]!),
    });
    assert.deepEqual(await fees(), [
      {
        period,
        status: "settled",
        actual: String(receipt.gasUsed * receipt.effectiveGasPrice),
      },
    ]);
    assert.deepEqual(await heldFees(f.posting), []);
  });
}

for (const ownerGrant of [false, true]) {
  test(`historical Song preserves replay with lagging counts (owner grant ${ownerGrant})`, async (t) => {
    const f = await setup(t);
    const posting: PostingPorts = { ...f.owner.ports.posting };
    if (!ownerGrant) delete posting.ownerGrant;
    const song = await prepareSong(f, posting);
    f.posts.client.getTransactionCount = async () => 2;
    assert.equal((await reconcilePosting(song, posting)).kind, "absent");
    await assert.rejects(executePosting(song, posting), /publication_pending/);
    assert.equal(f.posts.broadcasts(), 1);
  });
}

async function heldFees(posting: PostingPorts) {
  const rows = await posting.db
    .prepare(
      "SELECT reservation_id FROM spending_reservations WHERE asset='post_fee_wei' AND status='reserved'",
    )
    .all<{ reservation_id: string }>();
  return rows.results.map((r) => r.reservation_id);
}

test("withdrawal winning the last media write leaves the publisher available", async (t) => {
  const f = await setup(t);
  const id = await f.queue("withdraw_at_dispatch");
  const save = f.repository.save.bind(f.repository);
  let withdrew = false;
  f.repository.save = async (record, changes) => {
    if (
      !withdrew &&
      record.state === "publishing" &&
      record.videoPost?.operation &&
      changes.videoPost?.operation
    ) {
      withdrew = true;
      await f.service.withdraw(id, actor);
    }
    return save(record, changes);
  };
  await f.service.process(id);
  await f.service.recover();
  assert.ok(withdrew);
  assert.equal((await f.repository.get(id)).erasePending, false);
  assert.equal(f.posts.broadcasts(), 0);
  assert.deepEqual(await heldFees(f.posting), []);
  const song = await prepareSong(f);
  await assert.rejects(executePosting(song, f.posting), /publication_pending/);
  assert.equal(f.posts.broadcasts(), 1);
});

test("a video losing the nonce after preflight can withdraw without a fee hold", async (t) => {
  const f = await setup(t);
  const song = await prepareSong(f);
  const songPorts = { ...f.posting };
  const id = await f.queue("losing_video");
  f.posts.client.sendRawTransaction = async (input) => {
    f.sent.push(input.serializedTransaction);
    throw Error("offline lost Song reply");
  };
  f.posting.beforeBroadcast = async () => {
    await assert.rejects(
      executePosting(song, songPorts),
      /publication_pending/,
    );
  };
  await f.service.process(id);
  const prepared = (await f.repository.get(id)).videoPost!.operation!;
  assert.ok(prepared);
  assert.deepEqual(f.sent, [
    JSON.parse(song.prepared_json!).replay.signedTransaction,
  ]);
  await f.service.withdraw(id, actor);
  await f.service.recover();
  const row = await f.repository.get(id);
  assert.deepEqual(
    [row.erasePending, row.videoPost?.removed, await heldFees(f.posting)],
    [false, true, [song.operation_id + ":fee"]],
  );
  assert.equal(f.sent.length, 1);
  assert.equal(
    await f.posting.db
      .prepare(
        "SELECT COUNT(*) AS n FROM spending_budgets WHERE asset='publication_nonce'",
      )
      .first("n"),
    0,
  );
  f.ports.quota.perAccount = 1;
  await f.queue("after_lost_claim");
});

test("a dropped withdrawn create still needs operator recovery and blocks its nonce", async (t) => {
  const f = await setup(t);
  const song = await prepareSong(f);
  const id = await f.queue("dropped_video");
  f.posts.client.sendRawTransaction = async (input) => {
    f.sent.push(input.serializedTransaction);
    throw Error("offline dropped transaction");
  };
  await f.service.process(id);
  const create = (await f.repository.get(id)).videoPost!.operation!;
  const restarted = new CommunityMedia(f.service.ports);
  await restarted.withdraw(id, actor);
  f.setNow(f.now() + 3_600_000);
  await restarted.recover();
  await restarted.process(id);
  await restarted.recover();
  const row = await f.repository.get(id);
  assert.equal(row.erasePending, true);
  assert.ok(!row.videoPost?.removed && !row.videoPost?.hide);
  assert.deepEqual(row.videoPost?.operation, create);
  assert.equal(f.pins.size, 0);
  await assert.rejects(prepareSong(f), /publication_nonce_conflict/);
  await assert.rejects(
    executePosting(song, f.posting),
    /publication_nonce_conflict/,
  );
  assert.deepEqual(await heldFees(f.posting), [create.operation_id + ":fee"]);
  assert.deepEqual(f.sent, [
    JSON.parse(create.prepared_json).replay.signedTransaction,
  ]);
});

test("a claim from the earlier budget fence still blocks a Web2 Song", async (t) => {
  const f = await setup(t);
  const song = await prepareSong(f);
  const db = f.posting.db;
  const scope = "publisher:6343:" + f.posting.config.publisher;
  await db.batch([
    db
      .prepare(
        "INSERT INTO spending_budgets(scope,period,asset,ceiling,reserved) VALUES(?,'3','publication_nonce','1','1')",
      )
      .bind(scope),
    db
      .prepare(
        "INSERT INTO spending_reservations(reservation_id,scope,period,asset,request_hash,amount,status) VALUES(?,?,'3','publication_nonce',?,'1','reserved')",
      )
      .bind(scope + ":nonce:3", scope, hashJson("previous send")),
  ]);
  await assert.rejects(prepareSong(f), /publication_nonce_conflict/);
  await assert.rejects(
    executePosting(song, f.posting),
    /publication_nonce_conflict/,
  );
  assert.equal(f.posts.broadcasts(), 0);
  assert.deepEqual(await heldFees(f.posting), []);
});

test("a Song already signed at the same nonce cannot replace an invisible video", async (t) => {
  const f = await setup(t);
  const song = await prepareSong(f);
  const id = await f.queue("competing_video");
  await f.blockNext().during(f.service.process(id), async () => {
    await assert.rejects(
      executePosting(song, f.posting),
      /publication_nonce_conflict/,
    );
    assert.equal(f.sent.length, 1);
  });
  f.posts.mine();
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
  assert.equal((await f.logs()).length, 1);
});

test("a competing Song that passed nonce preflight cannot replace an in-flight hide", async (t) => {
  const f = await setup(t);
  const id = await f.queue("competing_hide");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  const song = await prepareSong(f);
  // Pause the Song after both nonce reads. Deliver the withdrawal while
  // the Song still holds a signed transaction for that very same nonce.
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = executePosting(song, {
    ...f.posting,
    async beforeBroadcast() {
      entered.resolve();
      await release.promise;
    },
  });
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => assert.fail("Song did not reach authorization")),
    ]);
    await f.blockNext().during(f.service.withdraw(id, actor), async () => {
      release.resolve();
      await assert.rejects(
        pending,
        /reservation_conflict|publication_nonce_conflict/,
      );
      assert.equal(f.sent.length, 1);
    });
  } finally {
    release.resolve();
    await pending.catch(() => {});
  }
  f.posts.mine();
  await f.service.recover();
  assert.equal((await f.repository.get(id)).erasePending, false);
  assert.deepEqual(await heldFees(f.posting), []);
  assert.deepEqual(
    (await f.logs()).map((e) => [e.args.kind, e.args.revision]),
    [
      [1, 1n],
      [1, 2n],
    ],
  );
});

test("an absent active create retries only its original bytes after the send lease", async (t) => {
  const f = await setup(t);
  const id = await f.queue("retry_video");
  const send = f.posts.client.sendRawTransaction;
  f.posts.client.sendRawTransaction = async (input) => {
    f.sent.push(input.serializedTransaction);
    if (f.sent.length === 1) throw Error("offline transport unavailable");
    return send(input);
  };
  await f.service.process(id);
  await f.service.process(id);
  assert.equal(f.sent.length, 1);
  f.setNow(f.now() + 3_600_000);
  await f.service.process(id);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[0], f.sent[1]);
  f.posts.mine();
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
});

test("recovery revisits a legacy removal that missed the accepted create", async (t) => {
  const f = await setup(t);
  const id = await f.queue("legacy_video");
  await f.service.process(id);
  const row = await f.repository.get(id);
  const op = row.videoPost!.operation!;
  // Reconstruct the pre-fence tombstone shape using the original signed bytes.
  await f.repository.save(row, {
    state: "withdrawn",
    erasePending: false,
    videoPost: {
      ...row.videoPost!,
      removed: true,
      operation: {
        operation_id: op.operation_id,
        job_id: op.job_id,
        request_hash: op.request_hash,
        request_json: op.request_json,
        prepared_json: op.prepared_json,
      },
    },
  });
  f.posts.mine();
  await f.service.recover();
  assert.equal(f.posts.broadcasts(), 2);
  f.posts.mine();
  await f.service.recover();
  assert.equal((await f.repository.get(id)).erasePending, false);
  assert.deepEqual(
    (await f.logs()).map((e) => e.args.revision),
    [1n, 2n],
  );
});

async function withdrawnCreate(t: TestContext, withdraw = true) {
  const f = await setup(t);
  const id = await f.queue("reverted_video");
  await f.service.process(id);
  assert.equal(f.posts.broadcasts(), 1);
  if (withdraw) await f.service.withdraw(id, actor);
  const row = await f.repository.get(id);
  assert.equal(row.erasePending, withdraw || undefined);
  const create = row.videoPost!.operation!;
  const raw = JSON.parse(create.prepared_json).replay.signedTransaction as Hex;
  const hash = keccak256(raw);
  const client = f.posts.client;
  const pending = await client.getTransaction({ hash });
  const blockNumber = 100n;
  const block = await client.getBlock({ blockNumber });
  const inclusion = { blockNumber, blockHash: block.hash, transactionIndex: 0 };
  // The owner fixture mines successful publications only. Supply a block
  // consuming the actual pending transaction without emitting a post.
  const tx = {
    ...pending,
    ...parseTransaction(raw),
    ...inclusion,
    value: 0n,
    type: "legacy",
  };
  const receipt: TransactionReceipt = {
    ...inclusion,
    contractAddress: null,
    cumulativeGasUsed: 42001n,
    logsBloom: `0x${"00".repeat(256)}`,
    transactionHash: hash,
    from: pending.from,
    to: pending.to,
    status: "reverted",
    type: "legacy",
    gasUsed: 42001n,
    effectiveGasPrice: 1000000n,
    logs: [],
  };
  const canonicalBlock = {
    ...block,
    number: blockNumber,
    transactions: [hash],
  };
  const rpc = { receipt, tx, block: canonicalBlock, head: 101n };
  client.getBlockNumber = async () => rpc.head;
  client.getTransactionCount = async () => 4;
  client.getBlock = (async (input?: { includeTransactions?: boolean }) =>
    input?.includeTransactions
      ? {
          ...rpc.block,
          transactions: rpc.block.transactions.map((entry) =>
            entry === hash ? rpc.tx : entry,
          ),
        }
      : rpc.block) as typeof client.getBlock;
  client.getTransaction = (async () => rpc.tx) as typeof client.getTransaction;
  client.getTransactionReceipt = async () => rpc.receipt;
  const fee = () =>
    f.posting.db
      .prepare(
        "SELECT status,actual FROM spending_reservations WHERE reservation_id=? AND asset='post_fee_wei'",
      )
      .bind(create.operation_id + ":fee")
      .first();
  const restarted = new CommunityMedia(f.service.ports);
  async function pendingErasure(reason: string) {
    await restarted.recover();
    const current = await f.repository.get(id);
    assert.equal(current.erasePending, true, reason);
    assert.ok(!current.videoPost?.removed && !current.videoPost?.hide, reason);
    assert.deepEqual(await fee(), { status: "reserved", actual: null }, reason);
    assert.equal(f.posts.broadcasts(), 1, reason);
  }
  return { ...f, id, create, rpc, fee, pendingErasure, restarted };
}

async function revertedHideFixture(t: TestContext, requestId: string) {
  const f = await setup(t);
  const id = await f.queue(requestId);
  const { client } = f.posts;
  const send = client.sendRawTransaction;
  client.sendRawTransaction = async (input) => {
    f.sent.push(input.serializedTransaction);
    return send(input);
  };
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  await f.service.withdraw(id, actor);
  const journal = (await f.repository.get(id)).videoPost!;
  const hide = journal.hide!;
  const raw = f.sent[1]!;
  assert.equal(JSON.parse(hide.prepared_json).replay.signedTransaction, raw);

  const {
    getTransactionReceipt,
    getTransaction,
    getBlock,
    getLogs,
    readContract,
  } = client;
  const createBlock = (
    await getTransactionReceipt({ hash: journal.transactionHash! })
  ).blockNumber;
  const revertedReceipts = new Map<Hex, TransactionReceipt>();
  const revertedTxs = new Map<Hex, unknown>();
  const revertedBlocks = new Map<bigint, unknown>();
  let hideSucceeded = false;

  client.getTransactionReceipt = (input) => {
    const reverted = revertedReceipts.get(input.hash);
    return reverted
      ? Promise.resolve(reverted)
      : getTransactionReceipt(input);
  };
  client.getTransaction = (async (input: { hash: Hex }) =>
    revertedTxs.get(input.hash) ??
    getTransaction(input)) as typeof getTransaction;
  client.getBlock = (async (input: {
    blockNumber: bigint;
    includeTransactions?: boolean;
  }) => {
    const reverted = revertedBlocks.get(input.blockNumber) as
      | { transactions: Hex[]; [key: string]: unknown }
      | undefined;
    if (!reverted) return getBlock(input);
    if (!input.includeTransactions) return reverted;
    return {
      ...reverted,
      transactions: reverted.transactions.map((h) => revertedTxs.get(h) ?? h),
    };
  }) as typeof getBlock;
  client.getLogs = async (input) =>
    (await getLogs(input)).filter(
      (log) => !(log.transactionHash && revertedReceipts.has(log.transactionHash)),
    );
  client.readContract = ((input: Parameters<typeof readContract>[0]) =>
    readContract(
      !hideSucceeded &&
        input.functionName === "getPost" &&
        input.blockNumber !== undefined &&
        input.blockNumber > createBlock
        ? { ...input, blockNumber: createBlock }
        : input,
    )) as typeof readContract;

  // Mine a signed hide to consume its nonce. The fixture assumes success,
  // so remove only reverted transactions' events and state changes from RPC reads.
  async function mineReverted(signedRaw: Hex, gasUsed = 42001n) {
    const hash = keccak256(signedRaw);
    f.posts.mine();
    const mined = await getTransactionReceipt({ hash });
    const { blockNumber, blockHash } = mined;
    const tx = {
      ...(await getTransaction({ hash })),
      ...parseTransaction(signedRaw),
      blockNumber,
      blockHash,
      transactionIndex: 0,
      value: 0n,
      type: "legacy",
    };
    const receipt: TransactionReceipt = {
      ...mined,
      status: "reverted",
      type: "legacy",
      from: tx.from,
      to: tx.to!,
      transactionIndex: 0,
      contractAddress: null,
      gasUsed,
      cumulativeGasUsed: gasUsed,
      logsBloom: `0x${"00".repeat(256)}`,
      logs: [],
    };
    const block = {
      ...(await getBlock({ blockNumber })),
      number: blockNumber,
      transactions: [hash],
    };
    revertedReceipts.set(hash, receipt);
    revertedTxs.set(hash, tx);
    revertedBlocks.set(blockNumber, block);
    return { hash, tx, receipt, block };
  }

  function mineSucceeded() {
    hideSucceeded = true;
    f.posts.mine();
  }

  const fee = (operationId = hide.operation_id) =>
    f.posting.db
      .prepare(
        "SELECT status,actual FROM spending_reservations WHERE reservation_id=? AND asset='post_fee_wei'",
      )
      .bind(operationId + ":fee")
      .first();
  const budget = (period?: string) =>
    (period
      ? f.posting.db
          .prepare(
            "SELECT reserved,spent FROM spending_budgets WHERE period=? AND asset='post_fee_wei'",
          )
          .bind(period)
      : f.posting.db.prepare(
          "SELECT reserved,spent FROM spending_budgets WHERE asset='post_fee_wei'",
        )
    ).first();

  /** Takes one of the member's places and gives it back. */
  async function withdrawn(requestId: string) {
    const item = await f.reserve({ requestId });
    await f.service.withdraw(item.id, actor);
  }

  const firstRevert = await mineReverted(raw);
  const restarted = new CommunityMedia(f.service.ports);
  return {
    ...f,
    id,
    journal,
    hide,
    raw,
    client,
    firstRevert,
    restarted,
    mineReverted,
    mineSucceeded,
    withdrawn,
    fee,
    budget,
  };
}

test("a reverted hide settles only its proven fee and retries revision two once at a fresh nonce", async (t) => {
  const f = await revertedHideFixture(t, "reverted_hide");
  const { id, journal, hide, raw, client, restarted } = f;
  const { hash, tx, receipt, block } = f.firstRevert;
  f.setNow(f.now() + 3_600_000);
  async function held() {
    await restarted.recover();
    const row = await f.repository.get(id);
    assert.equal(row.erasePending, true);
    assert.ok(!row.videoPost?.removed);
    assert.deepEqual(row.videoPost?.hide, hide);
    assert.deepEqual(await f.fee(), { status: "reserved", actual: null });
    assert.equal(f.sent.length, 2);
  }
  receipt.gasUsed = 360001n;
  await held();
  receipt.gasUsed = 42001n;
  tx.nonce = 3;
  await held();
  tx.nonce = 4;
  block.transactions = [journal.transactionHash!];
  await held();
  block.transactions = [hash];

  // A lagging publisher count cannot authorize reuse of the consumed nonce.
  const counts = client.getTransactionCount;
  client.getTransactionCount = async () => 4;
  await restarted.recover();
  assert.deepEqual(await f.fee(), { status: "settled", actual: "42001000000" });
  assert.equal(f.sent.length, 2);
  assert.deepEqual(
    (await f.logs()).map((event) => event.args.revision),
    [1n],
  );
  client.getTransactionCount = counts;
  f.setNow(f.now() + 3_600_000);
  await restarted.recover();
  await f.service.recover();
  assert.equal((await f.repository.get(id)).erasePending, true);
  assert.deepEqual(
    f.sent.map((bytes) => parseTransaction(bytes).nonce),
    [3, 4, 5],
  );
  assert.equal(parseTransaction(f.sent[2]!).data, parseTransaction(raw).data);

  f.mineSucceeded();
  await restarted.recover();
  await f.service.recover();
  const row = await f.repository.get(id);
  assert.equal(row.erasePending, false);
  assert.equal(row.videoPost?.removed, true);
  assert.equal(row.videoPost.transactionHash, journal.transactionHash);
  assert.notEqual(row.videoPost.hide!.operation_id, hide.operation_id);
  assert.ok("hideHistory" in row.videoPost);
  const history = row.videoPost.hideHistory;
  assert.ok(Array.isArray(history));
  assert.equal(history.length, 1);
  assert.equal(history[0]!.reason, "reverted");
  assert.deepEqual(history[0]!.operation, hide);
  assert.equal(f.sent.length, 3);
  assert.deepEqual(
    (await f.logs()).map((e) => [
      e.args.postId,
      e.args.revision,
      e.transactionHash,
    ]),
    [
      [journal.postId, 1n, keccak256(f.sent[0]!)],
      [journal.postId, 2n, keccak256(f.sent[2]!)],
    ],
  );
  assert.deepEqual(
    await f.budget(),
    // Both successful publications cost 250000 gas, the revert only 42001.
    { reserved: "0", spent: String((250000n * 2n + 42001n) * 1000000n) },
  );
});

test("after a second reverted hide the next ones wait a day, then two, and the member's place is free", async (t) => {
  const f = await revertedHideFixture(t, "second_reverted_hide");
  const { id, journal, hide, raw, restarted } = f;
  f.ports.quota.perAccount = 1;

  f.setNow(f.now() + 3_600_000);
  await restarted.recover();
  const afterFirst = await f.repository.get(id);
  assert.equal(afterFirst.erasePending, true);
  const retryHide = afterFirst.videoPost!.hide!;
  assert.notEqual(retryHide.operation_id, hide.operation_id);
  const retryRaw = f.sent[2]!;
  assert.equal(
    JSON.parse(retryHide.prepared_json).replay.signedTransaction,
    retryRaw,
  );
  assert.deepEqual(
    f.sent.map((bytes) => parseTransaction(bytes).nonce),
    [3, 4, 5],
  );
  assert.equal(parseTransaction(retryRaw).data, parseTransaction(raw).data);
  assert.deepEqual(await f.fee(hide.operation_id), {
    status: "settled",
    actual: "42001000000",
  });
  assert.deepEqual(await f.fee(retryHide.operation_id), {
    status: "reserved",
    actual: null,
  });

  await f.mineReverted(retryRaw, 53002n);
  async function assertHeldAfterSecondRevert() {
    const row = await f.repository.get(id);
    assert.equal(row.erasePending, true);
    assert.ok(!row.videoPost?.removed);
    assert.equal(row.videoPost?.transactionHash, journal.transactionHash);
    assert.deepEqual(row.videoPost?.hide, retryHide);
    assert.deepEqual(row.videoPost?.hideHistory, [
      { operation: hide, reason: "reverted" },
    ]);
    assert.equal(f.sent.length, 3);
    assert.equal(f.posts.broadcasts(), 3);
    assert.deepEqual(
      f.sent.map((bytes) => parseTransaction(bytes).nonce),
      [3, 4, 5],
    );
    assert.deepEqual(await f.fee(hide.operation_id), {
      status: "settled",
      actual: "42001000000",
    });
    assert.deepEqual(await f.fee(retryHide.operation_id), {
      status: "settled",
      actual: "53002000000",
    });
    assert.deepEqual(await heldFees(f.posting), []);
    assert.deepEqual(await f.budget(), {
      reserved: "0",
      spent: String((250000n + 42001n + 53002n) * 1000000n),
    });
    assert.deepEqual(
      (await f.logs()).map((e) => [
        e.args.postId,
        e.args.revision,
        e.transactionHash,
      ]),
      [[journal.postId, 1n, keccak256(f.sent[0]!)]],
    );
  }

  f.setNow(f.now() + 3_600_000);
  await restarted.recover();
  await assertHeldAfterSecondRevert();

  f.setNow(f.now() + 3_600_000);
  await restarted.recover();
  await f.service.recover();
  await assertHeldAfterSecondRevert();
  // Nobody can do more about it here, so the member's one place is free again.
  await f.withdrawn("place_after_second_revert");

  const day = 24 * 3_600_000;
  f.setNow(f.now() + day);
  await restarted.recover();
  assert.equal(f.sent.length, 4);
  await f.withdrawn("place_during_third_attempt");
  await f.mineReverted(f.sent[3]!);
  f.setNow(f.now() + 3_600_000);
  await restarted.recover();
  f.setNow(f.now() + 2 * day - 1);
  await restarted.recover();
  assert.equal(f.sent.length, 4, "the second rest is twice as long");
  f.setNow(f.now() + 1);
  await restarted.recover();
  assert.deepEqual(
    f.sent.map((bytes) => parseTransaction(bytes).nonce),
    [3, 4, 5, 6, 7],
  );
  f.mineSucceeded();
  await restarted.recover();
  await restarted.recover();
  const done = await f.repository.get(id);
  assert.equal(done.erasePending, false);
  assert.equal(done.videoPost!.removed, true);
  assert.deepEqual(await heldFees(f.posting), []);
});

test("a removal that lost its ninth attempt is tried again a day later", async (t) => {
  const f = await revertedHideFixture(t, "ninth_lost_hide");
  const { id, hide, restarted } = f;
  f.ports.quota.perAccount = 1;
  f.setNow(f.now() + 3_600_000);
  await restarted.recover();
  assert.equal(f.sent.length, 3);
  // Eight earlier attempts, none of them a revert under this configuration.
  const second = await f.repository.get(id);
  await f.repository.save(second, {
    videoPost: {
      ...second.videoPost!,
      hideHistory: Array.from({ length: 8 }, () => ({
        operation: hide,
        reason: "publisher_changed" as const,
      })),
    },
  });
  await f.mineReverted(f.sent[2]!);
  await assert.rejects(f.queue("place_before_ninth"), /media_capacity_full/);
  f.setNow(f.now() + 3_600_000);
  await restarted.recover();
  await restarted.recover();
  assert.equal(f.sent.length, 3);
  await f.withdrawn("place_after_ninth");
  f.setNow(f.now() + 24 * 3_600_000);
  await restarted.recover();
  assert.equal(f.sent.length, 4);
  f.mineSucceeded();
  await restarted.recover();
  await restarted.recover();
  assert.equal((await f.repository.get(id)).erasePending, false);
});

test("a reverted hide settles in grant one and retries at a fresh nonce under renewed grant two", async (t) => {
  const f = await revertedHideFixture(t, "reverted_hide_grant_renewal");
  const { id, journal, hide, raw, restarted } = f;
  const prior = f.owner.grant;
  const priorPeriod = `${prior.validFrom}-${prior.expiresAt}`;
  f.ports.quota.perAccount = 1;
  assert.deepEqual(await feeRows(f.posting, hide.operation_id + ":fee"), [
    { period: priorPeriod, status: "reserved", actual: null },
  ]);
  assert.deepEqual(await heldFees(f.posting), [hide.operation_id + ":fee"]);
  await assert.rejects(
    f.queue("quota_blocked_before_grant_two"),
    /media_capacity_full/,
  );

  // Renew into grant two before settling the reverted hide from grant one.
  const next = {
    ...prior,
    validFrom: prior.expiresAt + 60,
    expiresAt: prior.expiresAt + 3600,
  };
  next.sha256 = ownerGrantDigest(next);
  const nextPeriod = `${next.validFrom}-${next.expiresAt}`;
  f.posting.ownerGrant = validateOwnerGrant(next);
  f.posting.bounds = { ...f.posting.bounds, expiresAt: next.expiresAt };
  t.mock.timers.enable({ apis: ["Date"], now: next.validFrom * 1000 });
  f.setNow(Math.max(f.now() + 3_600_000, next.validFrom * 1000));
  await claimOwnerWindow(f.posting.db, next);

  await restarted.recover();
  await f.service.recover();
  const pendingRetry = await f.repository.get(id);
  assert.equal(pendingRetry.erasePending, true);
  assert.ok(!pendingRetry.videoPost?.removed);
  const retryHide = pendingRetry.videoPost!.hide!;
  assert.notEqual(retryHide.operation_id, hide.operation_id);
  assert.deepEqual(
    f.sent.map((bytes) => parseTransaction(bytes).nonce),
    [3, 4, 5],
  );
  assert.equal(parseTransaction(f.sent[2]!).data, parseTransaction(raw).data);
  assert.deepEqual(await feeRows(f.posting, hide.operation_id + ":fee"), [
    { period: priorPeriod, status: "settled", actual: "42001000000" },
  ]);
  assert.deepEqual(await feeRows(f.posting, retryHide.operation_id + ":fee"), [
    { period: nextPeriod, status: "reserved", actual: null },
  ]);
  assert.deepEqual(await heldFees(f.posting), [
    retryHide.operation_id + ":fee",
  ]);
  assert.deepEqual(await f.budget(priorPeriod), {
    reserved: "0",
    spent: String((250000n + 42001n) * 1000000n),
  });

  f.mineSucceeded();
  await restarted.recover();
  await f.service.recover();
  const row = await f.repository.get(id);
  assert.equal(row.erasePending, false);
  assert.equal(row.videoPost?.removed, true);
  assert.equal(row.videoPost.transactionHash, journal.transactionHash);
  assert.equal(row.videoPost.hide!.operation_id, retryHide.operation_id);
  assert.deepEqual(row.videoPost.hideHistory, [
    { operation: hide, reason: "reverted" },
  ]);
  assert.equal(f.sent.length, 3);
  assert.equal(f.posts.broadcasts(), 3);
  assert.deepEqual(
    (await f.logs()).map((e) => [
      e.args.postId,
      e.args.revision,
      e.transactionHash,
    ]),
    [
      [journal.postId, 1n, keccak256(f.sent[0]!)],
      [journal.postId, 2n, keccak256(f.sent[2]!)],
    ],
  );
  assert.deepEqual(await feeRows(f.posting, hide.operation_id + ":fee"), [
    { period: priorPeriod, status: "settled", actual: "42001000000" },
  ]);
  assert.deepEqual(await feeRows(f.posting, retryHide.operation_id + ":fee"), [
    {
      period: nextPeriod,
      status: "settled",
      actual: String(250000n * 1000000n),
    },
  ]);
  assert.deepEqual(await heldFees(f.posting), []);
  assert.deepEqual(await f.budget(priorPeriod), {
    reserved: "0",
    spent: String((250000n + 42001n) * 1000000n),
  });
  assert.deepEqual(await f.budget(nextPeriod), {
    reserved: "0",
    spent: String(250000n * 1000000n),
  });
  await f.queue("quota_released_after_grant_two");
});

test("a confirmed reverted create spends its exact fee once and releases only media capacity", async (t) => {
  const f = await withdrawnCreate(t);
  f.ports.quota.perAccount = 1;
  f.rpc.head = 100n;
  await f.pendingErasure("unconfirmed");
  await assert.rejects(f.queue("await_confirmation"), /media_capacity_full/);
  f.rpc.head++;
  // The node keeps its answer from before the block was closed for ever. While
  // the receipt says no more either, the video waits.
  const early = ("0x" + "f".repeat(64)) as Hex, { receipt } = f.rpc;
  f.rpc.tx = { ...f.rpc.tx, blockHash: early };
  f.rpc.receipt = { ...receipt, blockHash: early };
  await f.pendingErasure("early receipt");
  f.rpc.receipt = receipt;
  await f.restarted.recover();
  const row = await f.repository.get(f.id);
  assert.equal(row.erasePending, false);
  assert.equal(row.videoPost?.removed, true);
  assert.ok(!row.videoPost.hide && !row.videoPost.transactionHash);
  assert.equal(row.videoPost.operation?.prepared_json, f.create.prepared_json);
  assert.equal(f.pins.size, 0);
  assert.deepEqual(await f.fee(), { status: "settled", actual: "42001000000" });

  f.posts.client.getTransactionReceipt = async () => {
    throw Error("offline after confirmation");
  };
  await f.service.recover();
  assert.equal((await f.repository.get(f.id)).erasePending, false);
  assert.deepEqual(
    await f.posting.db
      .prepare(
        "SELECT reserved,spent FROM spending_budgets WHERE asset='post_fee_wei'",
      )
      .first(),
    { reserved: "0", spent: "42001000000" },
  );
  f.posts.client.getTransactionCount = async () => 3;
  await assert.rejects(prepareSong(f), /publication_nonce_conflict/);
  assert.equal(f.posts.broadcasts(), 1);
  await f.queue("after_revert");
});

test("historical signed fee bounds keep a reverted publication held until compatible", async (t) => {
  const f = await withdrawnCreate(t);
  const original = f.posting.bounds;
  for (const reduced of [
    { maximumGas: "359999" },
    { maximumGasPrice: "999999" },
    { maximumTotalFee: "359999999999" },
  ]) {
    f.posting.bounds = { ...original, ...reduced };
    await f.pendingErasure("narrowed " + Object.keys(reduced)[0]);
  }
  f.posting.bounds = original;
  f.rpc.receipt.effectiveGasPrice = 999999n;
  await f.pendingErasure("effective price below legacy signed price");
  f.rpc.receipt.effectiveGasPrice = 1000000n;
  await f.restarted.recover();
  assert.equal((await f.repository.get(f.id)).erasePending, false);
  assert.deepEqual(await f.fee(), { status: "settled", actual: "42001000000" });
  assert.equal(f.posts.broadcasts(), 1);
});

test("withdrawal retains the fee and quota on inconsistent revert evidence", async (t) => {
  const f = await withdrawnCreate(t);
  const { rpc } = f;
  const other = hashJson("other transaction");
  const original = { ...rpc };
  for (const patch of [
    { transactionHash: other },
    { blockNumber: 0n },
    { blockHash: other },
    { from: f.posting.config.postsContract },
    { to: f.posting.config.publisher },
    { status: "unknown" },
    { logs: [{}] },
    { gasUsed: 0n },
    { gasUsed: 360001n },
    { effectiveGasPrice: 999999n },
    { gasUsed: "42001" },
  ]) {
    rpc.receipt = { ...original.receipt, ...patch } as typeof rpc.receipt;
    await f.pendingErasure("receipt " + Object.keys(patch)[0]);
  }
  rpc.receipt = original.receipt;
  for (const patch of [
    { hash: other },
    { blockHash: other },
    { blockHash: "0x" + "f".repeat(64), blockNumber: 1n },
    { nonce: 4 },
    { input: "0x" },
    { chainId: 1 },
    { value: 1n },
  ]) {
    rpc.tx = { ...original.tx, ...patch } as typeof rpc.tx;
    await f.pendingErasure("transaction " + Object.keys(patch)[0]);
  }
  rpc.tx = original.tx;
  rpc.block = { ...original.block, hash: other };
  await f.pendingErasure("reorg");
  rpc.block = { ...original.block, transactions: [other] };
  await f.pendingErasure("other occupant");
  rpc.block = original.block;
  const current = f.posting.currentConfiguration;
  f.posting.currentConfiguration = async () => ({
    ...f.posting.config,
    configurationRevision: f.posting.config.configurationRevision + 1,
  });
  await f.pendingErasure("changed authority");
  f.posting.currentConfiguration = current;
  const grant = f.posting.ownerGrant!;
  delete f.posting.ownerGrant;
  await f.pendingErasure("missing grant");
  f.posting.ownerGrant = grant;
  await f.restarted.recover();
  assert.equal((await f.repository.get(f.id)).erasePending, false);
});

test("a different signed intent at the same nonce cannot clear a withdrawn create", async (t) => {
  const f = await withdrawnCreate(t);
  const row = await f.repository.get(f.id);
  const request = JSON.parse(f.create.request_json);
  request.publication.postId = hashJson("other post");
  await f.repository.save(row, {
    videoPost: {
      ...row.videoPost!,
      operation: {
        ...f.create,
        request_json: canonical(request),
        request_hash: hashJson(request),
      },
    },
  });
  await f.pendingErasure("wrong signed intent");
});

test("revert evidence cannot override another permanent nonce owner", async (t) => {
  const f = await withdrawnCreate(t);
  const prefix = "publisher:6343:" + f.posting.config.publisher + ":nonce:3:";
  const changed = await f.posting.db
    .prepare("UPDATE transaction_guards SET guard_id=? WHERE guard_id=?")
    .bind(
      prefix + hashJson("other owner"),
      prefix + f.rpc.receipt.transactionHash,
    )
    .run();
  assert.equal(changed.meta.changes, 1);
  await f.pendingErasure("other nonce owner");
});

test("a mined successful create with a conflicting guard cannot be closed as unsent", async (t) => {
  const f = await setup(t);
  const id = await f.queue("conflicting_guard");
  await f.service.process(id);
  f.posts.mine();
  const [event] = await f.logs();
  const prefix = "publisher:6343:" + f.posting.config.publisher + ":nonce:3:";
  const changed = await f.posting.db
    .prepare("UPDATE transaction_guards SET guard_id=? WHERE guard_id=?")
    .bind(prefix + hashJson("other owner"), prefix + event!.transactionHash)
    .run();
  assert.equal(changed.meta.changes, 1);
  await f.service.withdraw(id, actor);
  const row = await f.repository.get(id);
  assert.equal(row.erasePending, true);
  assert.ok(!row.videoPost?.removed && !row.videoPost?.hide);
  assert.deepEqual(await heldFees(f.posting), [
    row.videoPost!.operation!.operation_id + ":fee",
  ]);
  assert.equal(f.posts.broadcasts(), 1);
});

test("a pending create with a conflicting guard cannot be closed as unsent", async (t) => {
  const f = await setup(t);
  const id = await f.queue("pending_conflict");
  await f.service.process(id);
  const create = (await f.repository.get(id)).videoPost!.operation!;
  const hash = JSON.parse(create.prepared_json).replay.transactionHash;
  assert.equal((await f.posts.client.getTransaction({ hash })).hash, hash);
  const prefix = "publisher:6343:" + f.posting.config.publisher + ":nonce:3:";
  const changed = await f.posting.db
    .prepare("UPDATE transaction_guards SET guard_id=? WHERE guard_id=?")
    .bind(prefix + hashJson("other owner"), prefix + hash)
    .run();
  assert.equal(changed.meta.changes, 1);
  await f.service.withdraw(id, actor);
  const row = await f.repository.get(id);
  assert.equal(row.erasePending, true);
  assert.ok(!row.videoPost?.removed && !row.videoPost?.hide);
  assert.deepEqual(await heldFees(f.posting), [create.operation_id + ":fee"]);
  assert.equal(f.posts.broadcasts(), 1);
});

test("withdrawal erases local bytes even when publisher authority is unavailable", async (t) => {
  const f = await setup(t);
  const id = await f.queue("missing_publisher");
  await f.service.process(id);
  const record = await f.repository.get(id);
  assert.ok(await f.media.head(record.renditionKey!));
  const grant = f.posting.ownerGrant;
  delete f.posting.ownerGrant;
  await f.service.withdraw(id, actor);
  assert.equal((await f.repository.get(id)).erasePending, true);
  assert.equal(await f.media.head(record.renditionKey!), null);
  assert.equal(await f.media.head(record.sourceKey!), null);
  assert.equal(
    (await f.http("/api/media/" + id + "/playback", null))?.status,
    410,
  );
  assert.equal(f.posts.broadcasts(), 1);
  f.posting.ownerGrant = grant!;
  f.posts.mine();
  await f.service.recover();
  f.posts.mine();
  await f.service.recover();
  assert.equal((await f.repository.get(id)).erasePending, false);
  assert.deepEqual(
    (await f.logs()).map((e) => e.args.revision),
    [1n, 2n],
  );
});

type VideoOperation =
  import("../packages/community-media/contracts.ts").VideoOperation;
async function feeRows(posting: PostingPorts, reservationId: string) {
  return (
    await posting.db
      .prepare(
        "SELECT period,status,actual FROM spending_reservations WHERE reservation_id=? AND asset='post_fee_wei'",
      )
      .bind(reservationId)
      .all<{ period: string; status: string; actual: string | null }>()
  ).results;
}

function countHiddenPins(f: Awaited<ReturnType<typeof setup>>) {
  const original = f.service.ports.video!.pin;
  let count = 0;
  f.service.ports.video!.pin = async (req) => {
    const body = await req.clone().arrayBuffer();
    const offset = 4 + new DataView(body).getUint32(0);
    const {
      message: { action, scope },
    } = JSON.parse(new TextDecoder().decode(body.slice(4, offset)));
    if (action === "pin" && scope.role === "hidden") count++;
    return original(req);
  };
  return () => count;
}

async function assertRecoveredHide(
  f: Awaited<ReturnType<typeof setup>>,
  opts: {
    id: string;
    oldHide: VideoOperation;
    oldHideRaw: Hex;
    staleNonce: number;
    hiddenPins: () => number;
    period: string;
    expectedOldFeeRows: Array<{
      period: string;
      status: string;
      actual: string | null;
    }>;
    priorSpentWei: bigint;
    quotaRequestId: string;
  },
) {
  const {
    id,
    oldHide,
    oldHideRaw,
    staleNonce,
    hiddenPins,
    period,
    expectedOldFeeRows,
    priorSpentWei,
    quotaRequestId,
  } = opts;
  const restarted = new CommunityMedia(f.service.ports);
  await restarted.recover();
  f.posts.mine();
  await restarted.recover();

  const row = await f.repository.get(id);
  assert.equal(row.erasePending, false);
  assert.equal(row.videoPost?.removed, true);

  const newHide = row.videoPost?.hide;
  assert.ok(newHide);
  assert.notEqual(newHide.operation_id, oldHide.operation_id);
  const newHideRaw = JSON.parse(newHide.prepared_json).replay
    .signedTransaction as Hex;
  assert.equal(parseTransaction(newHideRaw).nonce, staleNonce + 1);

  const oldPub = JSON.parse(oldHide.request_json).publication;
  const newPub = JSON.parse(newHide.request_json).publication;
  assert.equal(newPub.manifestURI, oldPub.manifestURI);
  assert.equal(newPub.manifestSha256, oldPub.manifestSha256);

  const hideEvents = (await f.logs()).filter(
    (e) => e.args.postId === row.videoPost!.postId && e.args.revision === 2n,
  );
  assert.equal(hideEvents.length, 1);
  const hideEvent = hideEvents[0]!;
  assert.equal(hideEvent.args.kind, 1);
  assert.equal(hideEvent.args.revision, 2n);
  assert.equal(hideEvent.args.manifestURI, oldPub.manifestURI);
  assert.equal(hideEvent.args.manifestSha256, oldPub.manifestSha256);
  assert.equal(hideEvent.transactionHash, keccak256(newHideRaw));
  const hideTx = await f.posts.client.getTransaction({
    hash: hideEvent.transactionHash,
  });
  assert.equal(hideTx.nonce, staleNonce + 1);
  assert.equal(
    JSON.parse(new TextDecoder().decode(f.pins.get(hideEvent.args.manifestURI)))
      .visibility,
    "hidden",
  );

  assert.equal(hiddenPins(), 1);
  assert.equal(f.pins.size, 1);
  assert.equal(f.posts.broadcasts(), 3);
  const hideReceipt = await f.posts.client.getTransactionReceipt({
    hash: hideEvent.transactionHash,
  });
  const hideCost = hideReceipt.gasUsed * hideReceipt.effectiveGasPrice;
  assert.deepEqual(
    await feeRows(f.posting, oldHide.operation_id + ":fee"),
    expectedOldFeeRows,
  );
  assert.deepEqual(await feeRows(f.posting, newHide.operation_id + ":fee"), [
    { period, status: "settled", actual: String(hideCost) },
  ]);
  assert.deepEqual(await heldFees(f.posting), []);
  assert.deepEqual(
    await f.posting.db
      .prepare(
        "SELECT reserved,spent FROM spending_budgets WHERE period=? AND asset='post_fee_wei'",
      )
      .bind(period)
      .first(),
    { reserved: "0", spent: String(priorSpentWei + hideCost) },
  );

  const hideHistory = row.videoPost.hideHistory;
  assert.equal(hideHistory?.length, 1);
  const entry = hideHistory![0]!;
  assert.equal(entry.reason, "unsent");
  assert.equal(entry.operation.operation_id, oldHide.operation_id);
  assert.equal(entry.operation.job_id, oldHide.job_id);
  assert.equal(entry.operation.request_json, oldHide.request_json);
  assert.equal(entry.operation.request_hash, oldHide.request_hash);
  assert.equal(entry.operation.prepared_json, oldHide.prepared_json);
  assert.equal(
    JSON.parse(entry.operation.prepared_json).replay.signedTransaction,
    oldHideRaw,
  );

  await f.queue(quotaRequestId);
}

test("hide held before transport via fee refusal recovers at a fresh nonce after Song consumes nonce N and grant renews", async (t) => {
  const f = await setup(t);
  const id = await f.queue("hide_refusal_recovery");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
  assert.equal(f.posts.broadcasts(), 1);

  const hiddenPins = countHiddenPins(f);
  f.ports.quota.perAccount = 1;

  // Hold the initial hide before transport by refusing its owner fee reservation.
  let refuseHideFee = true;
  f.posting.ownerReservationCondition = async () =>
    refuseHideFee
      ? { clause: "0", binds: [], code: "funding_cap_exhausted" }
      : { clause: "1", binds: [], code: "funding_cap_exhausted" };

  await f.service.withdraw(id, actor);
  refuseHideFee = false;
  delete f.posting.ownerReservationCondition;

  const held = await f.repository.get(id);
  assert.equal(held.erasePending, true);
  assert.ok(!held.videoPost?.removed);
  const oldHide = held.videoPost?.hide;
  assert.ok(oldHide);
  const oldHideRaw = JSON.parse(oldHide.prepared_json).replay
    .signedTransaction as Hex;
  const staleNonce = parseTransaction(oldHideRaw).nonce!;
  assert.equal(f.posts.broadcasts(), 1);
  assert.deepEqual(await feeRows(f.posting, oldHide.operation_id + ":fee"), []);
  assert.deepEqual(await heldFees(f.posting), []);
  assert.equal(hiddenPins(), 1);
  await assert.rejects(f.queue("quota_blocked_refusal"), /media_capacity_full/);

  // Another Web2 Song wins and consumes nonce N while the hide is held.
  const song = await prepareSong(f);
  const songRaw = JSON.parse(song.prepared_json!).replay
    .signedTransaction as Hex;
  assert.equal(parseTransaction(songRaw).nonce, staleNonce);
  await assert.rejects(executePosting(song, f.posting), /publication_pending/);
  assert.equal(f.posts.broadcasts(), 2);
  f.posts.mine();
  await executePosting(song, f.posting);
  assert.deepEqual(await heldFees(f.posting), []);

  // Authorization is still unavailable in this window even though there
  // is sufficient fee headroom. Keep the original journal intact.
  f.posting.ownerReservationCondition = async () => ({
    clause: "0",
    binds: [],
    code: "owner_authorization_outside_window",
  });
  await f.service.recover();
  const refused = (await f.repository.get(id)).videoPost!;
  assert.equal(refused.hide?.operation_id, oldHide.operation_id);
  assert.equal(refused.hideHistory?.length ?? 0, 0);
  delete f.posting.ownerReservationCondition;

  // Renew the owner grant into the next window, then recover via restart and two ticks.
  const prior = f.owner.grant;
  const next = {
    ...prior,
    validFrom: prior.expiresAt + 60,
    expiresAt: prior.expiresAt + 3600,
  };
  next.sha256 = ownerGrantDigest(next);
  const nextPeriod = `${next.validFrom}-${next.expiresAt}`;
  f.posting.ownerGrant = validateOwnerGrant(next);
  f.posting.bounds = { ...f.posting.bounds, expiresAt: next.expiresAt };
  t.mock.timers.enable({ apis: ["Date"], now: next.validFrom * 1000 });
  f.setNow(next.validFrom * 1000);
  await claimOwnerWindow(f.posting.db, next);

  await assertRecoveredHide(f, {
    id,
    oldHide,
    oldHideRaw,
    staleNonce,
    hiddenPins,
    period: nextPeriod,
    expectedOldFeeRows: [],
    priorSpentWei: 0n,
    quotaRequestId: "quota_released_refusal",
  });
});

test("hide paused before final claim settles old fee to zero after competing Song wins and recovers at a fresh nonce", async (t) => {
  const f = await setup(t);
  const id = await f.queue("hide_preflight_loss_recovery");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
  assert.equal(f.posts.broadcasts(), 1);

  const [createEvent] = await f.logs();
  const createReceipt = await f.posts.client.getTransactionReceipt({
    hash: createEvent!.transactionHash,
  });
  const createCost = createReceipt.gasUsed * createReceipt.effectiveGasPrice;

  const hiddenPins = countHiddenPins(f);
  f.ports.quota.perAccount = 1;

  // Prepare a competing Song at the same nonce N before the hide reaches final claim.
  const songPorts: PostingPorts = { ...f.posting };
  const song = await prepareSong(f, songPorts);
  const songRaw = JSON.parse(song.prepared_json!).replay
    .signedTransaction as Hex;
  const staleNonce = parseTransaction(songRaw).nonce!;

  let raced = false;
  f.posting.beforeBroadcast = async () => {
    if (raced) return;
    raced = true;
    await assert.rejects(executePosting(song, songPorts), /publication_pending/);
  };

  await f.service.withdraw(id, actor);
  delete f.posting.beforeBroadcast;
  assert.equal(raced, true);

  const stalled = await f.repository.get(id);
  assert.equal(stalled.erasePending, true);
  assert.ok(!stalled.videoPost?.removed);
  const oldHide = stalled.videoPost?.hide;
  assert.ok(oldHide);
  const oldHideRaw = JSON.parse(oldHide.prepared_json).replay
    .signedTransaction as Hex;
  assert.equal(parseTransaction(oldHideRaw).nonce, staleNonce);
  assert.equal(f.posts.broadcasts(), 2);
  assert.equal(hiddenPins(), 1);

  // Prove the old hide's fee reservation settled to zero immediately upon losing the claim.
  const priorPeriod = `${f.owner.grant.validFrom}-${f.owner.grant.expiresAt}`;
  const zeroFeeRow = [{ period: priorPeriod, status: "settled", actual: "0" }];
  assert.deepEqual(
    await feeRows(f.posting, oldHide.operation_id + ":fee"),
    zeroFeeRow,
  );
  await assert.rejects(
    f.queue("quota_blocked_preflight"),
    /media_capacity_full/,
  );

  // Mine and confirm the winning Song so nonce N is consumed on chain.
  f.posts.mine();
  await executePosting(song, songPorts);
  const songReceipt = await f.posts.client.getTransactionReceipt({
    hash: keccak256(songRaw),
  });
  const songCost = songReceipt.gasUsed * songReceipt.effectiveGasPrice;
  assert.deepEqual(await heldFees(f.posting), []);

  // A journal predating the publisher guard cannot use a different
  // winner to prove non-delivery. Restore the actual journal afterwards.
  const prepared = JSON.parse(oldHide.prepared_json);
  delete prepared.payload.nonceGuard;
  const legacy = { ...oldHide, prepared_json: canonical(prepared) };
  await f.repository.save(stalled, {
    videoPost: { ...stalled.videoPost!, hide: legacy },
  });
  await f.service.recover();
  const unresolved = await f.repository.get(id);
  assert.equal(unresolved.erasePending, true);
  assert.deepEqual(unresolved.videoPost?.hide, legacy);
  assert.equal(f.posts.broadcasts(), 2);
  await f.repository.save(unresolved, {
    videoPost: { ...unresolved.videoPost!, hide: oldHide },
  });

  await assertRecoveredHide(f, {
    id,
    oldHide,
    oldHideRaw,
    staleNonce,
    hiddenPins,
    period: priorPeriod,
    expectedOldFeeRows: zeroFeeRow,
    priorSpentWei: createCost + songCost,
    quotaRequestId: "quota_released_preflight",
  });
});

test("nine competing Songs cannot exhaust hide history during a funding hold", async (t) => {
  const f = await setup(t);
  const id = await f.queue("withdrawal_budget_churn");
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  const prior = f.owner.grant;
  const hiddenPins = countHiddenPins(f);
  // The remaining grant covers nine cheaper Songs but no hide at the higher price.
  await reserveOwnerBudget(
    f.posting.db,
    prior,
    "post_fee_wei",
    "other-outstanding:fee",
    hashJson("other outstanding"),
    "85000000000000",
  );
  const client = f.posts.client;
  const lowPrice = client.getGasPrice;
  const highPrice = async () => 20000000n;
  client.getGasPrice = highPrice;
  await f.service.withdraw(id, actor);
  const original = (await f.repository.get(id)).videoPost!.hide!;
  assert.deepEqual(await feeRows(f.posting, original.operation_id + ":fee"), []);
  const historySizes: number[] = [];
  for (let n = 0; n < 9; n++) {
    client.getGasPrice = lowPrice;
    const song = await prepareSong(f, f.posting, "competing song " + n);
    await assert.rejects(executePosting(song, f.posting), /publication_pending/);
    f.posts.mine();
    assert.equal((await reconcilePosting(song, f.posting)).kind, "confirmed");
    client.getGasPrice = highPrice;
    await f.service.recover();
    const held = await f.repository.get(id);
    assert.equal(held.erasePending, true);
    historySizes.push(held.videoPost!.hideHistory?.length ?? 0);
  }
  assert.equal(f.posts.broadcasts(), 10);
  assert.deepEqual(await heldFees(f.posting), ["other-outstanding:fee"]);
  const next = {
    ...prior,
    validFrom: prior.expiresAt + 60,
    expiresAt: prior.expiresAt + 3600,
  };
  next.sha256 = ownerGrantDigest(next);
  f.posting.ownerGrant = validateOwnerGrant(next);
  f.posting.bounds = { ...f.posting.bounds, expiresAt: next.expiresAt };
  t.mock.timers.enable({ apis: ["Date"], now: next.validFrom * 1000 });
  f.setNow(next.validFrom * 1000);
  await claimOwnerWindow(f.posting.db, next);
  client.getGasPrice = lowPrice;
  const restarted = new CommunityMedia(f.service.ports);
  await restarted.recover();
  f.posts.mine();
  await restarted.recover();
  await restarted.recover();
  const row = await f.repository.get(id);
  assert.deepEqual(
    { pending: row.erasePending, historySizes },
    { pending: false, historySizes: Array(9).fill(0) },
  );
  assert.equal(row.videoPost!.removed, true);
  assert.deepEqual(row.videoPost!.hideHistory, [{ operation: original, reason: "unsent" }]);
  assert.equal(hiddenPins(), 1);
  assert.equal(f.posts.broadcasts(), 11);
  assert.deepEqual(
    (await f.logs()).filter((e) => e.args.kind === 1).map((e) => e.args.revision),
    [1n, 2n],
  );
  assert.deepEqual(await heldFees(f.posting), ["other-outstanding:fee"]);
  assert.deepEqual(await feeRows(f.posting, row.videoPost!.hide!.operation_id + ":fee"), [
    { period: next.validFrom + "-" + next.expiresAt, status: "settled", actual: "250000000000" },
  ]);
});

test("withdrawal after a pre-claim create crash leaves the nonce available to a Song", async (t) => {
  const f = await setup(t);
  const id = await f.queue("withdraw_preclaim_create");
  const save = f.repository.save.bind(f.repository);
  let interrupted = false;
  f.repository.save = async (record, changes) => {
    const saved = await save(record, changes);
    const operation = changes.videoPost?.operation;
    if (operation && "retryAt" in operation && typeof operation.retryAt === "number") {
      interrupted = true;
      f.repository.save = save;
      throw Error("create marker committed before nonce claim");
    }
    return saved;
  };
  await f.service.process(id);
  assert.equal(interrupted, true);
  await f.service.withdraw(id, actor);
  const restarted = new CommunityMedia(f.service.ports);
  await restarted.recover();
  await restarted.recover();
  const held = await f.repository.get(id);
  const create = held.videoPost!.operation!;
  assert.equal(held.erasePending, true);
  assert.equal(f.posts.broadcasts(), 0);
  assert.deepEqual(await heldFees(f.posting), [create.operation_id + ":fee"]);

  const song = await prepareSong(f);
  await assert.rejects(executePosting(song, f.posting), /publication_pending/);
  f.posts.mine();
  assert.equal((await reconcilePosting(song, f.posting)).kind, "confirmed");
  await restarted.recover();
  await restarted.recover();
  const closed = await f.repository.get(id);
  assert.equal(closed.erasePending, false);
  assert.equal(closed.videoPost!.removed, true);
  assert.equal(closed.videoPost!.operation?.prepared_json, create.prepared_json);
  assert.equal(closed.videoPost!.hide, undefined);
  assert.equal((await feeRows(f.posting, create.operation_id + ":fee"))[0]?.actual, "0");
  assert.deepEqual(await heldFees(f.posting), []);
  assert.equal(f.posts.broadcasts(), 1);
  assert.deepEqual((await f.logs()).map((event) => event.args.kind), [0]);
});

async function raceWithDance(t: TestContext) {
  const f = await setup(t);
  const { installDanceJournal } = await import(
    "./fixtures/dance-publisher-db.ts"
  );
  await installDanceJournal(f.posting.db);
  const { sendDanceCommand } = await import(
    "../services/dance-publisher-transaction.ts"
  );
  const attempts: Hex[] = [];
  const dance = () =>
    sendDanceCommand({
      db: f.posting.db,
      client: {
        ...f.posts.client,
        async sendRawTransaction({ serializedTransaction }) {
          attempts.push(serializedTransaction);
          throw Error("offline before submission");
        },
      },
      publisher: f.posting.publisher,
      verifier: "0x000000000000000000000000000000000000d202",
      communityId: f.posting.config.communityId,
      data: hashJson("dance"),
    });
  return { f, dance, attempts };
}

test("an unseen Dance send beats a Song after fee reservation and blocks a second post", async (t) => {
  const { f, dance, attempts } = await raceWithDance(t);
  const song = await prepareSong(f);
  await assert.rejects(
    executePosting(song, {
      ...f.posting,
      async beforeBroadcast() {
        await assert.rejects(dance);
        assert.equal(attempts.length, 1);
      },
    }),
    /publication_nonce_conflict/,
  );
  assert.equal(f.posts.broadcasts(), 0);
  assert.deepEqual(await heldFees(f.posting), []);
  await assert.rejects(prepareSong(f), /publication_nonce_conflict/);
  await assert.rejects(dance);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0] === attempts[1]);
});

test("a Song winning while Dance signs prevents its send before either transaction is visible", async (t) => {
  const { f, dance, attempts } = await raceWithDance(t);
  const song = await prepareSong(f);
  const send = f.posts.client.sendRawTransaction;
  f.posts.client.sendRawTransaction = async () => {
    throw Error("offline before submission");
  };
  const sign = f.posting.publisher.signTransaction;
  f.posting.publisher.signTransaction = async (...args) => {
    await assert.rejects(
      executePosting(song, f.posting),
      /publication_pending/,
    );
    return sign(...args);
  };
  await assert.rejects(dance);
  f.posting.publisher.signTransaction = sign;
  assert.equal(attempts.length, 0);
  assert.equal(
    await f.posting.db
      .prepare("SELECT count(*) AS n FROM dance_transaction_attempts")
      .first("n"),
    0,
  );
  await assert.rejects(dance, /publication_nonce_conflict/);
  f.posts.client.sendRawTransaction = send;
  await assert.rejects(executePosting(song, f.posting), /publication_pending/);
  f.posts.mine();
  assert.equal((await reconcilePosting(song, f.posting)).kind, "confirmed");
  await assert.rejects(dance);
  assert.equal(attempts.length, 1);
  assert.equal(parseTransaction(attempts[0]!).nonce, 4);
});

test("a video is stored only once the wallet can pay for its post, and goes on after a refill", async (t) => {
  const f = await setup(t), video = f.service.ports.video!, pin = video.pin, asked: string[] = [];
  const duringPins: (string | undefined)[] = [];
  video.pin = async (request) => {
    const body = await request.clone().arrayBuffer(), end = 4 + new DataView(body).getUint32(0);
    asked.push(JSON.parse(new TextDecoder().decode(body.slice(4, end))).message.action);
    const view = await f.service.status(id, actor);
    duringPins.push(view.error ?? view.steps?.find(step => step.key === "saving")?.state);
    return pin(request);
  };
  let balance = 0n;
  f.posts.client.getBalance = async () => balance;
  const id = await f.queue("empty_wallet");
  for (let sweep = 0; sweep < 3; sweep++) await f.service.process(id);
  const waiting = await f.repository.get(id);
  assert.deepEqual([waiting.state, waiting.error, asked, f.sent.length], ["publishing", "publication_publisher_balance_low", [], 0]);

  balance = 10n ** 16n;
  f.posts.client.sendRawTransaction = new Proxy(f.posts.client.sendRawTransaction, {
    apply(send, self, args) {
      f.sent.push(args[0].serializedTransaction);
      return Reflect.apply(send, self, args);
    },
  });
  // The minute sweep wakes it; nobody presses anything.
  const woken: string[] = [];
  f.service.ports.enqueue = async (each) => { woken.push(each); };
  await f.service.recover();
  assert.deepEqual(woken, [id]);
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
  // The film and its manifest once each, and one post.
  assert.deepEqual(duringPins, ["current", "current"]);
  assert.deepEqual([asked, f.sent.length, (await f.logs()).length], [["pin", "pin"], 1, 1]);
});

test("a video that was stored before the wallet ran empty is not stored again", async (t) => {
  const f = await setup(t), id = await f.queue("stored_before");
  let balance = 10n ** 16n;
  f.posts.client.getBalance = async () => balance;
  const count = f.posts.client.getTransactionCount;
  // Stored, but its post could not be signed yet.
  f.posts.client.getTransactionCount = async () => { throw Error("chain away"); };
  await f.service.process(id);
  assert.equal(f.pins.size, 2);
  f.posts.client.getTransactionCount = count;
  balance = 0n;
  const pin = f.service.ports.video!.pin;
  let asked = 0;
  f.service.ports.video!.pin = async (request) => { asked++; return pin(request); };
  await f.service.process(id);
  assert.deepEqual([asked, f.pins.size, (await f.repository.get(id)).state], [0, 2, "publishing"]);
  balance = 10n ** 16n;
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  assert.deepEqual([(await f.repository.get(id)).state, f.pins.size, (await f.logs()).length], ["ready", 2, 1]);
});

test("a video that new community settings overtook says that it was not posted, and goes up anew", async (t) => {
  const f = await setup(t), id = await f.queue("overtaken"), pin = f.service.ports.video!.pin;
  f.service.ports.video!.pin = async () => { throw Error("provider away"); };
  await f.service.process(id).catch(() => {});
  assert.equal((await f.repository.get(id)).state, "publishing");
  f.service.ports.video!.pin = pin;
  const next = { ...f.posting.config, configurationRevision: f.posting.config.configurationRevision + 1 };
  f.posting.config = next;
  f.posting.currentConfiguration = async () => next;
  await f.service.process(id).catch(() => {});
  const { state, posted } = await f.service.status(id, actor);
  assert.deepEqual([state, posted, f.sent.length, (await f.logs()).length], ["expired", false, 0, 0]);
  // One that arrived waits past its limit. An earlier release ended it there, and
  // such a row makes no such promise.
  const old = await f.queue("arrived_long_ago"), row = await f.repository.get(old);
  f.setNow(row.expiresAt);
  assert.equal((await f.service.status(old, actor)).state, "queued");
  await f.repository.save(row, { state: "expired" });
  assert.deepEqual([(await f.service.status(old, actor)).state, (await f.service.status(old, actor)).posted], ["expired", undefined]);
});

// The owner withdraws a song while the post of a video with it is under way.
// Ways to fail: a post that is paid for is left "In progress" for ever; a second
// one is sent; one that was never sent keeps its fee held; a stop between two
// writes loses the end; the video is shown although its song is gone.
const withdrawSong = (f: Awaited<ReturnType<typeof setup>>) => {
  const { song } = f.service.ports;
  f.service.ports.song = async (...asked) => ({ ...(await song(...asked)), withdrawn: true });
};
const failures = async (f: Awaited<ReturnType<typeof setup>>) =>
  (await f.repository.failedVideos(actor.accountId, 5)).map(({ id, error }) => [id, error]);

test("a signed video whose song is withdrawn before the send fails and frees its fee, also after a stop", async (t) => {
  const f = await setup(t), id = await f.queue("signed_only");
  let held = 0;
  f.posting.beforeBroadcast = async () => {
    held = (await heldFees(f.posting)).length;
    withdrawSong(f);
    delete f.posting.beforeBroadcast;
  };
  // The process stops after the fee was settled and before the end is saved.
  const save = f.repository.save.bind(f.repository);
  let stopped = false;
  f.repository.save = async (record, changes, fence) => {
    if (!stopped && changes.state === "failed") {
      stopped = true;
      throw Error("stopped");
    }
    return save(record, changes, fence);
  };
  await f.service.process(id);
  assert.deepEqual([held, stopped, (await f.repository.get(id)).state], [1, true, "publishing"]);
  await new CommunityMedia(f.service.ports).process(id);
  assert.deepEqual(await failures(f), [[id, "song_withdrawn"]]);
  assert.equal((await f.service.status(id, actor)).canRetry, false);
  assert.deepEqual([f.posts.broadcasts(), await heldFees(f.posting)], [0, []]);
  // Its nonce is free, and the member can still take it away.
  const song = await prepareSong(f);
  await assert.rejects(executePosting(song, f.posting), /publication_pending/);
  assert.equal(f.posts.broadcasts(), 1);
  await f.service.withdraw(id, actor);
  assert.equal((await f.repository.get(id)).erasePending, false);
});

for (const stop of ["after the send", "just before the send"] as const)
  test(`a video whose song is withdrawn after a stop ${stop} is confirmed once and shown to nobody`, async (t) => {
    const f = await setup(t), id = await f.queue("sent_already");
    if (stop === "just before the send") {
      const save = f.repository.save.bind(f.repository);
      f.repository.save = async (record, changes, fence) => {
        const saved = await save(record, changes, fence);
        const create = changes.videoPost?.operation as { retryAt?: number | null } | undefined;
        if (typeof create?.retryAt === "number") {
          f.repository.save = save;
          throw Error("stopped once the send was noted");
        }
        return saved;
      };
    }
    await f.service.process(id);
    assert.equal(f.posts.broadcasts(), stop === "after the send" ? 1 : 0);
    withdrawSong(f);
    const restarted = new CommunityMedia(f.service.ports);
    await restarted.process(id);
    assert.equal((await f.repository.get(id)).state, "publishing");
    if (stop === "just before the send") {
      // It may be out, so the same bytes go once more when their time is over.
      f.setNow(f.now() + 120_001);
      await restarted.process(id);
    }
    f.posts.mine();
    await restarted.process(id);
    const row = await f.repository.get(id);
    assert.equal(row.state, "ready");
    assert.ok(row.videoPost?.transactionHash);
    assert.deepEqual([f.posts.broadcasts(), (await f.logs()).length], [1, 1]);
    assert.deepEqual([await heldFees(f.posting), await failures(f)], [[], []]);
    assert.deepEqual((await f.service.feed()).items, []);
    assert.equal((await f.http(`/api/media/${id}/playback`, null))?.status, 410);
  });

// The owner blocks an account while the post of its video is under way.
// Ways to fail: a send that was lost is never repeated, and its nonce holds up
// every post of the community; a second post is signed; the video is shown during
// the block or not after it; an unsent one keeps its place or its fee; a routine
// whose registration has a nonce is left in the middle.
test("a lost send is repeated although its author was blocked, and the next post goes out", async (t) => {
  const f = await setup(t), id = await f.queue("blocked_after_send");
  const send = f.posts.client.sendRawTransaction;
  f.posts.client.sendRawTransaction = async (input) => {
    f.sent.push(input.serializedTransaction);
    if (f.sent.length === 1) throw Error("offline transport unavailable");
    return send(input);
  };
  await f.service.process(id);
  assert.deepEqual([f.sent.length, f.posts.broadcasts()], [1, 0]);
  f.deactivate();
  const restarted = new CommunityMedia(f.service.ports);
  await restarted.process(id);
  assert.equal((await f.repository.get(id)).state, "publishing");
  // Its nonce is taken, so nobody else can post until it is through.
  await assert.rejects(prepareSong(f), /publication_nonce_conflict/);
  f.setNow(f.now() + 120_001);
  await restarted.process(id);
  f.posts.mine();
  await restarted.process(id);
  assert.equal((await f.repository.get(id)).state, "ready");
  assert.deepEqual([f.sent.length, f.sent[0] === f.sent[1], (await f.logs()).length], [2, true, 1]);
  assert.deepEqual((await f.service.feed()).items, []);
  assert.equal((await f.http(`/api/media/${id}/playback`, null))?.status, 410);
  await assert.rejects(executePosting(await prepareSong(f), f.posting), /publication_pending/);
  assert.equal(f.posts.broadcasts(), 2);
  f.service.ports.active = async () => true;
  assert.deepEqual((await f.service.feed()).items.map((item) => item.id), [id]);
});

test("an unsent video of a blocked author gives its place back and can be sent again after the block", async (t) => {
  const f = await setup(t), getBalance = f.posts.client.getBalance;
  f.posts.client.getBalance = async () => 0n;
  const id = await f.queue("blocked_before_send");
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).state, "publishing");
  f.deactivate();
  await f.service.process(id);
  assert.deepEqual(await failures(f), [[id, "media_account_inactive"]]);
  f.service.ports.active = async () => true;
  f.posts.client.getBalance = getBalance;
  f.ports.quota.perCommunity = 1;
  const other = await f.queue("takes_the_place");
  const post = async (video: string) => {
    await f.service.process(video);
    f.posts.mine();
    await f.service.process(video);
    assert.equal((await f.repository.get(video)).state, "ready");
  };
  await post(other);
  assert.equal((await f.service.status(id, actor)).canRetry, true);
  // A dance that a review released has no upload, and retry would refuse it.
  const released = { ...(await f.repository.get(id)), sourceKey: undefined };
  assert.equal(f.service.statusOf(released).canRetry, false);
  await f.service.retry(id, actor);
  await post(id);
  assert.equal((await f.logs()).length, 2);
});

test("a signed video whose author is blocked before the send fails and frees its fee and nonce", async (t) => {
  const f = await setup(t), id = await f.queue("blocked_when_signed");
  let held = 0;
  f.posting.beforeBroadcast = async () => {
    held = (await heldFees(f.posting)).length;
    f.deactivate();
    delete f.posting.beforeBroadcast;
  };
  await f.service.process(id);
  assert.deepEqual(await failures(f), [[id, "media_account_inactive"]]);
  assert.deepEqual([held, f.posts.broadcasts(), await heldFees(f.posting)], [1, 0, []]);
  await assert.rejects(executePosting(await prepareSong(f), f.posting), /publication_pending/);
  assert.equal(f.posts.broadcasts(), 1);
});

test("a posted routine is registered to the end although its author was blocked", async (t) => {
  const f = await setup(t);
  let asked = 0;
  f.service.ports.onRoutineReady = async () => {
    if (++asked === 1) throw Error("the registration was sent and its reply lost");
  };
  const { id } = await f.reserve({
    requestId: "blocked_routine",
    purpose: "public-feed",
    publicConsent: true,
    publicationConsent: "pirate.public-video/1",
    danceIntent: "new_choreography",
  });
  await f.service.upload(id, actor, f.source);
  await f.service.process(id);
  f.posts.mine();
  await f.service.process(id);
  assert.deepEqual([asked, (await f.repository.get(id)).videoPost?.routinePending], [1, true]);
  f.deactivate();
  await f.service.process(id);
  assert.deepEqual([asked, (await f.repository.get(id)).videoPost?.routinePending], [2, false]);
});

for (const gone of [false, true])
  test(`a video whose post the chain refused fails and pays only its fee${gone ? ", also when its song is withdrawn" : ""}`, async (t) => {
    const f = await withdrawnCreate(t, false);
    if (gone) withdrawSong(f);
    await f.restarted.process(f.id);
    assert.deepEqual(await failures(f), [[f.id, "publication_reverted"]]);
    assert.deepEqual(await f.fee(), { status: "settled", actual: "42001000000" });
    assert.equal((await f.service.status(f.id, actor)).canRetry, false);
    assert.equal(f.posts.broadcasts(), 1);
    await f.service.withdraw(f.id, actor);
    assert.equal((await f.repository.get(f.id)).erasePending, false);
  });
