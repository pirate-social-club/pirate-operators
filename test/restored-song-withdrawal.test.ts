// An old catalog receipt could bring a withdrawn song back to the feed, its
// direct link or cached audio. A site that loses both songs could mask the bug.
import assert from "node:assert/strict";
import test from "node:test";
import type { CommunityFeed } from "../packages/community/application-api.ts";
import { clipSong } from "./fixtures/published-clips.ts";
import { songSite } from "./fixtures/restored-song-withdrawal.ts";

test("returning an acknowledged copy keeps the retained song and respects a later withdrawal",
  { timeout: 240_000 }, async t => {
    const { f, snapshot, restore } = await songSite(t);
    const app = f.application, author = await f.login();
    const first = await f.publish(author), second = await f.publish(author, { song: clipSong });
    assert.ok(!Buffer.from(first.audio).equals(second.audio));

    async function acknowledged(jobId: string) {
      const row = await app.db.prepare(`SELECT s.post_id, o.promotion_receipt_json
        FROM publication_jobs j JOIN media_submissions s USING(submission_id)
        JOIN publication_catalog_obligations o USING(job_id)
        WHERE j.job_id=? AND j.phase='published' AND o.state='complete'`)
        .bind(jobId).first<{ post_id: string; promotion_receipt_json: string }>();
      assert.ok(row?.post_id && row.promotion_receipt_json);
      return row;
    }
    const withdrawn = await acknowledged(first.jobId), retained = await acknowledged(second.jobId);
    const gone = withdrawn.post_id, kept = retained.post_id;
    assert.notEqual(gone, kept);
    const feed = async () => {
      const response = await app.fetch("/api/feed");
      assert.equal(response.status, 200);
      return (await response.json() as CommunityFeed).posts.map(p => p.manifest.postId).sort();
    };
    assert.deepEqual(await feed(), [gone, kept].sort());
    await snapshot();

    const path = (id: string) => "/api/public/posts/" + id;
    async function audio(id: string, original: Uint8Array, range = false) {
      const start = f.chain.rpcMethods.length;
      const response = await app.fetch(path(id) + "/audio", range ? { headers: { range: "bytes=0-63" } } : {});
      const bytes = Buffer.from(await response.arrayBuffer());
      const reads = f.chain.rpcMethods.length - start;
      if (!response.ok) return [response.status, JSON.parse(bytes.toString()).error];
      assert.ok(bytes.equals(range ? original.subarray(0, 64) : original), "exact published audio");
      return [response.status, bytes.length, reads === 0 ? "reused" : "chain"];
    }
    const controller = await f.login("controller");
    assert.deepEqual(await feed(), [gone, kept].sort());
    assert.equal((await audio(gone, first.audio))[0], 200);
    assert.equal((await audio(kept, second.audio))[0], 200);
    const removed = await controller.write("/api/operator/songs/" + gone + "/withdraw", "POST", "{}",
      { "content-type": "application/json" });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { postId: gone, withdrawn: true });

    async function observe() {
      // After return, read audio before the feed can warm either proof.
      const cold = await audio(gone, first.audio);
      const warm = await audio(gone, first.audio, true);
      const control = await audio(kept, second.audio);
      const controlRange = await audio(kept, second.audio, true);
      const listed = await feed(), repeated = await feed();
      const links = async (id: string) => [
        (await app.fetch(path(id))).status, (await app.fetch(path(id) + "/proof")).status,
      ];
      return { cold, warm, control, controlRange, listed, repeated, withdrawnLinks: await links(gone), retainedLinks: await links(kept) };
    }
    const hidden = [404, "public_song_not_found"];
    const expected = {
      cold: hidden, warm: hidden, control: [200, second.audio.length, "chain"], controlRange: [206, 64, "reused"],
      listed: [kept], repeated: [kept], withdrawnLinks: [404, 404], retainedLinks: [200, 200],
    };
    const source = await observe();
    assert.deepEqual(source, { ...expected, control: [200, second.audio.length, "reused"] });

    await restore();
    assert.deepEqual(await acknowledged(first.jobId), withdrawn);
    assert.deepEqual(await acknowledged(second.jobId), retained);
    assert.equal((await app.fetch("/api/session", { headers: { cookie: author.cookie } })).status, 401);
    const returned = await observe();
    t.diagnostic(JSON.stringify({ gone, kept, source, returned }));
    assert.deepEqual(returned, expected);
  });
