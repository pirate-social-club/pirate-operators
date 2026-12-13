import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { verifyOriginRestore } from "../services/hosted-origin-issuer.ts";
import { archivedOriginCustody } from "../services/hosted-origin-custody.ts";
import { custodyFixture } from "./fixtures/hosted-origin-custody.ts";
import { signer } from "./fixtures/origin-signer.ts";
import { h } from "./fixtures/web2-directory.ts";

for (const cut of [
  "before backup",
  "before acknowledgement",
  "after acknowledgement",
] as const)
  test("custody interruption " + cut, async (t) => {
    const {
      f,
      config,
      operator,
      originalHead,
      prepare,
      original,
      second,
      signatures,
      transition,
      ports,
      signal,
    } = await custodyFixture(t);
    const { checkpoints, scope, archive, directory } = config;
    const advance = checkpoints.advance;
    if (cut === "before backup") {
      const stage = config.witness.stage;
      config.witness.stage = (change) => {
        stage(change);
        renameSync(archive, archive + ".held");
        config.witness.stage = stage;
      };
    } else
      checkpoints.advance = (previous, next) => {
        const file = join(archive, next.sha256, "origins.sqlite");
        assert.equal(statSync(file).mode & 0o777, 0o600);
        if (cut === "after acknowledgement") assert.ok(advance(previous, next));
        throw Error("checkpoint unavailable");
      };
    await assert.rejects(prepare(), /web2_origin_issuer_unavailable/);
    checkpoints.advance = advance;
    if (cut === "before backup") renameSync(archive + ".held", archive);
    const { binding, verification, allocation } = await original();
    assert.equal(allocation, null);
    assert.equal(signatures(), 1);
    const { next } = transition();
    assert.equal(next.count, 1);
    const db = new DatabaseSync(join(directory, "origins.sqlite"), {
      readOnly: true,
    });
    let saved;
    try {
      saved = JSON.parse(
        String(db.prepare("SELECT receipt FROM reservations").get()?.receipt),
      );
    } finally {
      db.close();
    }
    const restart = archivedOriginCustody(config);
    const source = join(archive, next.sha256);
    if (cut !== "after acknowledgement") {
      assert.deepEqual(checkpoints.latest(scope.zone), originalHead);
      assert.throws(
        () => restart.abandon((q) => operator.sign(q)),
        /origin_abandon_refused|origin_archive_mismatch/,
      );
      await assert.rejects(second(), /origin_archive_pending/);
      await assert.rejects(
        ports().issuer.allocate(binding, verification, signal),
        /origin_archive_pending/,
      );
      await assert.rejects(
        verifyOriginRestore(
          join(archive, originalHead.sha256),
          scope,
          restart.store,
          () => true,
        ),
        /origin_archive_pending/,
      );
      assert.throws(
        () =>
          restart.reconcile((q) =>
            operator.sign({ ...q, writerStopped: false }),
          ),
        /origin_reconciliation_refused/,
      );
      assert.throws(
        () => restart.reconcile((q) => operator.sign({ ...q, nonce: h("3") })),
        /origin_reconciliation_refused/,
      );
      assert.throws(
        () => restart.reconcile((q) => signer("operator").sign(q)),
        /record_signature_invalid/,
      );
      assert.equal(signatures(), 1);
      assert.deepEqual(checkpoints.latest(scope.zone), originalHead);
      restart.reconcile((q) => operator.sign(q));
    }
    assert.deepEqual(checkpoints.latest(scope.zone), next);
    assert.equal(statSync(join(source, "origins.sqlite")).mode & 0o777, 0o600);
    // A different name can proceed before the first caller recovers its reply.
    const another = await second();
    assert.notEqual(another.body.origin, saved.body.origin);
    const latest = checkpoints.latest(scope.zone)!;
    assert.equal(latest.count, 2);
    await assert.rejects(
      verifyOriginRestore(source, scope, restart.store, () => true),
      { code: "origin_checkpoint_mismatch", neededBackup: latest.sha256 },
    );
    const copy = join(archive, latest.sha256);
    const handle = await verifyOriginRestore(
      copy,
      scope,
      restart.store,
      () => true,
    );
    f.state.now = verification.body.expiresAt;
    const restored = ports(undefined, undefined, handle);
    const fresh = await restored.verifier.verify(binding, signal);
    assert.deepEqual(
      await restored.issuer.allocate(binding, fresh, signal),
      saved,
    );
    assert.equal(saved.body.operationId, hashJson(binding));
    assert.equal(signatures(), 2);
  });

test("missing backups and unauthenticated or stale witness answers hold the whole zone", async (t) => {
  const { config, prepare, second, signatures, transition } =
    await custodyFixture(t);
  const { witness, archive } = config;
  const read = witness.read;
  await prepare();
  const path = join(archive, transition().next.sha256);
  renameSync(path, path + ".held");
  await assert.rejects(second(), /origin_backup_unconfirmed/);
  renameSync(path + ".held", path);
  witness.read = (q) => read({ ...q, nonce: h("1") });
  await assert.rejects(second(), /origin_witness_unconfirmed/);
  witness.read = (q) =>
    signer("witness").sign({ ...q, transition: transition() });
  await assert.rejects(second(), /record_signature_invalid/);
  assert.equal(signatures(), 1);
});

test("a witness fence without the commit cannot authorize a checkpoint or stale restore", async (t) => {
  const {
    config,
    originalHead,
    signatures,
    operator,
    custody,
    prepare,
    second,
    history,
    abandoned,
  } = await custodyFixture(t);
  const { witness, checkpoints, scope } = config;
  const stage = witness.stage;
  witness.stage = (change) => {
    stage(change);
    throw Error("witness reply lost");
  };
  await assert.rejects(prepare(), /web2_origin_issuer_unavailable/);
  assert.throws(
    () => custody.reconcile((q) => operator.sign(q)),
    /origin_archive_mismatch/,
  );
  await assert.rejects(second(), /origin_archive_pending/);
  assert.deepEqual(checkpoints.latest(scope.zone), originalHead);
  assert.equal(signatures(), 1);
  const staged = structuredClone(history);
  assert.throws(
    () => custody.abandon((q) => operator.sign({ ...q, writerStopped: false })),
    /origin_reconciliation_refused/,
  );
  assert.throws(
    () => custody.abandon((q) => operator.sign({ ...q, action: "reconcile" })),
    /origin_reconciliation_refused/,
  );
  assert.throws(
    () => custody.abandon((q) => operator.sign({ ...q, stageId: h("2") })),
    /origin_reconciliation_refused/,
  );
  assert.throws(
    () =>
      custody.abandon((q) => operator.sign({ ...q, noReceiptReleased: false })),
    /origin_reconciliation_refused/,
  );
  assert.equal(abandoned.length, 0);
  custody.abandon((q) => operator.sign(q));
  assert.equal(abandoned.length, 1);
  assert.deepEqual(history, staged);
  assert.deepEqual(custody.store.latest(scope.zone), originalHead);
  assert.deepEqual(checkpoints.latest(scope.zone), originalHead);
  witness.stage = stage;
  await second();
  assert.equal(checkpoints.latest(scope.zone)?.count, 1);
});

test("a changed backup, writer substitution and loss of independent keys block custody", async (t) => {
  const { config, prepare, second, signatures, transition } =
    await custodyFixture(t);
  await prepare();
  const { archive, scope } = config;
  assert.throws(
    () =>
      archivedOriginCustody({
        ...config,
        operator: { ...scope.issuer, keyId: "distinct" },
      }),
    /separate_independent_custody_key_required/,
  );
  assert.throws(
    () => archivedOriginCustody({ ...config, archive: config.directory }),
    /origin_archive_path_invalid/,
  );
  const db = new DatabaseSync(
    join(archive, transition().next.sha256, "origins.sqlite"),
  );
  try {
    db.exec("UPDATE reservations SET receipt='{}'");
  } finally {
    db.close();
  }
  await assert.rejects(second(), /origin_archive_mismatch/);
  assert.equal(signatures(), 1);
});

for (const cut of ["staged", "committed"] as const)
  test(
    "operator resolves interrupted " + cut + " genesis before first issuance",
    async (t) => {
      const { config, prepare, originalHead, history } = await custodyFixture(
        t,
        cut,
      );
      assert.equal(originalHead.count, 0);
      assert.equal(history.length, cut === "staged" ? 2 : 1);
      assert.equal(originalHead.ledgerId, history.at(-1)!.next.ledgerId);
      await prepare();
      assert.equal(config.checkpoints.latest(config.scope.zone)?.count, 1);
    },
  );

test("abort after staging commits one backed reservation and a fresh writer can issue the next", async (t) => {
  const { config, prepare, f, original, ports, signatures, second } =
    await custodyFixture(t);
  const { scope, archive, checkpoints, witness, directory } = config;
  const { issuer, verifier } = ports();
  const cancel = new AbortController();
  const stage = witness.stage;
  witness.stage = (change) => {
    stage(change);
    cancel.abort();
    witness.stage = stage;
  };
  f.inputs.hostedOrigin = {
    verifier,
    issuer: {
      ...issuer,
      allocate: (binding, proof) =>
        issuer.allocate(binding, proof, cancel.signal),
    },
  };
  await f.restart();
  await assert.rejects(prepare(), /web2_origin_issuer_unavailable/);
  const { binding, verification, allocation } = await original();
  assert.equal(allocation, null);
  const first = checkpoints.latest(scope.zone)!;
  assert.equal(first.count, 1);
  const fresh = join(f.directory, "fresh");
  mkdirSync(fresh, { mode: 0o700 });
  copyFileSync(
    join(archive, first.sha256, "origins.sqlite"),
    join(fresh, "origins.sqlite"),
  );
  renameSync(directory, directory + ".held");
  const reopened = archivedOriginCustody({ ...config, directory: fresh });
  const handle = await verifyOriginRestore(
    fresh,
    scope,
    reopened.store,
    () => true,
  );
  const replay = ports(undefined, undefined, handle);
  const result = await replay.issuer.allocate(
    binding,
    verification,
    new AbortController().signal,
  );
  assert.equal(result.body.operationId, hashJson(binding));
  assert.equal(signatures(), 1);
  const another = await second(handle);
  assert.notEqual(another.body.origin, result.body.origin);
  assert.equal(signatures(), 2);
  assert.equal(reopened.store.latest(scope.zone)?.count, 2);
});
