// The local application accepts and confirms the song, and its real writers
// record the order. No public runtime or credential bridge is mounted.
import assert from "node:assert/strict";
import test from "node:test";
import { publicationRevision } from "../services/trivia-publication-revision.ts";
import { orderFixture } from "./fixtures/trivia-publication-order.ts";
import { privateFixture } from "./fixtures/trivia-private-host.ts";

test("accepted edits, even identical or reverted within a tick, fence earlier owner requests across reopen",
  { timeout: 180_000 }, async t => {
    const f = await orderFixture(t, "artist");
    const x = await privateFixture(t, true, f.community);
    x.installation.publication = id => id === f.id ? f.read() : undefined;
    const view = () => x.request(undefined, f.id);
    const bind = () => publicationRevision(f.community, f.id, f.read());
    assert.equal(f.read(), undefined); // No external witness yet.
    f.accept(1);
    const initial = bind();
    assert.equal(initial.order, 1);
    assert.equal(initial.artist, "Harbor Lights");
    assert.equal((await view()).revision, initial.postRevision);
    assert.equal(f.read({ ...f.tip(), visible: false }), undefined);
    const { issued } = f.tip();
    assert.equal(f.read({ ...f.tip(), current: { ...issued, publisherRevocations: [
      { postsContract: issued.postsContract, publisher: issued.publisher, fromBlock: "0" },
    ] } }), undefined);
    assert.equal(f.read({ ...f.tip(), inputHash: f.id }), undefined);
    const first = await x.prepare(f.id);
    await x.request({ op: "admit", ...first }, f.id);
    await assert.rejects(f.change({ title: "Refused" }, true), /song_operator_required/);
    assert.equal(await f.count(), 1);
    assert.deepEqual(bind(), initial);

    await f.change({ title: "Edited" });
    assert.equal(f.read(), undefined);
    f.accept(2);
    const edit = bind(), earlier = f.tip();
    assert.equal(edit.title, "Edited");
    assert.equal(edit.order, 2);
    assert.notEqual(edit.postRevision, initial.postRevision);
    // Sealing the same upload again is not an edit and cannot move the order.
    await f.retrySeal();
    assert.equal(await f.count(), 2);
    assert.deepEqual(bind(), edit);
    // A seal without a published job or a confirmed post is not a publication.
    for (const [table, column, value, prior] of [
      ["publication_jobs", "phase", "publication", "published"],
      ["external_operations", "status", "uncertain", "confirmed"],
    ]) {
      const set = `UPDATE ${table} SET ${column}=? WHERE ${column}=?` + (column === "status" ? " AND step='publication'" : "");
      await f.db.prepare(set).bind(value, prior).run();
      assert.equal(f.read(), undefined);
      await f.db.prepare(set).bind(prior, value).run();
      assert.deepEqual(bind(), edit);
    }
    const row = await f.stored();
    assert.ok(row && Number.isSafeInteger(JSON.parse(row).titledAt));
    await f.change({ title: "Edited" });
    assert.equal(await f.stored(), row);
    assert.equal(f.read(earlier), undefined);
    f.accept(3);
    assert.equal(bind().order, 3);
    assert.notEqual(bind().postRevision, edit.postRevision);
    // Restore an older prefix while the public row is byte-for-byte equal.
    await f.db.prepare("CREATE TABLE retained_third AS SELECT * FROM song_publication_order WHERE ordinal=3").run();
    await f.db.prepare("DELETE FROM song_publication_order WHERE ordinal=3").run();
    f.reopen();
    assert.equal(f.read(), undefined);
    await f.db.prepare("INSERT INTO song_publication_order SELECT * FROM retained_third").run();
    assert.equal(bind().order, 3);
    // A same-content fork at the same ordinal is still a different event.
    await f.db.prepare("UPDATE song_publication_order SET event=lower(hex(randomblob(16))) WHERE ordinal=3").run();
    assert.equal(f.read(), undefined);
    await f.db.prepare("UPDATE song_publication_order SET event=(SELECT event FROM retained_third) WHERE ordinal=3").run();
    assert.equal(bind().order, 3);
    await f.change({ title: initial.title });
    f.accept(4);
    const restored = bind();
    assert.equal(restored.order, 4);
    assert.equal(restored.title, initial.title);
    assert.notEqual(restored.postRevision, initial.postRevision);
    f.reopen();
    await x.reopen();
    assert.deepEqual(bind(), restored);
    assert.equal((await view()).revision, restored.postRevision);
    await x.host().wake();
    assert.equal(x.phase(), "failed");
    assert.equal(x.state.calls, 0);
    assert.deepEqual(x.ledger(), { jobs: 1, cents: 0 });
    x.state.owner = "successor";
    assert.equal((await view()).status, 403);
    assert.equal((await x.request(undefined, f.id, { "x-fixture-principal": "successor" })).revision, restored.postRevision);
    assert.equal((await x.request({ op: "admit", ...first }, f.id, { "x-fixture-principal": "successor" })).status, 403);

    // A restored row, missing event, inconsistent input or substituted
    // receipt cannot authorize even a private inspection.
    await f.db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1)").bind(f.lost).run();
    assert.equal(f.read(), undefined);
    await f.db.prepare("DELETE FROM transaction_guards WHERE guard_id=?").bind(f.lost).run();
    // A later unusable revision must not uncover the previous indexed song.
    for (const namespace of [f.community, "unresolved:" + f.community]) {
      await f.db.prepare(`INSERT INTO public_post_revisions
        (community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,
         block_number,block_hash,transaction_hash,log_index,quarantined)
        SELECT ?,post_id,2,author_id,configuration_revision,manifest_uri,manifest_sha256,'null',
               block_number,block_hash,transaction_hash,log_index,1 FROM public_post_revisions WHERE revision=1`)
        .bind(namespace).run();
      assert.equal(f.read(), undefined);
      await f.db.prepare("DELETE FROM public_post_revisions WHERE revision=2").run();
    }
    await f.db.prepare(`INSERT INTO publication_amendments
      (job_id,amendment_sha256,signed_json,predecessor_operation_id,successor_operation_id,created_at)
      SELECT job_id,'amended','{}',operation_id,'replacement',1 FROM external_operations WHERE step='publication'`).run();
    assert.equal(f.read(), undefined);
    await f.db.prepare("DELETE FROM publication_amendments").run();
    assert.deepEqual(bind(), restored);
    await f.db.prepare("CREATE TABLE retained_catalog AS SELECT * FROM publication_catalog_obligations").run();
    await f.db.prepare("DELETE FROM publication_catalog_obligations").run();
    assert.equal(f.read(), undefined);
    await f.db.prepare("INSERT INTO publication_catalog_obligations SELECT * FROM retained_catalog").run();
    assert.deepEqual(bind(), restored);
    await f.db.prepare("UPDATE public_post_revisions SET quarantined=1").run();
    assert.equal(f.read(), undefined);
    await f.db.prepare("UPDATE public_post_revisions SET quarantined=0").run();
    assert.deepEqual(bind(), restored);
    await f.db.prepare("UPDATE external_operations SET provider_id=? WHERE step='publication'").bind(f.id).run();
    assert.equal(f.read(), undefined);
    await f.db.prepare("UPDATE external_operations SET provider_id=json_extract(result_json,'$.transactionHash') WHERE step='publication'").run();
    assert.deepEqual(bind(), restored);
    // Lose a middle entry with the same first and last contents.
    await f.db.prepare("DELETE FROM song_publication_order WHERE ordinal=2").run();
    f.reopen();
    assert.equal(f.read(), undefined);
    assert.equal((await x.request(undefined, f.id, { "x-fixture-principal": "successor" })).status, 403);
  });

test("the first artist edit inserts a row, removal and withdrawal hide it and withdrawal is idempotent",
  { timeout: 180_000 }, async t => {
    const f = await orderFixture(t, "empty");
    f.accept(1);
    assert.equal(f.read(), undefined);
    await f.change({ title: "First edit", artist: "Harbor Lights" });
    f.accept(2);
    const first = f.read()!;
    assert.equal(first.current.artist, "Harbor Lights");
    assert.equal(first.current.ordinal, 2);
    await f.change({ title: "First edit", artist: "" });
    f.accept(3);
    assert.equal(f.read(), undefined);
    await f.change({ title: "First edit", artist: "Harbor Lights" });
    f.accept(4);
    assert.equal(f.read()?.current.ordinal, 4);
    await f.change({});
    f.accept(5);
    assert.equal(f.read(), undefined);
    const withdrawn = await f.stored();
    await f.change({});
    assert.equal(await f.stored(), withdrawn);
    assert.equal(await f.count(), 5);
    await assert.rejects(f.change({ title: "Revive" }), /public_song_not_found/);
    assert.equal(await f.count(), 5);
    f.reopen();
    assert.equal(f.read(), undefined);
  });

test("a site without the table posts and edits as before, and its songs never gain a baseline later",
  { timeout: 180_000 }, async t => {
    const f = await orderFixture(t, "legacy");
    await f.change({ title: "Corrected" });
    assert.equal(JSON.parse((await f.stored())!).title, "Corrected");
    await f.install();
    await f.retrySeal();
    await f.change({ title: "Corrected again" });
    assert.equal(await f.count(), 0);
    f.reopen();
    assert.equal(f.read(), undefined);
    f.accept(3);
    assert.equal(f.read(), undefined);
  });
