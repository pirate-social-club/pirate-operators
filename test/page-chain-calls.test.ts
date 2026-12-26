// How often each request behind a page asks the chain, over the real installed
// routes and a local chain. Every ceiling is what the request needs, so one more
// call fails here. Ways to go wrong that this guards: a request that proves twice
// what the chain said at one safe block; one that keeps using it at a new block,
// or at another block of the same height, after the configuration changed, or once
// that block is too old; a request that posts on what was kept for showing; the
// publishing service's refusal kept, or its good answer kept too long; a page
// whose requests at the same moment each make the whole proof; and an answer that
// does not say how long the server took, leaves chain calls out, or says more
// than names and numbers.
import assert from "node:assert/strict";
import test from "node:test";
import { createPublicResults } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";

const TIMING = /^total;dur=[\d.]+(?:, [a-zA-Z][a-zA-Z0-9_]*;dur=[\d.]+;desc="\d+ (?:calls|rounds)")*$/;

test("the chain calls of each request that a page makes", { timeout: 300_000 }, async (t) => {
  const { f, ids, owner } = await publishedClips(2);
  const realNow = Date.now;
  t.after(async () => {
    Date.now = realNow;
    await f.close();
  });
  const { env, db } = f.application,
    controller = await f.login("controller"),
    other = await f.login("other"),
    { post_id: song } = (await db.prepare("SELECT post_id FROM media_submissions LIMIT 1").first<{ post_id: string }>())!;
  let now = realNow(),
    refreshes: Promise<unknown>[] = [];
  // Its own clock, so that what is kept for a while ends when the test says so.
  const restart = () => { env.PUBLIC_RESULTS = createPublicResults(() => now); };
  restart();
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  // A removal the schedule has not finished: the operator is told, and only then
  // do the notifications ask who the operator is.
  await db
    .prepare("UPDATE community_media SET state='withdrawn',body=json_set(body,'$.state','withdrawn','$.removedAt',?,'$.erasePending',json('true')) WHERE id=?")
    .bind(realNow() - 3_600_000, ids[0]!)
    .run();

  const count = async (work: () => Promise<Response>) => {
      const start = f.chain.rpcMethods.length,
        health = f.healthRequests.length,
        response = await work(),
        text = await response.text();
      await Promise.allSettled(refreshes);
      refreshes = [];
      const methods = f.chain.rpcMethods.slice(start),
        timing = response.headers.get("server-timing") ?? "";
      return {
        status: response.status,
        text,
        calls: methods.length,
        receipts: methods.filter((method) => method === "eth_getTransactionReceipt").length,
        health: f.healthRequests.length - health,
        timing,
        told: Number(/\bchain;dur=[\d.]+;desc="(\d+) calls"/.exec(timing)?.[1] ?? 0),
      };
    },
    get = (path: string, cookie = owner.cookie) => count(() => f.application.fetch(path, { headers: { cookie } })),
    newBlock = () => f.chain.rpc("anvil_mine", ["0x1", "0x0"]);

  // The chain made a block every second until here, and one between two requests
  // is rightly proved from the start. Now only this test makes blocks.
  await f.chain.rpc("evm_setAutomine", [true]);
  // What one complete proof costs here, by a request that keeps nothing.
  await newBlock();
  const complete = await get("/.well-known/pirate-community.json");
  assert.equal(complete.status, 200, complete.text);
  assert.ok(complete.receipts > 0);

  const table: Record<string, { "new block": number; "same block": number }> = {};
  await t.test("at a new block a request proves everything once, and at the same block it only looks for a new one", async () => {
    const ceilings: Record<string, readonly [number, number]> = {
      "/api/capabilities": [25, 4],
      "/api/notifications": [21, 2],
      "/api/session": [25, 4],
      "/api/public/community": [0, 0],
    };
    // The public page stands on its own kept answer, as when the site is in use.
    assert.equal((await get("/api/public/community", "")).status, 200);
    for (const [path, [fresh]] of Object.entries(ceilings)) {
      const cookie = path === "/api/notifications" ? controller.cookie : owner.cookie;
      // The configuration that members read on ends, not the public answer.
      env.PUBLIC_RESULTS!.drop(`authority:${f.application.configuration().communityId}`);
      await newBlock();
      const first = await get(path, cookie);
      env.PUBLIC_RESULTS!.drop(`authority:${f.application.configuration().communityId}`);
      const second = await get(path, cookie);
      table[path] = { "new block": first.calls, "same block": second.calls };
      for (const answer of [first, second]) {
        assert.equal(answer.status, 200, `${path} ${answer.text}`);
        assert.match(answer.timing, TIMING, path);
        assert.equal(answer.told, answer.calls, `${path} ${answer.timing}`);
      }
      // The time left for a sign-in runs down between two readings; all else stays.
      const still = (text: string) => text.replace(/"expiresInMs":\d+/, '"expiresInMs":0');
      assert.equal(still(second.text), still(first.text), path);
      if (fresh) assert.ok(first.receipts > 0, path);
      assert.equal(second.receipts, 0, path);
      if (fresh) assert.ok(second.calls >= 2, `${path} looks for the chain and its safe block`);
      t.diagnostic(`${path}: ${first.calls} at a new block, ${second.calls} at the same one`);
    }
    for (const [path, [fresh, same]] of Object.entries(ceilings)) {
      assert.ok(table[path]!["new block"] <= fresh, `${path}: ${JSON.stringify(table)}`);
      assert.ok(table[path]!["same block"] <= same, `${path}: ${JSON.stringify(table)}`);
    }
    assert.match((await get("/api/notifications", controller.cookie)).text, /removal_unfinished/);
    assert.doesNotMatch((await get("/api/notifications", other.cookie)).text, /removal_unfinished/);
  });

  await t.test("requests at the same moment share the proof of a new block", async () => {
    await newBlock();
    f.chain.delayReplies(60);
    const start = f.chain.rpcMethods.length,
      answers = await Promise.all(Array.from({ length: 4 }, () =>
        f.application.fetch("/api/capabilities", { headers: { cookie: owner.cookie } })));
    f.chain.delayReplies(0);
    for (const answer of answers) assert.equal(answer.status, 200);
    assert.equal(
      f.chain.rpcMethods.slice(start).filter((method) => method === "eth_getTransactionReceipt").length,
      complete.receipts,
    );
  });

  await t.test("a post stands on nothing that was kept for showing", async () => {
    await get("/api/capabilities");
    const answer = await count(() => f.reserve(owner));
    assert.ok(answer.receipts >= complete.receipts, `${answer.status} ${answer.text}`);
    assert.ok(answer.health >= 1, "it asks the publishing service itself");
  });

  const uploads = async () => {
    const { text, status, health } = await get("/api/capabilities");
    assert.equal(status, 200, text);
    return { upload: (JSON.parse(text) as { upload: boolean }).upload, health };
  };
  await t.test("one good answer of the publishing service serves 15 s, and a refusal nobody else", async () => {
    now += 16_000;
    assert.deepEqual(await uploads(), { upload: true, health: 1 });
    assert.deepEqual(await uploads(), { upload: true, health: 0 });
    await f.changeOwnerProof("admission");
    const refused = await count(() => f.reserve(owner));
    assert.notEqual(refused.status, 200, "a post is refused at once");
    assert.ok(refused.health >= 1);
    // So is the setup's question, which decides about an activation or upgrade.
    const setup = await count(() => f.application.fetch("/api/capabilities", { headers: { "X-Pirate-Setup-Nonce": "a".repeat(64) } }));
    assert.deepEqual([(JSON.parse(setup.text) as { upload: boolean }).upload, setup.health], [false, 1]);
    assert.ok(setup.receipts >= complete.receipts, "on a proof of its own");
    now += 16_000;
    assert.deepEqual(await uploads(), { upload: false, health: 1 });
    assert.deepEqual(await uploads(), { upload: false, health: 1 });
    // The other proofs of the owner: refused at once, at the very same block.
    for (const change of ["domain", "window", "owner"] as const) {
      await f.changeOwnerProof(change);
      assert.equal((await uploads()).upload, false, change);
    }
    await f.changeOwnerProof("policy");
    assert.equal((await uploads()).upload, false);
  });

  await t.test("another block of the same height is proved from the start", async () => {
    const before = await f.chain.rpc("evm_snapshot", []),
      safe = async () => (await f.chain.rpc("eth_getBlockByNumber", ["safe", false])) as { number: string; hash: string };
    await f.chain.rpc("anvil_mine", ["0x40", "0x0"]);
    const old = await safe();
    assert.ok((await get("/api/capabilities")).receipts > 0);
    assert.equal((await get("/api/capabilities")).receipts, 0);
    await f.chain.rpc("evm_revert", [before as string]);
    // On a still chain the same blocks would come again.
    await f.chain.rpc("anvil_setCoinbase", ["0x00000000000000000000000000000000000000aa"]);
    await f.chain.rpc("anvil_mine", ["0x40", "0x0"]);
    const now = await safe();
    assert.equal(now.number, old.number);
    assert.notEqual(now.hash, old.hash);
    assert.ok((await get("/api/capabilities")).receipts > 0);
  });

  await t.test("the age of a block that is already proved is judged every time", async () => {
    assert.equal((await get("/api/capabilities")).status, 200);
    Date.now = () => realNow() + 601_000;
    const late = await get("/api/notifications", controller.cookie),
      member = await get("/api/notifications", other.cookie),
      page = await get("/api/capabilities");
    Date.now = realNow;
    // The bell alone goes by the last known owner, who must hear of such trouble.
    assert.match(late.text, /removal_unfinished/);
    assert.doesNotMatch(member.text, /removal_unfinished/);
    assert.notEqual((JSON.parse(page.text) as { upload?: boolean }).upload, true);
  });

  await t.test("a changed configuration is seen by the next request", async () => {
    assert.match((await get("/api/notifications", controller.cookie)).text, /removal_unfinished/);
    await f.chain.transferController(web2Other);
    assert.doesNotMatch((await get("/api/notifications", controller.cookie)).text, /removal_unfinished/);
    assert.match((await get("/api/notifications", other.cookie)).text, /removal_unfinished/);
  });

  await t.test("the practice routes say how long the server took, in names and numbers alone", async () => {
    const answers = {
      dance: await get("/api/dance/catalogue"),
      song: await get(`/api/media/songs/${song}`),
      preflight: await count(() => owner.write(`/api/media/songs/${song}/preflight`, "POST", "{}", { "content-type": "application/json" })),
      study: await get(`/api/study/song?postId=${song}`),
      rewards: await get("/api/rewards/offers"),
    };
    for (const [name, answer] of Object.entries(answers)) {
      assert.match(answer.timing, TIMING, `${name} ${answer.status} ${answer.text}`);
      assert.equal(answer.told, answer.calls, `${name} ${answer.timing}`);
    }
  });
});
