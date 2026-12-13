import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { type TestContext } from "node:test";
import type {
  HostedOriginOriginal,
  OriginBinding,
} from "../../apps/community-wizard/server/web2-hosted-origin.ts";
import { verifyRecord } from "../../deploy/linux/installed-records.ts";
import { canonical } from "../../packages/community/common.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { createHostedNameVerifier } from "../../services/hosted-name-verifier.ts";
import {
  createHostedOriginIssuer,
  initializeOriginLedger,
  verifyOriginRestore,
} from "../../services/hosted-origin-issuer.ts";
import {
  archivedOriginCustody,
  type ArchiveTransition,
  type ArchiveWitness,
} from "../../services/hosted-origin-custody.ts";
import { fixtureCheckpoints } from "./origin-checkpoints.ts";
import { signer } from "./origin-signer.ts";
import { h } from "./web2-directory.ts";
import { hostedOriginFixture, roles } from "./web2-hosted-origin.ts";

export async function custodyFixture(
  t: TestContext,
  genesis?: "staged" | "committed",
) {
  const f = await hostedOriginFixture(t);
  const archive = join(f.directory, "archive"),
    directory = join(f.directory, "writer");
  for (const dir of [archive, directory]) mkdirSync(dir, { mode: 0o700 });
  const host = signer("host"),
    zone = signer("zone"),
    verifier = signer("verifier"),
    registry = signer("registry");
  const witnessKey = signer("witness"),
    operator = signer("operator");
  const scope = {
    zone: "hosted.example",
    issuer: zone.trust,
    verifier: verifier.trust,
    installation: { id: "test-host", trust: host.trust },
    policy: f.inputs.policy,
    authorities: { ens: registry.trust },
  };
  const checkpoints = fixtureCheckpoints(
    join(f.directory, "checkpoint.sqlite"),
  );
  let retained: ArchiveTransition | null = null;
  const history: ArchiveTransition[] = [];
  const abandoned: Parameters<ArchiveWitness["abandon"]>[0][] = [];
  // Simulated independent durable compare-and-set and challenge response.
  const witness: ArchiveWitness = {
    trust: witnessKey.trust,
    stage(change) {
      assert.equal(
        canonical(retained?.next ?? null),
        canonical(change.previous),
      );
      retained = structuredClone(change);
      history.push(retained);
    },
    abandon(record) {
      const decision = verifyRecord(record, operator.trust);
      assert.equal(decision.action, "abandon");
      assert.equal(decision.writerStopped, true);
      assert.equal(decision.noReceiptReleased, true);
      assert.equal(decision.stageId, retained?.stageId);
      assert.deepEqual(decision.next, retained?.next);
      assert.deepEqual(decision.previous, retained?.previous);
      abandoned.push(structuredClone(record));
      retained =
        history.findLast(
          (change) => canonical(change.next) === canonical(decision.previous),
        ) ?? null;
    },
    read(query) {
      return witnessKey.sign({ ...query, transition: retained });
    },
  };
  const config = {
    archive,
    directory,
    scope,
    checkpoints,
    witness,
    operator: operator.trust,
  };
  const custody = archivedOriginCustody(config);
  if (genesis) {
    const stage = witness.stage,
      advance = checkpoints.advance;
    if (genesis === "staged")
      witness.stage = (change) => {
        stage(change);
        throw Error("fence reply lost");
      };
    else checkpoints.advance = () => false;
    await assert.rejects(
      initializeOriginLedger(directory, scope, custody.store),
      genesis === "staged"
        ? /fence reply lost/
        : /origin_checkpoint_unconfirmed/,
    );
    witness.stage = stage;
    checkpoints.advance = advance;
    assert.equal(checkpoints.latest(scope.zone), null);
    assert.throws(
      () => custody.store.latest(scope.zone),
      /origin_archive_pending/,
    );
    if (genesis === "committed") {
      assert.throws(
        () => custody.abandon((q) => operator.sign(q)),
        /origin_abandon_refused/,
      );
      assert.throws(
        () =>
          custody.reconcile((q) =>
            operator.sign({ ...q, writerStopped: false }),
          ),
        /origin_reconciliation_refused/,
      );
      custody.reconcile((q) => operator.sign(q));
    } else {
      custody.abandon((q) => operator.sign(q));
      assert.equal(custody.store.latest(scope.zone), null);
      assert.equal(abandoned.length, 1);
      renameSync(
        join(directory, "origins.sqlite"),
        join(directory, "interrupted.sqlite"),
      );
    }
  }
  const ledger =
    genesis === "committed"
      ? await verifyOriginRestore(directory, scope, custody.store, () => true)
      : await initializeOriginLedger(directory, scope, custody.store);
  const originalHead = checkpoints.latest(scope.zone)!;
  let signatures = 0;
  const clock = () => f.state.now;
  const ports = (installation = host, id = "test-host", handle = ledger) => {
    const local = { ...scope, installation: { id, trust: installation.trust } };
    return {
      issuer: createHostedOriginIssuer({
        scope: local,
        clock,
        ledger: handle,
        prove: async (q) => installation.sign(q),
        sign(body) {
          signatures++;
          return zone.sign(body);
        },
      }),
      verifier: createHostedNameVerifier({
        scope: local,
        clock,
        sign: verifier.sign,
        observe: async (q) =>
          registry.sign({
            ...q,
            schema: "pirate.name-control/1",
            communityAddress: {
              kind: "ens",
              name: id === "test-host" ? "sound.eth" : "studio.eth",
            },
            active: true,
            controller: roles.controller,
            observedAt: clock(),
            expiresAt: clock() + 60,
          }),
      }),
    };
  };
  f.inputs.hostedOrigin = ports();
  await f.restart();
  const prepare = () => f.prepare({ kind: "ens", name: "sound.eth" });
  const original = async (): Promise<HostedOriginOriginal> =>
    (await f.read()).hostedOrigin;
  const secondHost = signer("second");
  const signal = new AbortController().signal;
  async function second(handle = ledger) {
    const { binding } = await original();
    const other: OriginBinding = {
      ...binding,
      hostInstallationId: "second",
      communityAddress: { kind: "ens", name: "studio.eth" },
      communityKey: h("a"),
      communityId: directoryInstanceId(scope.policy.deployment.chainId, h("a")),
      installationId: h("b"),
    };
    const p = ports(secondHost, "second", handle);
    return p.issuer.allocate(
      other,
      await p.verifier.verify(other, signal),
      signal,
    );
  }
  return {
    f,
    config,
    operator,
    custody,
    originalHead,
    prepare,
    original,
    ports,
    second,
    signal,
    signatures: () => signatures,
    transition: () => retained!,
    history,
    abandoned,
  };
}
