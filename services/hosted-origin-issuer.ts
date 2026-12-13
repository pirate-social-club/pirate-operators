import { open } from "node:fs/promises";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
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
import {
  prepareOriginCommit,
  ledgerScope,
  originCheckpoint,
  requireCustody,
  requireLatest,
  verifySnapshot,
  type OriginCheckpoint,
  type OriginCheckpoints,
} from "./hosted-origin-ledger.ts";

// Known before the Wizard has a display name or Directory identity. Computing
// this value for a signed Linux ingress neither reserves nor publishes a name.
export function hostedInstallationOrigin(input: OriginScope) {
  const { scope: { zone, issuer, installation } } = originScope(input);
  const label = hashJson({
    schema: "pirate.hosted-origin-label/1",
    issuer: canonicalPublicKeyIdentity(issuer),
    zone,
    hostInstallationId: installation.id,
    authority: canonicalPublicKeyIdentity(installation.trust),
  }).slice(2, 42);
  return "https://c-" + label + "." + zone;
}

type Allocation = NonNullable<HostedOriginOriginal["allocation"]>;
interface InstallationChallenge {
  schema: "pirate.origin-installation/1";
  hostInstallationId: string;
  operationId: Hex;
  proofDigest: Hex;
  nonce: Hex;
}

// Process-local admission. A directory, serialized handle or backup manifest
// cannot enable writes. Keep installation authority per reservation.
export interface OriginLedger {
  readonly ledgerId: Hex;
}
interface Admission {
  directory: string;
  scope: ReturnType<typeof ledgerScope>;
  store: OriginCheckpoints;
}
const admissions = new WeakMap<OriginLedger, Admission>();

function admit(
  directory: string,
  scope: Admission["scope"],
  store: OriginCheckpoints,
  ledgerId: Hex,
) {
  const ledger = Object.freeze({ ledgerId });
  admissions.set(ledger, { directory, scope, store });
  return ledger;
}

function admitted(ledger: OriginLedger) {
  const state = admissions.get(ledger);
  insist(state, "origin_ledger_not_admitted", 503);
  return state;
}

async function openOriginLedger(directory: string, readOnly: boolean) {
  await privateDirectory(directory);
  const path = join(directory, "origins.sqlite");
  await (await privateFile(path, Number.MAX_SAFE_INTEGER)).close();
  return new DatabaseSync(path, { readOnly });
}

// Fresh provisioning only. Never infer a baseline from an existing database.
export async function initializeOriginLedger(
  directory: string,
  input: OriginScope,
  store: OriginCheckpoints,
) {
  const scope = ledgerScope(originScope(input).scope);
  requireCustody(store);
  insist(store.latest(scope.zone) === null, "origin_checkpoint_exists");
  await privateDirectory(directory);
  const path = join(directory, "origins.sqlite");
  await (await open(path, "wx", 0o600)).close();
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA synchronous=FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE ledger (id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, ledgerId TEXT NOT NULL) STRICT;
      CREATE TABLE reservations (
        operation TEXT PRIMARY KEY, binding TEXT NOT NULL,
        name TEXT NOT NULL UNIQUE, host TEXT NOT NULL UNIQUE,
        installation TEXT NOT NULL UNIQUE, community TEXT NOT NULL UNIQUE,
        origin TEXT NOT NULL UNIQUE, authority TEXT NOT NULL, receipt TEXT NOT NULL
      ) STRICT;`);
    db.prepare("INSERT INTO ledger VALUES (1,?,?)").run(
      canonical(scope),
      publicId(),
    );
    const head = originCheckpoint(db, scope);
    const complete = prepareOriginCommit(store, directory, null, head);
    db.exec("COMMIT");
    await syncDirectory(directory);
    complete();
    return admit(directory, scope, store, head.ledgerId);
  } finally {
    db.close();
  }
}

// Run offline into a fresh private destination. Preserve failed copies for
// inspection. Even a successful result is only an observation at backup time.
export async function backupOriginLedger(
  ledger: OriginLedger,
  destination: string,
) {
  const { directory, scope, store } = admitted(ledger);
  const path = join(destination, "origins.sqlite");
  const db = await openOriginLedger(directory, true);
  try {
    const head = verifySnapshot(db, scope, store);
    insist(head.ledgerId === ledger.ledgerId, "origin_ledger_mismatch", 503);
    await privateDirectory(destination);
    const file = await open(path, "wx", 0o600);
    try {
      await backup(db, path);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory(destination);
    const copy = await openOriginLedger(destination, true);
    try {
      const observed = verifySnapshot(copy, scope, store);
      insist(
        canonical(head) === canonical(observed),
        "origin_backup_mismatch",
        503,
      );
      return observed;
    } finally {
      copy.close();
    }
  } finally {
    db.close();
  }
}

// For restart or a restored copy. External custody must confirm the previous
// writer has stopped and stays stopped. This check cannot fence a live writer.
export async function verifyOriginRestore(
  directory: string,
  input: OriginScope,
  store: OriginCheckpoints,
  priorWriterStopped: (head: OriginCheckpoint) => boolean,
) {
  const scope = ledgerScope(originScope(input).scope);
  requireCustody(store);
  const db = await openOriginLedger(directory, true);
  try {
    const head = verifySnapshot(db, scope, store);
    insist(
      priorWriterStopped?.(structuredClone(head)) === true,
      "origin_prior_writer_not_stopped",
      503,
    );
    requireLatest(store, head);
    return admit(directory, scope, store, head.ledgerId);
  } finally {
    db.close();
  }
}

export function createHostedOriginIssuer({
  ledger,
  scope: input,
  clock,
  prove,
  sign,
}: {
  ledger: OriginLedger;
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
  const { directory, scope: pinned, store } = admitted(ledger);
  insist(
    canonical(ledgerScope(scope)) === canonical(pinned),
    "origin_ledger_mismatch",
    503,
  );
  const authority = canonicalPublicKeyIdentity(installation.trust);
  const origin = hostedInstallationOrigin(scope);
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

      const db = await openOriginLedger(directory, false);
      try {
        db.exec(
          "PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE",
        );
        const previous = originCheckpoint(db, pinned);
        insist(
          previous.ledgerId === ledger.ledgerId,
          "origin_ledger_mismatch",
          503,
        );
        requireLatest(store, previous);
        current();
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
          // A previously issued operation-derived hostname is immutable too.
          // Accept it only on exact replay of an independently admitted row.
          const legacyLabel = hashJson({ operationId, authority }).slice(2, 42);
          if (row.origin === "https://c-" + legacyLabel + "." + zone)
            body.origin = row.origin;
          insist(
            row.binding === canonical(b) &&
              row.authority === authority &&
              row.name === name &&
              row.host === b.hostInstallationId &&
              row.installation === b.installationId &&
              row.community === b.communityKey &&
              row.origin === body.origin &&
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
        const next = row ? null : originCheckpoint(db, pinned);
        // A cancelled caller may stop waiting, but cancellation must not
        // strand a witnessed intent between independent staging and commit.
        current();
        const complete = next
          ? prepareOriginCommit(store, directory, previous, next)
          : null;
        db.exec("COMMIT");
        // Preserve both sides on uncertain acknowledgement. If custody
        // advanced, a retry can recover the exact receipt. Otherwise halt
        // until independently reconciled. Never advance from a retry.
        complete?.();
        current();
        return receipt;
      } finally {
        // Closing rolls back any uncommitted work.
        db.close();
      }
    },
  };
}
