import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import {
  assertIndependentTrustAnchors,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import {
  bytes32,
  canonical,
  insist,
  publicId,
} from "../packages/community/common.ts";
import {
  originScope,
  verifiedBody,
  type OriginScope,
} from "./hosted-name-verifier.ts";
import {
  acknowledgeOrigin,
  ledgerScope,
  originCheckpoint,
  requireLatest,
  type OriginCheckpoint,
  type OriginCheckpoints,
} from "./hosted-origin-ledger.ts";

export interface ArchiveTransition {
  stageId: Hex;
  previous: OriginCheckpoint | null;
  next: OriginCheckpoint;
}

interface Query {
  schema: "pirate.origin-witness/1";
  zone: string;
  nonce: Hex;
}

// Separately provisioned, durable and linearizable. Stage compares the exact
// retained head and appends once. A read always challenges the CURRENT tip.
export interface ArchiveWitness {
  trust: TrustAnchor;
  stage(change: ArchiveTransition): void;
  // Verify the operator signature, stopped writer, abandonment action and
  // exact current stage. Append the decision without deleting any history.
  // The effective tip becomes the predecessor only for this failed stage.
  abandon(decision: SignedRecord<Confirmation>): void;
  read(
    query: Query,
  ): SignedRecord<Query & { transition: ArchiveTransition | null }>;
}

interface Confirmation extends ArchiveTransition {
  schema: "pirate.origin-reconcile/1";
  nonce: Hex;
  writerStopped: boolean;
  action: "reconcile" | "abandon";
  noReceiptReleased: boolean;
}

function checkPath(path: string, file = false) {
  const info = lstatSync(path);
  insist(
    realpathSync(path) === path &&
      info.uid === process.getuid!() &&
      !(info.mode & 0o077) &&
      (file ? info.isFile() && info.nlink === 1 : info.isDirectory()),
    "origin_archive_path_invalid",
    503,
  );
}

function sync(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Opt-in offline profile. The archive must be an independently provisioned
// private volume. A different pathname alone cannot establish failure isolation.
export function archivedOriginCustody({
  directory,
  archive,
  scope: input,
  checkpoints,
  witness,
  operator: operatorInput,
}: {
  directory: string;
  archive: string;
  scope: OriginScope;
  checkpoints: OriginCheckpoints;
  witness: ArchiveWitness;
  operator: TrustAnchor;
}) {
  const { scope, kinds } = originScope(input);
  const pinned = ledgerScope(scope);
  const { zone } = scope;
  const trust = structuredClone(witness.trust),
    operator = structuredClone(operatorInput);
  assertIndependentTrustAnchors(trust, operator);
  for (const key of [
    scope.issuer,
    scope.verifier,
    scope.installation.trust,
    ...kinds.map((k) => scope.authorities[k]!),
  ]) {
    assertIndependentTrustAnchors(key, trust);
    assertIndependentTrustAnchors(key, operator);
  }
  checkPath(directory);
  checkPath(archive);
  insist(
    !(directory + sep).startsWith(archive + sep) &&
      !(archive + sep).startsWith(directory + sep),
    "origin_archive_path_invalid",
    503,
  );

  function observe() {
    const query: Query = {
      schema: "pirate.origin-witness/1",
      zone,
      nonce: publicId(),
    };
    const record = structuredClone(witness.read(structuredClone(query)));
    const body = verifiedBody(record, trust);
    const { transition } = body;
    insist(
      canonical(body) === canonical({ ...query, transition }),
      "origin_witness_unconfirmed",
      503,
    );
    if (transition) {
      const { previous, next } = transition;
      insist(
        bytes32(transition.stageId) &&
          next.zone === zone &&
          Number.isSafeInteger(next.count) &&
          next.count >= 0 &&
          /^[0-9a-f]{64}$/.test(next.sha256) &&
          (previous === null
            ? next.count === 0
            : previous.zone === zone &&
              /^[0-9a-f]{64}$/.test(previous.sha256) &&
              previous.ledgerId === next.ledgerId &&
              previous.count + 1 === next.count),
        "origin_witness_unconfirmed",
        503,
      );
    }
    return transition;
  }

  function inspect(path: string, head: OriginCheckpoint, copy = false) {
    checkPath(path);
    const file = join(path, "origins.sqlite");
    checkPath(file, true);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec("BEGIN");
      insist(
        db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check ===
          "ok" && canonical(originCheckpoint(db, pinned)) === canonical(head),
        "origin_archive_mismatch",
        503,
      );
      if (copy) return db.serialize();
    } finally {
      db.close();
    }
  }

  function verifyBackup(head: OriginCheckpoint) {
    insist(
      /^[0-9a-f]{64}$/.test(head.sha256),
      "origin_backup_unconfirmed",
      503,
    );
    checkPath(archive);
    const dest = join(archive, head.sha256);
    insist(existsSync(dest), "origin_backup_unconfirmed", 503);
    inspect(dest, head);
  }

  function retain(head: OriginCheckpoint) {
    checkPath(archive);
    const dest = join(archive, head.sha256);
    if (!existsSync(dest)) {
      const bytes = inspect(directory, head, true)!;
      const stage = join(archive, ".pending-" + publicId());
      mkdirSync(stage, { mode: 0o700 });
      const file = join(stage, "origins.sqlite");
      writeFileSync(file, bytes, { flag: "wx", mode: 0o600, flush: true });
      sync(stage);
      inspect(stage, head);
      renameSync(stage, dest);
    }
    sync(archive);
    verifyBackup(head);
  }

  function requireTransition(change: ArchiveTransition) {
    insist(
      canonical(observe()) === canonical(change) &&
        canonical(checkpoints.latest(zone)) === canonical(change.previous),
      "origin_archive_pending",
      503,
    );
  }

  function finish(change: ArchiveTransition) {
    requireTransition(change);
    sync(directory);
    retain(change.next);
    inspect(directory, change.next);
    requireTransition(change);
    acknowledgeOrigin(checkpoints, change.previous, change.next);
  }

  const store: OriginCheckpoints = {
    latest(requested) {
      insist(requested === zone, "origin_ledger_mismatch", 503);
      const head = structuredClone(checkpoints.latest(zone));
      const change = observe();
      insist(
        canonical(head) === canonical(change?.next ?? null),
        "origin_archive_pending",
        503,
      );
      if (head) verifyBackup(head);
      return head;
    },
    // No unguarded compare-and-advance through this handle.
    advance: () => false,
    prepareCommit(path, previous, next) {
      insist(path === directory, "origin_archive_writer_changed", 503);
      insist(
        canonical(store.latest(zone)) === canonical(previous),
        "origin_archive_pending",
        503,
      );
      const change = structuredClone({ stageId: publicId(), previous, next });
      witness.stage(structuredClone(change));
      requireTransition(change);
      let used = false;
      return () => {
        insist(!used, "origin_archive_pending", 503);
        used = true;
        finish(change);
      };
    },
  };

  // Never called on retry. An independent operator must fence the writer,
  // authenticate both exact heads and authorize this single transition.
  type Authorize = (query: Confirmation) => SignedRecord<Confirmation>;
  function decision(
    change: ArchiveTransition,
    action: Confirmation["action"],
    authorize: Authorize,
  ) {
    const query: Confirmation = {
      ...change,
      schema: "pirate.origin-reconcile/1",
      action,
      nonce: publicId(),
      writerStopped: true,
      noReceiptReleased: true,
    };
    const response = structuredClone(authorize(structuredClone(query)));
    insist(
      canonical(verifiedBody(response, operator)) === canonical(query),
      "origin_reconciliation_refused",
      503,
    );
    requireTransition(change);
    return response;
  }

  function pending() {
    const change = observe();
    insist(change, "origin_reconciliation_refused", 503);
    requireTransition(change);
    if (change.previous) verifyBackup(change.previous);
    return change;
  }

  function reconcile(authorize: Authorize) {
    const change = pending();
    inspect(directory, change.next);
    decision(change, "reconcile", authorize);
    finish(change);
    requireLatest(store, change.next);
  }

  function checkUncommitted({ previous, next }: ArchiveTransition) {
    checkPath(archive);
    checkPath(directory);
    insist(
      !lstatSync(join(archive, next.sha256), { throwIfNoEntry: false }),
      "origin_abandon_refused",
      503,
    );
    if (previous) {
      inspect(directory, previous);
    } else {
      // Failed genesis must leave only an empty original. Preserve it for
      // investigation and provision separately after signed abandonment.
      const file = join(directory, "origins.sqlite");
      checkPath(file, true);
      insist(lstatSync(file).size === 0, "origin_abandon_refused", 503);
    }
  }

  // The independent operator must establish that this stage never released
  // a receipt. A missing writer or an intact committed next head is not a
  // rollback. No checkpoint, reservation, file or past witness event is edited.
  function abandon(authorize: Authorize) {
    const change = pending();
    checkUncommitted(change);
    const signed = decision(change, "abandon", authorize);
    checkUncommitted(change);
    requireTransition(change);
    witness.abandon(signed);
    insist(
      canonical(store.latest(zone)) === canonical(change.previous),
      "origin_archive_pending",
      503,
    );
  }
  return { store: Object.freeze(store), reconcile, abandon };
}
