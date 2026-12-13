import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import { canonicalPublicKeyIdentity } from "../deploy/linux/installed-records.ts";
import {
  bytes32,
  canonical,
  CommunityError,
  insist,
} from "../packages/community/common.ts";
import type { OriginScope } from "./hosted-name-verifier.ts";

// Ledger scope is zone-wide. The issuer checks installation keys per row.
export function ledgerScope({ zone, issuer, verifier }: OriginScope) {
  return {
    ledgerSchema: "pirate.origin-ledger/2" as const,
    zone,
    issuer: canonicalPublicKeyIdentity(issuer),
    issuerKeyId: issuer.keyId,
    verifier: canonicalPublicKeyIdentity(verifier),
    verifierKeyId: verifier.keyId,
  };
}

export interface OriginCheckpoint extends ReturnType<typeof ledgerScope> {
  schema: "pirate.origin-checkpoint/1";
  ledgerId: Hex;
  count: number;
  sha256: string;
}

// Trusted service dependency, independent of the issuer and its backups.
// Require authenticated, linearizable reads and durable compare-and-advance.
// null is only for a never-provisioned zone. Uncertainty must throw.
export interface OriginCheckpoints {
  latest(zone: string): OriginCheckpoint | null;
  // Optional offline custody records a durable independent fence before
  // commit. Its one-use completion archives the committed ledger before CAS.
  prepareCommit?(
    directory: string,
    previous: OriginCheckpoint | null,
    next: OriginCheckpoint,
  ): () => void;
  advance(previous: OriginCheckpoint | null, next: OriginCheckpoint): boolean;
}

export function requireCustody(store: OriginCheckpoints) {
  insist(
    typeof store?.latest === "function" && typeof store.advance === "function",
    "origin_checkpoints_required",
    503,
  );
}

export function requireLatest(
  store: OriginCheckpoints,
  head: OriginCheckpoint,
) {
  const latest = store.latest(head.zone);
  if (latest && latest.ledgerId === head.ledgerId && latest.count > head.count)
    throw Object.assign(new CommunityError("origin_checkpoint_mismatch", 503), {
      neededBackup: latest.sha256,
    });
  insist(
    latest && canonical(latest) === canonical(head),
    "origin_checkpoint_mismatch",
    503,
  );
}

export function prepareOriginCommit(
  store: OriginCheckpoints,
  directory: string,
  previous: OriginCheckpoint | null,
  next: OriginCheckpoint,
) {
  if (!store.prepareCommit)
    return () => acknowledgeOrigin(store, previous, next);
  const complete = store.prepareCommit(
    directory,
    structuredClone(previous),
    structuredClone(next),
  );
  insist(typeof complete === "function", "origin_checkpoint_unconfirmed", 503);
  return () => {
    complete();
    requireLatest(store, next);
  };
}

export function acknowledgeOrigin(
  store: OriginCheckpoints,
  previous: OriginCheckpoint | null,
  next: OriginCheckpoint,
) {
  insist(
    store.advance(structuredClone(previous), structuredClone(next)) === true,
    "origin_checkpoint_unconfirmed",
    503,
  );
  requireLatest(store, next);
}

export function originCheckpoint(
  db: DatabaseSync,
  scope: ReturnType<typeof ledgerScope>,
): OriginCheckpoint {
  const metadata = db.prepare("SELECT * FROM ledger LIMIT 2").all();
  insist(
    metadata.length === 1 &&
      metadata[0].id === 1 &&
      metadata[0].scope === canonical(scope),
    "origin_ledger_mismatch",
    503,
  );
  const ledgerId = bytes32(metadata[0].ledgerId);
  // Include constraints and triggers as well as the complete ordered rows.
  // Frame canonical records with newlines and stream to bound working memory.
  const hash = createHash("sha256");
  for (const row of db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
    )
    .iterate())
    hash.update(canonical({ ...row })).update("\n");
  let count = 0;
  for (const row of db
    .prepare("SELECT * FROM reservations ORDER BY operation")
    .iterate()) {
    hash.update(canonical({ ...row })).update("\n");
    count++;
  }
  return {
    schema: "pirate.origin-checkpoint/1",
    ...scope,
    ledgerId,
    count,
    sha256: hash.digest("hex"),
  };
}

export function verifySnapshot(
  db: DatabaseSync,
  scope: ReturnType<typeof ledgerScope>,
  store: OriginCheckpoints,
) {
  db.exec("BEGIN");
  insist(
    db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok",
    "origin_ledger_damaged",
    503,
  );
  const head = originCheckpoint(db, scope);
  requireLatest(store, head);
  return head;
}
