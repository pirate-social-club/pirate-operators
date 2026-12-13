import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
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
  createHostedOriginIssuer,
  initializeOriginLedger,
} from "../services/hosted-origin-issuer.ts";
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
      function ports(directory: string, id: string, installation: typeof host) {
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
            directory,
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
      for (const dir of [live, restored]) await mkdir(dir, { mode: 0o700 });
      await initializeOriginLedger(live, scope);
      f.inputs.hostedOrigin = ports(live, "test-host", host);
      await f.restart();
      await f.prepare({ kind, name });
      const { binding, verification, allocation }: HostedOriginOriginal = (
        await f.read()
      ).hostedOrigin;
      assert.ok(allocation);
      const file = join(restored, "origins.sqlite");
      const db = new DatabaseSync(join(live, "origins.sqlite"), {
        readOnly: true,
      });
      try {
        await backup(db, file);
      } finally {
        db.close();
      }
      await chmod(file, 0o600);

      grants.set(name, successor);
      const old = ports(restored, "test-host", host),
        next = ports(restored, "next-host", nextHost);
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
      assert.equal(signatures, 2);
    },
  );
