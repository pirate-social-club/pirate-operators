// The signed-out video feed over the real installed route and a local chain.
// Failures guarded here: authority reads that grow with the number of clips, a
// page served across a configuration change, and a page served in an outage.
import assert from "node:assert/strict";
import test from "node:test";
import { publishedClips } from "./fixtures/published-clips.ts";

test(
  "the signed-out video feed opens and closes on one authority read each, for any number of clips",
  { timeout: 120_000 },
  async (t) => {
    const { f, ids } = await publishedClips(2);
    t.after(f.close);
    const feed = async (query = "") => {
      const start = f.chain.blockTags.length,
        response = await f.application.fetch(`/api/media/feed${query}`),
        body = (await response.json()) as { items?: { id: string }[]; error?: string };
      return {
        status: response.status,
        ids: body.items?.map((item) => item.id),
        error: body.error,
        // Every full Directory read starts from the safe block.
        authorityReads: f.chain.blockTags.slice(start).filter((tag) => tag === "safe").length,
      };
    };
    await feed(); // Bring the song index up to the chain first.

    const one = await feed("?limit=1"),
      both = await feed();
    t.diagnostic(JSON.stringify({ one, both }));
    assert.deepEqual([one.status, one.ids], [200, ids.slice(0, 1)]);
    assert.deepEqual([both.status, both.ids], [200, ids]);
    assert.equal(one.authorityReads, 2);
    assert.equal(both.authorityReads, 2);

    f.chain.unavailable(true);
    const outage = await feed();
    f.chain.unavailable(false);
    assert.notEqual(outage.status, 200);

    // The change lands during the opening read, so only the closing read sees it.
    f.chain.afterNextVerification(() => f.chain.nextRevision());
    const changed = await feed();
    assert.equal(changed.status, 409);
    assert.equal(changed.error, "dance_private_configuration_changed");
    assert.equal(changed.ids, undefined);
  },
);

test(
  "signed-out playback of a public clip opens and closes on one authority read each, and refuses it in an outage",
  { timeout: 120_000 },
  async (t) => {
    const { f, ids } = await publishedClips(1);
    t.after(f.close);
    await f.application.fetch("/api/media/feed"); // Bring the song index up first.
    const play = async (range?: string) => {
      const start = f.chain.blockTags.length,
        response = await f.application.fetch(
          `/api/media/${ids[0]}/playback`,
          range ? { headers: { range } } : undefined,
        ),
        bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        bytes,
        authorityReads: f.chain.blockTags.slice(start).filter((tag) => tag === "safe").length,
      };
    };
    const whole = await play(),
      part = await play("bytes=2-5");
    assert.equal(whole.status, 200);
    assert.equal(part.status, 206);
    assert.deepEqual(part.bytes, whole.bytes.slice(2, 6));
    assert.equal(whole.authorityReads, 2);
    assert.equal(part.authorityReads, 2);

    f.chain.unavailable(true);
    const outage = await play();
    f.chain.unavailable(false);
    assert.notEqual(outage.status, 200);
  },
);
