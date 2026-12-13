import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import type {
  HostedOriginOriginal,
  OriginBinding,
} from "../apps/community-wizard/server/web2-hosted-origin.ts";
import {
  privateDirectory,
  privateFile,
} from "../deploy/linux/backend-state.ts";
import {
  canonicalPublicKeyIdentity,
  type SignedRecord,
} from "../deploy/linux/installed-records.ts";
import {
  canonical,
  hashJson,
  insist,
  integer,
  publicId,
} from "../packages/community/common.ts";
import {
  originScope,
  verifiedBody,
  type OriginScope,
} from "./hosted-name-verifier.ts";
import { hostedInstallationOrigin } from "./hosted-origin-issuer.ts";
import {
  ledgerScope,
  verifySnapshot,
  type OriginCheckpoints,
} from "./hosted-origin-ledger.ts";

export interface RecoveryChallenge {
  schema: "pirate.origin-recovery/1";
  nonce: Hex;
  issuerKeyId: string;
  operationId: Hex;
  hostInstallationId: string;
  communityAddress: OriginBinding["communityAddress"];
  requestedAt: number;
}

export interface RecoveryControl extends Omit<RecoveryChallenge, "schema"> {
  schema: "pirate.origin-recovery-control/1";
  controller: Hex;
  active: boolean;
  controllerConfirmed: boolean;
  observedAt: number;
  expiresAt: number;
}

// Operator-only, read-only. No allocation, enrollment, routing or signing port.
// The independently pinned namespace authority must observe current control
// AND authenticate the controller's answer to this specific recovery challenge.
export async function recoverHostedReservation({
  directory,
  scope: input,
  store,
  clock,
  signal,
  prove,
  attest,
}: {
  directory: string;
  scope: OriginScope;
  store: OriginCheckpoints;
  clock: () => number;
  signal: AbortSignal;
  prove: (
    query: RecoveryChallenge,
    signal: AbortSignal,
  ) => Promise<SignedRecord<RecoveryChallenge>>;
  attest: (
    query: RecoveryChallenge,
    signal: AbortSignal,
  ) => Promise<SignedRecord<RecoveryControl>>;
}) {
  signal.throwIfAborted();
  const { scope, operation } = originScope(input);
  const { installation, issuer, zone } = scope;
  const authority = canonicalPublicKeyIdentity(installation.trust);

  async function read() {
    await privateDirectory(directory);
    const path = join(directory, "origins.sqlite");
    await (await privateFile(path, Number.MAX_SAFE_INTEGER)).close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const head = verifySnapshot(db, ledgerScope(scope), store);
      const row = db
        .prepare("SELECT * FROM reservations WHERE host=? AND authority=?")
        .get(installation.id, authority);
      insist(
        row &&
          typeof row.binding === "string" &&
          typeof row.receipt === "string",
        "origin_recovery_unavailable",
        503,
      );
      const binding: OriginBinding = JSON.parse(row.binding);
      const operationId = operation(binding);
      const allocation: NonNullable<HostedOriginOriginal["allocation"]> =
        JSON.parse(row.receipt);
      const legacy =
        "https://c-" +
        hashJson({ operationId, authority }).slice(2, 42) +
        "." +
        zone;
      insist(
        row.operation === operationId &&
          row.binding === canonical(binding) &&
          row.name === canonical(binding.communityAddress) &&
          row.community === binding.communityKey &&
          row.installation === binding.installationId &&
          (row.origin === hostedInstallationOrigin(scope) ||
            row.origin === legacy) &&
          row.receipt === canonical(allocation) &&
          canonical(verifiedBody(allocation, issuer)) ===
            canonical({
              schema: "pirate.allocated-community-origin/1",
              operationId,
              origin: row.origin,
            }),
        "origin_receipt_changed",
        503,
      );
      return { head, binding, allocation };
    } finally {
      db.close();
    }
  }

  const snapshot = await read();
  const { binding, allocation } = snapshot;
  const challenge: RecoveryChallenge = {
    schema: "pirate.origin-recovery/1",
    nonce: publicId(),
    issuerKeyId: issuer.keyId,
    operationId: allocation.body.operationId,
    hostInstallationId: installation.id,
    communityAddress: binding.communityAddress,
    requestedAt: integer(clock(), 1, Number.MAX_SAFE_INTEGER),
  };
  signal.throwIfAborted();
  const answer = structuredClone(
    await prove(structuredClone(challenge), signal),
  );
  signal.throwIfAborted();
  insist(
    canonical(verifiedBody(answer, installation.trust)) ===
      canonical(challenge),
    "installation_not_confirmed",
  );
  const evidence = structuredClone(
    await attest(structuredClone(challenge), signal),
  );
  signal.throwIfAborted();
  const control = verifiedBody(
    evidence,
    scope.authorities[binding.communityAddress.kind]!,
  );
  const { observedAt, expiresAt } = control;
  insist(
    canonical(control) ===
      canonical({
        ...challenge,
        schema: "pirate.origin-recovery-control/1",
        controller: binding.controller,
        active: true,
        controllerConfirmed: true,
        observedAt,
        expiresAt,
      }),
    "name_control_not_confirmed",
    409,
  );
  function current() {
    signal.throwIfAborted();
    const now = clock();
    insist(
      [now, observedAt, expiresAt].every(Number.isSafeInteger) &&
        challenge.requestedAt <= observedAt &&
        observedAt <= now &&
        now < expiresAt &&
        expiresAt <= challenge.requestedAt + scope.policy.challengeSeconds,
      "origin_recovery_window_unconfirmed",
      503,
    );
  }
  current();
  // Do not hold SQLite locks over independent proof collection.
  insist(
    canonical(await read()) === canonical(snapshot),
    "origin_recovery_changed",
    503,
  );
  current();
  return { binding, allocation };
}
