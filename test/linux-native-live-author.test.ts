// An injected author can hide a missing native connection. An alias can
// instead send writes to playback. Check each worker through the rendered
// graph with simulated rights, without injecting either application handle.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hashJson } from "../packages/community/common.ts";
import { nativeServe, piece } from "./fixtures/linux-native-live-author.ts";

const plain = { reader: false, author: false, identity: false, node: false, token: false };

test("ordinary paid serve retains its direct settings and no private handles", async t => {
  const { ask } = await nativeServe(t, false);
  assert.deepEqual(await ask("application"), { ...plain, node: true, token: true });
  for (const service of ["queue", "scheduler"] as const) assert.deepEqual(await ask(service), plain);
});

test("primary paid serve separates playback and author access", { timeout: 30_000 }, async t => {
  const { ask, reads, identity, reader, writes, lose } = await nativeServe(t, true);
  const bindings = await ask("application");
  t.diagnostic(JSON.stringify(bindings));

  await t.test("only the application receives private connections and no direct node access", async () => {
    for (const service of ["queue", "scheduler"] as const) assert.deepEqual(await ask(service), plain);
    const { author, ...other } = bindings;
    assert.deepEqual(other, { reader: true, identity: true, node: false, token: false });
  });

  await t.test("the supervised reader serves a whole piece and refuses a write", async () => {
    const proof = { lifetime: hashJson(identity), reader: hashJson(reader) };
    const end = Date.now() + 5000;
    let head = await ask("application", "/reader");
    while (head.status === 503 && Date.now() < end) {
      await delay(50);
      head = await ask("application", "/reader");
    }
    assert.deepEqual(head, { status: 204, body: "", ...proof });
    assert.deepEqual(await ask("application", "/piece"), { status: 200, body: piece, ...proof });
    assert.equal((await ask("application", "/write")).status, 405);
    const path = "/bzz/" + "c".repeat(64) + "/";
    assert.deepEqual(reads, [path, path]);
  });

  await t.test("the primary application reaches a distinct author for this boot", async () => {
    assert.equal(bindings.author, true, "missing native COMMUNITY_LIVE_AUTHOR_SERVICE");
    const answered = async () => {
      const end = Date.now() + 5000;
      let reply = await ask("application", "/author");
      while (reply.status === 503 && Date.now() < end) {
        await delay(50);
        reply = await ask("application", "/author");
      }
      return reply;
    };
    const reply = await answered();
    assert.equal(reply.status, 204);
    assert.equal(reply.lifetime, hashJson({ ...identity, role: "author" }));
    assert.equal(reply.reader, null);
    for (const path of ["/author-header", "/author-bad"]) {
      const bad = await ask("application", path);
      assert.equal(bad.lifetime, null);
      assert(Number(bad.status) >= 400);
    }
    assert.deepEqual(writes, []);
    const sent = await ask("application", "/author-write");
    assert.equal(sent.lifetime, reply.lifetime);
    assert.equal(sent.status, 200);
    assert.deepEqual(JSON.parse(String(sent.body)), { schema: "pirate.bee-proxy-bindings-check/1", writable: true });
    assert.deepEqual(await ask("application", "/author-refusal"), { status: 503, lifetime: reply.lifetime });
    lose();
    const lost = await ask("application", "/author-lost");
    assert.equal(lost.lifetime, null);
    assert.equal(lost.status, 503);
    // The lost write is never repeated here, and the next request is served.
    assert.deepEqual(await answered(), reply);
    assert.deepEqual(writes, ["/pirate-writer/bindings-check", "soc", "soc"]);
  });
});
