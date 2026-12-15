import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CommunityAddress } from "../../apps/community-wizard/server/web2-hosted-origin.ts";
import {
  canonicalPublicKeyIdentity,
  signRecord,
  type SignedRecord,
} from "../../deploy/linux/installed-records.ts";
import { hashJson } from "../../packages/community/common.ts";
import type { HostedPolicy } from "../../packages/community/hosted-enrollment.ts";
import {
  createHostedNameVerifier,
  type NameControl,
} from "../../services/hosted-name-verifier.ts";
import {
  createHostedOriginIssuer,
  initializeOriginLedger,
} from "../../services/hosted-origin-issuer.ts";
import { fixtureCheckpoints } from "./origin-checkpoints.ts";
import { web2Owner } from "./web2-first-song-chain.ts";

function signer(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const key = privateKey.export({ format: "der", type: "pkcs8" });
  return { trust, sign: <T>(body: T) => signRecord(body, trust, key) };
}

export { signer as fixtureOriginSigner };

export interface PairedNamedOriginOptions {
  name?: string;
}

interface HnsChildNameControl {
  schema: "pirate.hns-child-name-control/1";
  communityAddress: CommunityAddress;
  controller: `0x${string}`;
  active: boolean;
  operationId: `0x${string}`;
  nonce: `0x${string}`;
  observedAt: number;
  expiresAt: number;
  attestation: {
    method: "hns-dnssec-txt";
    dnssecValidated: true;
    txtOwner: string;
    txtValue: string;
  };
}

// Only the registry observation, installation signer and external custody
// are local fixtures. Use the service verifier and issuer for every request.
export async function pairedNamedOrigin(
  directory: string,
  policy: HostedPolicy,
  hostInstallationId: string,
  kind: "ens" | "hns",
  clock = () => Math.floor(Date.now() / 1000),
  options?: PairedNamedOriginOptions,
) {
  const host = signer("host"),
    issuer = signer("issuer"),
    names = signer("verifier"),
    registry = signer(kind);
  const zone = "hosted.example";
  const scope = {
    zone,
    policy,
    installation: { id: hostInstallationId, trust: host.trust },
    issuer: issuer.trust,
    verifier: names.trust,
    authorities: { [kind]: registry.trust },
  };
  const address: CommunityAddress = {
    kind,
    name: options?.name ?? (kind === "ens" ? "sound.eth" : "sound"),
  };
  const label = hashJson({
    schema: "pirate.hosted-origin-label/1",
    issuer: canonicalPublicKeyIdentity(issuer.trust),
    zone,
    hostInstallationId,
    authority: canonicalPublicKeyIdentity(host.trust),
  }).slice(2, 42);
  const origin = "https://c-" + label + "." + zone;
  const path = join(directory, "origins");
  await mkdir(path, { mode: 0o700 });
  const checkpoints = fixtureCheckpoints(join(directory, "independent.sqlite"));
  const ledger = await initializeOriginLedger(path, scope, checkpoints);
  const ports = {
    verifier: createHostedNameVerifier({
      scope,
      clock,
      sign: names.sign,
      async observe({ communityAddress, operationId, nonce }) {
        assert.deepEqual(communityAddress, address);
        const controller = web2Owner.address.toLowerCase() as `0x${string}`;
        const observedAt = clock();
        const expiresAt = observedAt + 60;
        if (address.kind === "hns" && address.name.includes(".")) {
          return registry.sign<HnsChildNameControl>({
            schema: "pirate.hns-child-name-control/1",
            communityAddress: address,
            controller,
            active: true,
            operationId,
            nonce,
            observedAt,
            expiresAt,
            attestation: {
              method: "hns-dnssec-txt",
              dnssecValidated: true,
              txtOwner: "_pirate-control." + address.name,
              txtValue: "pirate-hns-controller=" + controller,
            },
          }) as unknown as SignedRecord<NameControl>;
        }
        return registry.sign<NameControl>({
          schema: "pirate.name-control/1",
          communityAddress: address,
          controller,
          active: true,
          operationId,
          nonce,
          observedAt,
          expiresAt,
        });
      },
    }),
    issuer: createHostedOriginIssuer({
      ledger,
      scope,
      clock,
      sign: issuer.sign,
      prove: async (challenge) => host.sign(challenge),
    }),
  };
  const ingress = {
    schema: "pirate.linux-public-ingress/1", origin, upstream: "https://127.0.0.1:43443",
    upstreamServerName: "upstream.example", upstreamCaFile: join(directory, "ca.pem"), upstreamCaSha256: "2".repeat(64),
    executable: "/fixture/caddy", executableSha256: "3".repeat(64), configurationFile: join(directory, "Caddyfile"),
    dataDirectory: join(directory, "ingress"), httpPort: 80, httpsPort: 443,
    tls: { kind: "local-fixture-ca" },
  };
  return {
    ingress,
    origin,
    scope,
    forInstallation(id: string) {
      assert.equal(id, hostInstallationId);
      return { ...ports, expectedOrigin: origin };
    },
    address,
    ports,
    count: () => checkpoints.latest(zone)?.count,
  };
}
