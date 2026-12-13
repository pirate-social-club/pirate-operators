import { open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import type {
  HostedOriginOriginal,
  HostedOriginPorts,
} from "../apps/community-wizard/server/web2-hosted-origin.ts";
import {
  privateDirectory,
  privateFile,
  syncDirectory,
} from "../deploy/linux/backend-state.ts";
import {
  canonicalPublicKeyIdentity,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import {
  bytes32,
  canonical,
  exact,
  hashJson,
  insist,
  object,
  publicId,
} from "../packages/community/common.ts";
import {
  checkWindow,
  originScope,
  verifiedBody,
  type OriginScope,
} from "./hosted-name-verifier.ts";

type Allocation = NonNullable<HostedOriginOriginal["allocation"]>;
interface InstallationChallenge {
  schema: "pirate.origin-installation/1";
  hostInstallationId: string;
  operationId: Hex;
  proofDigest: Hex;
  nonce: Hex;
}

function ledgerScope(scope: OriginScope) {
  return canonical({
    schema: "pirate.origin-ledger/1",
    zone: scope.zone,
    issuer: canonicalPublicKeyIdentity(scope.issuer),
    verifier: canonicalPublicKeyIdentity(scope.verifier),
  });
}

// Explicit, one-time service provisioning. Never recreate an absent ledger on
// a request. One private directory and one authoritative database per zone.
export async function initializeOriginLedger(
  directory: string,
  input: OriginScope,
) {
  const { scope } = originScope(input);
  await privateDirectory(directory);
  const path = join(directory, "origins.sqlite");
  await (await open(path, "wx", 0o600)).close();
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA synchronous=FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE ledger (id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL) STRICT;
      CREATE TABLE reservations (
        operation TEXT PRIMARY KEY, binding TEXT NOT NULL,
        name TEXT NOT NULL UNIQUE, host TEXT NOT NULL UNIQUE,
        installation TEXT NOT NULL UNIQUE, community TEXT NOT NULL UNIQUE,
        origin TEXT NOT NULL UNIQUE, authority TEXT NOT NULL, receipt TEXT NOT NULL
      ) STRICT;`);
    db.prepare("INSERT INTO ledger VALUES (1,?)").run(ledgerScope(scope));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  await syncDirectory(directory);
}

export function createHostedOriginIssuer({
  directory,
  scope: input,
  clock,
  prove,
  sign,
}: {
  directory: string;
  scope: OriginScope;
  clock: () => number;
  prove: (
    challenge: InstallationChallenge,
    signal: AbortSignal,
  ) => Promise<SignedRecord<InstallationChallenge>>;
  sign: (body: Allocation["body"]) => Allocation;
}): HostedOriginPorts["issuer"] {
  const { scope, operation } = originScope(input);
  const { zone, issuer, installation, policy } = scope;
  const authority = canonicalPublicKeyIdentity(installation.trust);
  return {
    zone,
    trust: structuredClone(issuer),
    async allocate(binding, verification, signal) {
      signal.throwIfAborted();
      const b = structuredClone(binding);
      const operationId = operation(b);
      const proof = structuredClone(verification);
      const v = verifiedBody(proof, scope.verifier);
      exact(object(v), [
        "schema",
        "operationId",
        "evidenceDigest",
        "verifiedAt",
        "expiresAt",
      ]);
      insist(
        v.schema === "pirate.verified-community-name/1" &&
          v.operationId === operationId &&
          bytes32(v.evidenceDigest),
        "invalid_name_proof",
      );
      function current() {
        signal.throwIfAborted();
        checkWindow(
          v.verifiedAt,
          v.expiresAt,
          clock(),
          policy.challengeSeconds,
        );
      }
      current();
      // Possession of the name proof or host ID is insufficient, even on retry.
      const challenge: InstallationChallenge = {
        schema: "pirate.origin-installation/1",
        hostInstallationId: installation.id,
        operationId,
        proofDigest: hashJson(proof),
        nonce: publicId(),
      };
      const response = structuredClone(
        await prove(structuredClone(challenge), signal),
      );
      insist(
        canonical(verifiedBody(response, installation.trust)) ===
          canonical(challenge),
        "installation_not_confirmed",
      );

      const path = join(directory, "origins.sqlite");
      await privateDirectory(directory);
      await (await privateFile(path, Number.MAX_SAFE_INTEGER)).close();
      const db = new DatabaseSync(path);
      try {
        db.exec(
          "PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE",
        );
        current();
        insist(
          db.prepare("SELECT scope FROM ledger WHERE id=1").get()?.scope ===
            ledgerScope(scope),
          "origin_ledger_mismatch",
        );
        // The signed origin also commits to the original installation key.
        // Renewed proofs leave it unchanged. Refuse label collisions.
        const label = hashJson({ operationId, authority }).slice(2, 42);
        const origin = "https://c-" + label + "." + zone;
        const name = canonical(b.communityAddress);
        const keys = [
          name,
          b.hostInstallationId,
          b.installationId,
          b.communityKey,
          origin,
        ];
        const row = db
          .prepare(
            `SELECT * FROM reservations WHERE operation=? OR name=? OR host=?
        OR installation=? OR community=? OR origin=?`,
          )
          .get(operationId, ...keys);
        const body: Allocation["body"] = {
          schema: "pirate.allocated-community-origin/1",
          operationId,
          origin,
        };
        let receipt: Allocation;
        if (row) {
          // Only an existing *different* operation is a conclusive refusal.
          // An inconsistent receipt for this operation still needs recovery.
          insist(row.operation === operationId, "origin_already_reserved", 409);
          insist(
            row.binding === canonical(b) &&
              row.authority === authority &&
              row.name === name &&
              row.host === b.hostInstallationId &&
              row.installation === b.installationId &&
              row.community === b.communityKey &&
              row.origin === origin &&
              typeof row.receipt === "string",
            "origin_receipt_changed",
            503,
          );
          receipt = JSON.parse(row.receipt);
        } else {
          receipt = structuredClone(sign(structuredClone(body)));
        }
        insist(
          canonical(verifiedBody(receipt, issuer)) === canonical(body),
          "origin_receipt_changed",
        );
        if (!row)
          db.prepare("INSERT INTO reservations VALUES (?,?,?,?,?,?,?,?,?)").run(
            operationId,
            canonical(b),
            ...keys,
            authority,
            canonical(receipt),
          );
        current();
        db.exec("COMMIT");
        return receipt;
      } finally {
        // Closing rolls back any uncommitted work.
        db.close();
      }
    },
  };
}
