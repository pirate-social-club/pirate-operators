import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type {
  HostedOriginOriginal,
  OriginBinding,
} from "../apps/community-wizard/server/web2-hosted-origin.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  createHostedNameVerifier,
  type NameControl,
} from "../services/hosted-name-verifier.ts";
import {
  backupOriginLedger,
  verifyOriginRestore,
  type OriginLedger,
  createHostedOriginIssuer,
  initializeOriginLedger,
} from "../services/hosted-origin-issuer.ts";
import { fixtureCheckpoints } from "./fixtures/origin-checkpoints.ts";
import { a, h } from "./fixtures/web2-directory.ts";
import { hostedOriginFixture, roles } from "./fixtures/web2-hosted-origin.ts";

function signer(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const key = privateKey.export({ format: "der", type: "pkcs8" });
  return { trust, sign: <T>(body: T) => signRecord(body, trust, key) };
}

for (const kind of ["ens", "hns"] as const)
  test(
    kind + " control transfer cannot reassign a restored reservation",
    async (t) => {
      const f = await hostedOriginFixture(t);
      const signal = new AbortController().signal;
      const clock = () => f.state.now;
      const registry = signer(kind),
        names = signer("verifier"),
        zone = signer("issuer");
      const host = signer("host"),
        nextHost = signer("next-host");
      const name = kind === "ens" ? "sound.eth" : "sound";
      const other = kind === "ens" ? "studio.eth" : "studio";
      const successor = a("7");
      const grants = new Map([
        [name, roles.controller],
        [other, successor],
      ]);
      const scope = {
        zone: "hosted.example",
        policy: f.inputs.policy,
        installation: { id: "test-host", trust: host.trust },
        issuer: zone.trust,
        verifier: names.trust,
        authorities: { [kind]: registry.trust },
      };
      let signatures = 0;
      function ports(
        ledger: OriginLedger,
        id: string,
        installation: typeof host,
      ) {
        const local = {
          ...scope,
          installation: {
            id,
            trust: installation.trust,
          },
        };
        return {
          verifier: createHostedNameVerifier({
            scope: local,
            clock,
            sign: names.sign,
            async observe(query) {
              const controller = grants.get(query.communityAddress.name);
              assert.ok(controller);
              return registry.sign<NameControl>({
                ...query,
                schema: "pirate.name-control/1",
                controller,
                active: true,
                observedAt: clock(),
                expiresAt: clock() + 60,
              });
            },
          }),
          issuer: createHostedOriginIssuer({
            ledger,
            scope: local,
            clock,
            prove: async (challenge) => installation.sign(challenge),
            sign(body) {
              signatures++;
              return zone.sign(body);
            },
          }),
        };
      }
      const live = join(f.directory, "live"),
        restored = join(f.directory, "restored");
      const lag = join(f.directory, "lag");
      const checkpoints = fixtureCheckpoints(
        join(f.directory, "custody.sqlite"),
      );
      for (const dir of [live, restored, lag])
        await mkdir(dir, { mode: 0o700 });
      const writer = await initializeOriginLedger(live, scope, checkpoints);
      await backupOriginLedger(writer, lag);
      f.inputs.hostedOrigin = ports(writer, "test-host", host);
      await f.restart();
      await f.prepare({ kind, name });
      const { binding, verification, allocation }: HostedOriginOriginal = (
        await f.read()
      ).hostedOrigin;
      assert.ok(allocation);
      const db = new DatabaseSync(join(lag, "origins.sqlite"), {
        readOnly: true,
      });
      try {
        assert.equal(
          db.prepare("PRAGMA integrity_check").get()?.integrity_check,
          "ok",
        );
        assert.equal(
          db.prepare("SELECT count(*) AS n FROM reservations").get()?.n,
          0,
        );
      } finally {
        db.close();
      }
      await assert.rejects(
        verifyOriginRestore(lag, scope, checkpoints, () => true),
        /origin_checkpoint_mismatch/,
      );
      const snapshot = await backupOriginLedger(writer, restored);
      assert.equal(snapshot.count, 1);
      assert.deepEqual(snapshot, checkpoints.latest(scope.zone));
      await assert.rejects(backupOriginLedger(writer, restored), {
        code: "EEXIST",
      });
      await assert.rejects(
        verifyOriginRestore(restored, scope, checkpoints, () => false),
        /origin_prior_writer_not_stopped/,
      );
      const recovered = await verifyOriginRestore(
        restored,
        scope,
        checkpoints,
        (head) => {
          assert.deepEqual(head, snapshot);
          return true;
        },
      );

      grants.set(name, successor);
      const old = ports(recovered, "test-host", host),
        next = ports(recovered, "next-host", nextHost);
      await assert.rejects(
        old.verifier.verify(binding, signal),
        /name_control_not_confirmed/,
      );
      // Only the name overlaps a uniqueness constraint on the restored ledger.
      const claim: OriginBinding = {
        ...binding,
        controller: successor,
        publisher: a("6"),
        hostInstallationId: "next-host",
        installationId: h("a"),
        communityKey: h("b"),
        communityId: directoryInstanceId(
          scope.policy.deployment.chainId,
          h("b"),
        ),
      };
      const proof = await next.verifier.verify(claim, signal);
      await assert.rejects(
        next.issuer.allocate(claim, verification, signal),
        /invalid_name_proof/,
      );
      await assert.rejects(
        old.issuer.allocate(binding, proof, signal),
        /invalid_name_proof/,
      );
      await assert.rejects(next.issuer.allocate(claim, proof, signal), {
        code: "origin_already_reserved",
        status: 409,
      });
      assert.equal(signatures, 1);

      const separate = { ...claim, communityAddress: { kind, name: other } };
      const fresh = await next.verifier.verify(separate, signal);
      const receipt = await next.issuer.allocate(separate, fresh, signal);
      assert.notEqual(receipt.body.origin, allocation.body.origin);

      f.state.now = verification.body.expiresAt;
      await assert.rejects(
        old.issuer.allocate(binding, verification, signal),
        /invalid_integer/,
      );
      grants.set(name, roles.controller);
      const renewed = await old.verifier.verify(binding, signal);
      assert.deepEqual(
        await old.issuer.allocate(binding, renewed, signal),
        allocation,
      );
      assert.deepEqual(
        await next.issuer.allocate(
          separate,
          await next.verifier.verify(separate, signal),
          signal,
        ),
        receipt,
      );
      // The first copy is still intact but no longer current. Even a
      // previously admitted handle cannot return a retry from it.
      await assert.rejects(
        ports(writer, "test-host", host).issuer.allocate(
          binding,
          renewed,
          signal,
        ),
        /origin_checkpoint_mismatch/,
      );
      assert.equal(signatures, 2);
    },
  );
