// What a member's page asks before it is usable, over the real installed routes
// and a local chain, on a fake clock for the reuse only. Guarded here: a reading
// request that proves the configuration again, one that stands on a proof older
// than 90 s, on one the chain has replaced or on another account, and a request
// that writes, or says who may post, and yet stands on a kept proof.
import assert from "node:assert/strict";
import test from "node:test";
import { createPublicResults } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Other, web2Owner } from "./fixtures/web2-first-song-chain.ts";

test("members read on a configuration proved a moment ago, and write only on a new proof", { timeout: 300_000 }, async (t) => {
  const { f, owner } = await publishedClips(1);
  t.after(f.close);
  const { env, db, deployment } = f.application,
    member = await f.login("other"),
    controller = await f.login("controller"),
    { post_id: song } = (await db.prepare("SELECT post_id FROM media_submissions LIMIT 1").first<{ post_id: string }>())!,
    reads = ["/api/session", `/api/media/songs/${song}`];
  let now = Date.now(),
    refreshes: Promise<unknown>[] = [];
  /** Each proof of the configuration asks for a safe block and for the receipts
   * of its events. By itself, the owner's signature here asks only for the
   * first, and a song's post only for the second. */
  const ask = async (path: string, init: RequestInit = {}) => {
      const start = f.chain.rpcMethods.length,
        tags = f.chain.blockTags.length,
        response = await f.application.fetch(path, init),
        text = await response.text();
      return {
        status: response.status,
        text,
        proofs: Math.min(
          f.chain.rpcMethods.slice(start).filter((method) => method === "eth_getTransactionReceipt").length,
          f.chain.blockTags.slice(tags).filter((tag) => tag === "safe").length,
        ),
      };
    },
    read = (path: string, cookie = owner.cookie) => ask(path, { headers: { cookie } }),
    warm = async () => {
      assert.equal((await ask("/api/feed")).status, 200);
      await Promise.all(refreshes);
      refreshes = [];
    };

  // The time left for a sign-in runs down between two readings; all else stays.
  const still = (text: string) => text.replace(/"expiresInMs":\d+/, '"expiresInMs":0');
  const plain = new Map<string, string>();
  for (const path of reads) {
    const answer = await read(path);
    assert.equal(answer.status, 200, `${path} ${answer.text}`);
    assert.ok(answer.proofs > 0, `${path} proves without the store`);
    plain.set(path, answer.text);
  }
  env.PUBLIC_RESULTS = createPublicResults(() => now);
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };

  await t.test("the check of the public page serves them, with the same answers", async () => {
    await warm();
    for (const path of reads) {
      const answer = await read(path);
      assert.deepEqual([answer.status, still(answer.text), answer.proofs], [200, still(plain.get(path)!), 0], path);
    }
  });

  await t.test("who asks is read every time", async () => {
    const [mine, other, nobody] = [await read("/api/session"), await read("/api/session", member.cookie), await ask("/api/session")],
      address = ({ text }: { text: string }) => (JSON.parse(text) as { mossAddress?: string }).mossAddress;
    assert.notEqual(address(mine), address(other));
    assert.equal(nobody.status, 401);
  });

  await t.test("a request that writes proves it again", async () => {
    const answer = await ask("/api/auth/challenge", {
      method: "POST",
      headers: { origin: deployment.origin, "content-type": "application/json" },
      body: JSON.stringify({ address: web2Owner.address }),
    });
    assert.equal(answer.status, 200, answer.text);
    assert.ok(answer.proofs > 0);
  });

  await t.test("what says whether a member may post proves it again", async () => {
    await warm();
    // At the very same block only the question for a new one is left. That is
    // counted in page-chain-calls.test.ts.
    await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
    const answer = await read("/api/capabilities");
    assert.equal(answer.status, 200, answer.text);
    assert.ok(answer.proofs > 0);
  });

  await t.test("a kept proof ends after 90 s", async () => {
    await warm();
    now += 91_000;
    await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
    assert.ok((await read("/api/session")).proofs > 0);
    assert.equal((await read("/api/session")).proofs, 0, "that one is kept again");
  });

  await t.test("a new configuration is taken over by the next proof of any request", async () => {
    const operator = async (cookie: string) => {
      const { proofs, text } = await read("/api/session", cookie);
      return [proofs, (JSON.parse(text) as { operator?: true }).operator];
    };
    await warm();
    assert.deepEqual([await operator(controller.cookie), await operator(member.cookie)], [[0, true], [0, undefined]]);
    await f.chain.transferController(web2Other);
    now += 20_000;
    await warm();
    assert.deepEqual([await operator(controller.cookie), await operator(member.cookie)], [[0, undefined], [0, true]]);
  });
});
