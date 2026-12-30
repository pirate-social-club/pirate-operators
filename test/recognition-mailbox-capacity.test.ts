import assert from "node:assert/strict";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { runRecognitionCollector } from "../services/community-recognition-collector.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { sealSong, song } from "./fixtures/recognition-songs.ts";

test("pending cancellations leave three collectors room for two songs and a status read",
  { timeout: 60_000 }, async t => {
    const first = await song(t, { named: true });
    const second = await sealSong(first.host, true);
    let reads = 0;
    const worker = await workerMailbox(t, { ...first.service, collectorConfiguration(id) {
      reads++;
      return first.service.collectorConfiguration(id);
    } }, first);
    const cancel = "/cancel/" + hashJson(await worker.signAudio());
    const proof = await worker.proof(cancel);
    const spent = await worker.proof(cancel);
    const mismatched = { ...spent, "x-wait-ms": "1000" };
    assert.equal((await worker.raw(cancel, mismatched)).status, 403);
    for (let i = 2; i < 8; i++) {
      const pending = await worker.raw("/challenge/cancel/" + hashJson(await worker.signAudio()), {});
      assert.equal(pending.status, 200);
      await pending.json();
    }
    const challenge = () => worker.raw("/challenge" + cancel, {});
    assert.equal((await challenge()).status, 429);
    await worker.reopen();
    assert.equal((await challenge()).status, 429);
    // A restart cannot reset a nonce's budget. A separate proof for the
    // same operation stays usable after one failed check.
    assert.equal((await worker.raw(cancel, mismatched)).status, 403);
    assert.equal((await worker.raw(cancel, mismatched)).status, 403);
    assert.equal((await worker.raw(cancel, spent)).status, 403);
    assert.equal((await worker.raw(cancel, { ...proof, "x-wait-ms": "1000" })).status, 403);
    assert.equal(reads, 0);
    assert.equal((await worker.raw(cancel, proof)).status, 204);
    assert.equal((await worker.raw(cancel, proof)).status, 403);
    assert.equal(reads, 1);
    const replacement = await challenge();
    assert.equal(replacement.status, 200);
    await replacement.json();
    assert.equal((await challenge()).status, 429);

    const stop = new AbortController();
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const uploads = new Set<string>();
    const site = runRecognitionCollector(first.host.ports.catalog!, worker.selection, async request => {
      const [, , , , verb, id] = new URL(request.url).pathname.split("/");
      if (verb === "upload") {
        uploads.add(id);
        if (uploads.size === 2) held.resolve();
        await release.promise;
        request.signal.throwIfAborted();
      }
      return worker.send(request);
    }, stop.signal);
    const exited = site.then(() => assert.fail("collector stopped before delivery"));
    const audio = Promise.all([
      worker.client.audio(first.intent, stop.signal), worker.client.audio(second.intent, stop.signal),
    ]);
    try {
      await Promise.race([held.promise, exited, audio.then(() => assert.fail("uploads were not held"))]);
      const result = await Promise.race([worker.client.read(first.jobId), exited]);
      assert.deepEqual(result.intent, first.intent);
      assert.equal((await challenge()).status, 429);
      release.resolve();
      assert.deepEqual(await Promise.race([audio, exited]), [first.audio, second.audio]);
      assert.equal(first.offline.mock.callCount(), 0);
      t.diagnostic(JSON.stringify({ pendingCancellations: 8, uploads: uploads.size, reads }));
    } finally {
      release.resolve();
      stop.abort();
      await site;
    }
  });
