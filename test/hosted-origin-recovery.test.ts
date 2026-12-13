import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  ledgerScope,
  originCheckpoint,
} from "../services/hosted-origin-ledger.ts";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { HostedOriginOriginal } from "../apps/community-wizard/server/web2-hosted-origin.ts";
import { createHostedNameVerifier } from "../services/hosted-name-verifier.ts";
import {
  createHostedOriginIssuer,
  initializeOriginLedger,
} from "../services/hosted-origin-issuer.ts";
import {
  recoverHostedReservation,
  type RecoveryControl,
  type RecoveryChallenge,
} from "../services/hosted-origin-recovery.ts";
import { fixtureCheckpoints } from "./fixtures/origin-checkpoints.ts";
import { a } from "./fixtures/web2-directory.ts";
import { hostedOriginFixture, roles } from "./fixtures/web2-hosted-origin.ts";
import { signer } from "./fixtures/origin-signer.ts";
import type { SignedRecord } from "../deploy/linux/installed-records.ts";

async function setup(t: TestContext, kind: "ens" | "hns") {
  const f = await hostedOriginFixture(t);
  const directory = join(f.directory, "issuer");
  await mkdir(directory, { mode: 0o700 });
  const address = { kind, name: kind === "ens" ? "sound.eth" : "sound" };
  const host = signer("host"),
    zone = signer("zone"),
    registry = signer(kind),
    names = signer("names");
  const scope = {
    zone: "hosted.example",
    policy: f.inputs.policy,
    installation: { id: "test-host", trust: host.trust },
    issuer: zone.trust,
    verifier: names.trust,
    authorities: { [kind]: registry.trust },
  };
  const clock = () => f.state.now;
  const store = fixtureCheckpoints(join(f.directory, "independent.sqlite"));
  const ledger = await initializeOriginLedger(directory, scope, store);
  let signatures = 0;
  f.inputs.hostedOrigin = {
    verifier: createHostedNameVerifier({
      scope,
      clock,
      sign: names.sign,
      observe: async (query) =>
        registry.sign({
          ...query,
          schema: "pirate.name-control/1",
          communityAddress: address,
          controller: roles.controller,
          active: true,
          observedAt: clock(),
          expiresAt: clock() + 60,
        }),
    }),
    issuer: createHostedOriginIssuer({
      scope,
      clock,
      ledger,
      prove: async (challenge) => host.sign(challenge),
      sign(body) {
        signatures++;
        return zone.sign(body);
      },
    }),
  };
  await f.restart();
  await f.prepare(address);
  const { binding, allocation, verification }: HostedOriginOriginal = (
    await f.read()
  ).hostedOrigin;
  assert.ok(allocation);
  const head = store.latest(scope.zone);
  await rename(f.journal, f.journal + ".held");
  await assert.rejects(f.restart(), /web2_original_missing/);
  const marker = join(f.directory, "web2-wizard-initialized.json");
  await rename(marker, marker + ".held");
  f.state.now = verification.body.expiresAt;
  const control = (
    q: RecoveryChallenge,
    change: Partial<RecoveryControl> = {},
  ) =>
    registry.sign<RecoveryControl>({
      ...q,
      schema: "pirate.origin-recovery-control/1",
      communityAddress: address,
      controller: roles.controller,
      active: true,
      controllerConfirmed: true,
      observedAt: clock(),
      expiresAt: clock() + 60,
      ...change,
    });
  const input = {
    directory,
    store,
    scope,
    clock,
    signal: new AbortController().signal,
    prove: async (challenge: RecoveryChallenge) => host.sign(challenge),
    attest: async (challenge: RecoveryChallenge) => control(challenge),
  };
  return {
    f,
    input,
    control,
    head,
    binding,
    allocation,
    signatures: () => signatures,
  };
}

for (const kind of ["ens", "hns"] as const) {
  test(
    kind +
      " lost Wizard recovers only the original reservation with both fresh proofs",
    async (t) => {
      const { f, input, head, binding, allocation, signatures } = await setup(
        t,
        kind,
      );
      let priorHost: SignedRecord<RecoveryChallenge> | undefined;
      let priorControl: SignedRecord<RecoveryControl> | undefined;
      const first = await recoverHostedReservation({
        ...input,
        prove: async (q) => (priorHost = await input.prove(q)),
        attest: async (q) => (priorControl = await input.attest(q)),
      });
      assert.deepEqual(first, { binding, allocation });
      assert.ok(priorControl && priorHost);
      assert.equal(priorControl.body.issuerKeyId, input.scope.issuer.keyId);
      assert.equal(priorControl.body.operationId, allocation.body.operationId);
      await assert.rejects(
        recoverHostedReservation({ ...input, prove: async () => priorHost! }),
        { code: "installation_not_confirmed" },
      );
      await assert.rejects(
        recoverHostedReservation({
          ...input,
          attest: async () => priorControl!,
        }),
        { code: "name_control_not_confirmed" },
      );
      assert.deepEqual(await recoverHostedReservation(input), first);
      assert.equal(signatures(), 1);
      assert.deepEqual(input.store.latest(input.scope.zone), head);
      const empty = await f.restart();
      assert.equal(empty.selection, null);
      assert.equal(empty.communityAddress, null);
      await assert.rejects(f.send("resume-prepare"), /web2_prepare_required/);
      await assert.rejects(
        f.prepare(binding.communityAddress),
        /web2_origin_already_reserved/,
      );
      assert.equal(f.preparations.length, 1);
      assert.equal(signatures(), 1);
    },
  );

  test(
    kind +
      " replacement keys, changed control and uncertain custody cannot recover a reservation",
    async (t) => {
      const { input, control, signatures, f } = await setup(t, kind);
      const other = signer("host");
      await assert.rejects(
        recoverHostedReservation({
          ...input,
          prove: async (q) => other.sign(q),
        }),
        /record_signature_invalid/,
      );
      await assert.rejects(
        recoverHostedReservation({
          ...input,
          scope: {
            ...input.scope,
            installation: { ...input.scope.installation, trust: other.trust },
          },
          prove: async (q) => other.sign(q),
        }),
        { code: "origin_recovery_unavailable" },
      );
      await assert.rejects(
        recoverHostedReservation({
          ...input,
          scope: {
            ...input.scope,
            installation: { ...input.scope.installation, id: "unknown" },
          },
        }),
        { code: "origin_recovery_unavailable" },
      );
      await assert.rejects(
        recoverHostedReservation({
          ...input,
          scope: {
            ...input.scope,
            policy: { ...input.scope.policy, pilotId: "elsewhere" },
          },
        }),
        { code: "invalid_origin_binding" },
      );
      for (const change of [
        { controller: a("7") },
        { controllerConfirmed: false },
        { active: false },
        { issuerKeyId: "elsewhere" },
        { communityAddress: { kind, name: "other" } },
        { observedAt: f.state.now - 61, expiresAt: f.state.now - 1 },
        { observedAt: f.state.now + 1 },
      ])
        await assert.rejects(
          recoverHostedReservation({
            ...input,
            attest: async (q) => control(q, change),
          }),
          {
            code:
              "observedAt" in change
                ? "origin_recovery_window_unconfirmed"
                : "name_control_not_confirmed",
          },
        );
      await assert.rejects(
        recoverHostedReservation({
          ...input,
          attest: async (q) => {
            const proof = control(q);
            f.state.now += 61;
            return proof;
          },
        }),
        { code: "origin_recovery_window_unconfirmed" },
      );
      // A different authenticated snapshot during the proof invalidates the lookup.
      await assert.rejects(
        recoverHostedReservation({
          ...input,
          attest: async (q) => {
            const db = new DatabaseSync(
              join(input.directory, "origins.sqlite"),
            );
            try {
              db.exec(
                "CREATE INDEX concurrent_change ON reservations(authority)",
              );
              const next = originCheckpoint(db, ledgerScope(input.scope));
              assert.ok(
                input.store.advance(input.store.latest(input.scope.zone), next),
              );
            } finally {
              db.close();
            }
            return control(q);
          },
        }),
        { code: "origin_recovery_changed" },
      );
      await assert.rejects(
        recoverHostedReservation({
          ...input,
          attest: async (q) => {
            input.store.latest = () => null;
            return control(q);
          },
        }),
        /origin_checkpoint_mismatch/,
      );
      assert.equal(signatures(), 1);
    },
  );
}
