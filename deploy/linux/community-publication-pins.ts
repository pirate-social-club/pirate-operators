import type { VideoRole } from "../../packages/community-media/video-pin.ts";
import { openRemoval, removeSongPin, songFilesLost, type EarlyPinAuthority } from "./community-early-pins.ts";
import {
  bucketsGone,
  DOUBT_WAIT_MS,
  freeRefusedPin,
  REFUSAL_PAUSE_MS,
  videoHeld,
  videoPins,
  videoPinSchema,
} from "./community-video-pins.ts";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openSqliteD1 } from "./d1-sqlite.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import {
  fundedPin,
  type PinGrant,
  type PinStatus,
} from "../../packages/release/pin-operations.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";
import {
  checkPinListAccess,
  type PinIntent,
  type IpfsTransport,
} from "../../packages/community/ipfs.ts";
import { holdsPin } from "../../packages/community/pin-missing.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import type { CommunityMediaStorage } from "./community-media-storage.ts";
import {
  ownerReleaseFetch,
  type OwnerReleaseService,
} from "../../packages/release/owner-release.ts";
import { canonical, hashJson, insist } from "../../packages/community/common.ts";

/** VPS-local pin execution for community-owned publication. The component
 * accepts authorized pin work — an immutable operation identity, the grant
 * scope it spends against, the exact content intent and the approved bytes —
 * and executes it through the shared funded-pin journal with the credential
 * resolved from the community media vault. The operation is journaled before
 * any provider submission. A complete 4xx refusal with a non-empty body (other
 * than 408) keeps its receipt while uncertain, then returns to prepared after
 * REFUSAL_PAUSE_MS (ten minutes) with its receipt, sending time and credential
 * cleared so a later wake may resend with the active key. A lost reply,
 * empty-body refusal or other uncertain outcome reconciles by its expected
 * root, and only returns to prepared after DOUBT_WAIT_MS (LATE_ADD_MS plus ten
 * minutes) when Filebase explicitly reports that root missing and no removal,
 * bucket loss or key rotation intervened (clearing receipt and sending time
 * while keeping its credential so a later wake sends into that same active
 * key). Confirmation requires both the retained pin and independent public
 * retrieval of the exact bytes.
 *
 * The token plaintext exists only inside the vault's useToken callback scope.
 * Nothing here writes it to the journal, a log or an evidence record, and the
 * journal file itself is harmless to retain: it holds operation state,
 * content digests and provider receipts, never secrets. */
export interface CommunityPinExecutorInputs {
  /** Private state root the installation owns; the journal database lives in
   * a dedicated child created mode 0700. */
  stateRoot: string;
  vault: CommunityMediaStorage;
  lease: OperationLease;
  installationId: string;
  send?: IpfsTransport;
  /** Milliseconds; when a removal without an answer is over. */
  now?: () => number;
}

const SCHEMA = `
${videoPinSchema}
CREATE TABLE IF NOT EXISTS pin_credentials (
  operation_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation>0)
);
CREATE TABLE IF NOT EXISTS pin_adds_sent (
  operation_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pin_returned_doubt (
  operation_id TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS pin_buckets_gone (
  through INTEGER PRIMARY KEY CHECK(through>0), noted_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pin_installation (
  id INTEGER PRIMARY KEY CHECK(id=1), installation_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS moderation_request_nonces (
  community_id TEXT NOT NULL, nonce TEXT NOT NULL, wire_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL, PRIMARY KEY(community_id,nonce)
);
CREATE TABLE IF NOT EXISTS owner_budget_windows (
  scope TEXT PRIMARY KEY, valid_from INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  limits_sha256 TEXT NOT NULL, CHECK(valid_from<expires_at)
);
CREATE TABLE IF NOT EXISTS owner_releases (
  job_id TEXT PRIMARY KEY, release_key TEXT NOT NULL UNIQUE, owner_scope TEXT NOT NULL,
  request_hash TEXT NOT NULL, context_json TEXT NOT NULL, admission_sha256 TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS funded_pins (
  operation_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  grant_hash TEXT NOT NULL,
  intent_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('prepared','running','uncertain','confirmed')),
  provider_receipt_json TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS spending_budgets (
  scope TEXT NOT NULL,
  period TEXT NOT NULL,
  asset TEXT NOT NULL,
  ceiling TEXT NOT NULL,
  reserved TEXT NOT NULL DEFAULT '0',
  spent TEXT NOT NULL DEFAULT '0',
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope,period,asset)
);
CREATE TABLE IF NOT EXISTS spending_reservations (
  reservation_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  period TEXT NOT NULL,
  asset TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  amount TEXT NOT NULL,
  actual TEXT,
  status TEXT NOT NULL CHECK(status IN ('reserved','settled')),
  PRIMARY KEY(reservation_id,scope,period,asset),
  FOREIGN KEY(scope,period,asset) REFERENCES spending_budgets(scope,period,asset)
);
CREATE TABLE IF NOT EXISTS transaction_guards (
  guard_id TEXT PRIMARY KEY,
  valid INTEGER NOT NULL CHECK(valid=1)
);
`;

export interface CommunityPinJournalView {
  operationId: string;
  state: "prepared" | "running" | "uncertain" | "confirmed";
  grantHash: string;
  requestHash: string;
  intent: unknown;
  result: unknown;
  providerReceipt: unknown;
}

export type VideoPinDispatch = (
  operationId: string,
  grant: PinGrant,
  intent: PinIntent,
  bytes: Uint8Array,
  mode: "execute" | "reconcile",
  beforeAdd?: () => Promise<void>,
  allowLateReset?: boolean,
  beforeSendSync?: () => void,
) => Promise<PinStatus>;

export interface CommunityPinExecutor {
  video: ReturnType<typeof videoPins>;
  /** Whether the storage in use has the file of a video. Changes nothing. */
  held(request: Request, config: Parameters<typeof videoHeld>[3]): Promise<Response>;
  /** Execute or reconcile one immutable pin operation. Execute mode journals
   * and submits; reconcile mode never submits and reports absent for an
   * unknown operation. Both modes confirm through the same retention and
   * independent retrieval proof. */
  pin(
    operationId: string,
    grant: PinGrant,
    intent: PinIntent,
    bytes: Uint8Array,
    mode: "execute" | "reconcile",
    beforeAdd?: () => Promise<void>,
  ): Promise<PinStatus>;
  release(
    request: Request,
    authority: Pick<
      OwnerReleaseService,
      "origin" | "ownerGrant" | "pairings" | "currentConfiguration"
    > & { catalog: NonNullable<OwnerReleaseService["catalog"]> },
    beforePurchase: () => Promise<void>,
  ): Promise<Response>;
  /** Takes back one file of a song that ended before it could be posted. */
  remove(request: Request, authority: EarlyPinAuthority): Promise<Response>;
  /** Whether a file of a song was in a bucket that is gone. */
  lost(request: Request, authority: EarlyPinAuthority): Promise<Response>;
  /** Whether a song or video pin was refused with HTTP 402 (storage plan full)
   * and posts are still waiting. Null once a pin succeeds or nothing waits. */
  storagePlanFull(): Promise<number | null>;
  /** Non-secret journal observation for evidence and service readback. */
  journal(operationId: string): Promise<CommunityPinJournalView | null>;
  close(): Promise<void>;
}

export async function openCommunityPinExecutor(
  input: CommunityPinExecutorInputs,
): Promise<CommunityPinExecutor> {
  await input.lease.assertHeld();
  assert.equal(input.installationId, input.lease.installationId);
  const root = resolve(input.stateRoot);
  await privateDirectory(root);
  const directory = resolve(root, "community-pin-journal");
  await mkdir(directory, { mode: 0o700, recursive: false }).catch(
    (error: { code?: string }) => {
      if (error?.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(directory);
  const file = join(directory, "pin-journal.sqlite");
  const db = openSqliteD1(file);
  try {
    for (const statement of SCHEMA.split(";")
      .map((part) => part.trim())
      .filter(Boolean))
      await db.exec(statement);
    await db
      .prepare(
        "INSERT INTO pin_installation VALUES(1,?) ON CONFLICT DO NOTHING",
      )
      .bind(input.installationId)
      .run();
    assert.equal(
      await db
        .prepare("SELECT installation_id FROM pin_installation WHERE id=1")
        .first("installation_id"),
      input.installationId,
    );
    await bucketsGone(db as unknown as D1Database, input);
  } catch (error) {
    db.close();
    throw error;
  }
  const send = input.send ?? ((request: Request) => fetch(request));
  let closed = false;
  // One root can belong to several songs. An add and a removal never overlap,
  // so no removal takes away what an add has just stored.
  let adding = 0;
  let removing: Promise<unknown> | undefined;
  const inFlight = new Map<string, number>();
  const nowMs = () => (input.now ?? Date.now)();
  const d1 = db as unknown as D1Database;
  let storagePlanFullAt: number | null | undefined;
  const readStoragePlanFull = async (): Promise<number | null> => {
    const row = await db
      .prepare(
        `SELECT MIN(COALESCE(s.sent_at, f.created_at)) AS at
         FROM funded_pins f
         LEFT JOIN pin_adds_sent s ON s.operation_id = f.operation_id
         WHERE f.state IN ('running', 'uncertain')
           AND f.result_json IS NULL
           AND json_extract(f.provider_receipt_json, '$.status') = 402
           AND NOT EXISTS (SELECT 1 FROM video_pin_removals r WHERE r.operation_id = f.operation_id)
           AND NOT EXISTS (SELECT 1 FROM pin_returned_doubt d WHERE d.operation_id = f.operation_id)
           AND NOT EXISTS (SELECT 1 FROM pin_credentials c WHERE c.operation_id = f.operation_id AND c.generation <= COALESCE((SELECT max(through) FROM pin_buckets_gone), 0))`,
      )
      .first<{ at: number | null }>();
    return typeof row?.at === "number" && Number.isSafeInteger(row.at) && row.at > 0 ? row.at : null;
  };
  const pinFor = (role?: VideoRole): VideoPinDispatch =>
    async (...args) => {
      while (removing) await removing.catch(() => {});
      adding++;
      try {
        return await pinUnlocked(role)(...args);
      } finally {
        adding--;
      }
    };
  const pinUnlocked = (role?: VideoRole): VideoPinDispatch =>
    async (
      operationId,
      grant,
      intent,
      bytes,
      mode,
      beforeAdd,
      allowLateReset = true,
      beforeSendSync,
    ) => {
      await input.lease.assertHeld();
      assert(!closed, "community_pin_executor_closed");
      assert(bytes.length > 0, "community_pin_bytes_required");
      const requestHash = hashJson({ grant, intent });
      // A song with a file in a bucket that is gone can never be posted whole.
      // The grant names the song, so this also finds its other files.
      const goneThrough = (await bucketsGone(d1, input)).through;
      if (role === undefined && goneThrough) {
        const { results: inGone } = await db
          .prepare(
            `SELECT f.provider_receipt_json,f.result_json FROM funded_pins f
             JOIN pin_credentials c ON c.operation_id=f.operation_id
             WHERE f.grant_hash=? AND f.state<>'prepared' AND c.generation<=?`,
          )
          .bind(grant.sha256, goneThrough)
          .all<{ provider_receipt_json: string | null; result_json: string | null }>();
        if (
          inGone.some(
            (r) =>
              r.result_json !== null ||
              pinRefusalStatus(r.provider_receipt_json) === null,
          )
        )
          return { state: "lost" };
      }
      const generationForOperation = () =>
        db
          .prepare(
            "SELECT generation FROM pin_credentials WHERE operation_id=?",
          )
          .bind(operationId)
          .first<number>("generation");
      const storedGeneration = await generationForOperation();
      const prior = await db
        .prepare(
          "SELECT request_hash,grant_hash,intent_json,state,provider_receipt_json,result_json FROM funded_pins WHERE operation_id=?",
        )
        .bind(operationId)
        .first<{
          request_hash: string;
          grant_hash: string;
          intent_json: string;
          state: string;
          provider_receipt_json: string | null;
          result_json: string | null;
        }>();
      const recordFirstLook = async (expectedReceipt: string | null) => {
        await db
          .prepare(
            `INSERT INTO pin_adds_sent(operation_id,sent_at)
             SELECT ?,? WHERE EXISTS(
               SELECT 1 FROM funded_pins
               WHERE operation_id=? AND request_hash=?
                 AND state IN ('running','uncertain')
                 AND result_json IS NULL
                 AND provider_receipt_json IS ?
             ) ON CONFLICT DO NOTHING`,
          )
          .bind(
            operationId,
            nowMs(),
            operationId,
            requestHash,
            expectedReceipt,
          )
          .run();
        return db
          .prepare("SELECT sent_at FROM pin_adds_sent WHERE operation_id=?")
          .bind(operationId)
          .first<number>("sent_at");
      };
      const returnedDoubt =
        prior !== null &&
        (await db
          .prepare("SELECT 1 FROM pin_returned_doubt WHERE operation_id=?")
          .bind(operationId)
          .first()) !== null;
      const priorMatches =
        prior !== null &&
        prior.request_hash === requestHash &&
        prior.grant_hash === grant.sha256 &&
        prior.intent_json === canonical(intent);
      // A definite 4xx refusal (non-empty body, not 408) stored nothing. After
      // REFUSAL_PAUSE_MS it returns to prepared and drops its old credential
      // binding so a later wake may send with the site's active key.
      if (
        !returnedDoubt &&
        priorMatches &&
        prior.result_json === null &&
        pinRefusalStatus(prior.provider_receipt_json) !== null &&
        (prior.state === "uncertain" ||
          (!inFlight.has(operationId) && prior.state === "running"))
      ) {
        const sentAt = await recordFirstLook(prior.provider_receipt_json);
        if (
          allowLateReset &&
          sentAt !== null &&
          nowMs() - sentAt >= REFUSAL_PAUSE_MS
        ) {
          const freed = await freeRefusedPin(
            d1,
            operationId,
            requestHash,
            sentAt,
            !inFlight.has(operationId),
          );
          if (freed)
            return mode === "reconcile"
              ? { state: "absent" }
              : { state: "prepared" };
        }
        return { state: "uncertain" };
      }
      if (returnedDoubt && prior?.state === "prepared")
        return { state: "uncertain" };
      const hadPriorDispatch = prior !== null && prior.state !== "prepared";
      const active = await input.vault.status();
      // An in-doubt row freed after DOUBT_WAIT_MS keeps its original generation
      // in pin_credentials and may only retry into that same active key.
      const boundPrepared =
        prior?.state === "prepared" && storedGeneration !== null;
      if (boundPrepared) {
        if (role === undefined && goneThrough && storedGeneration <= goneThrough)
          return { state: "lost" };
        if (
          !active ||
          active.observation.outcome !== "ok" ||
          active.generation !== storedGeneration ||
          (goneThrough > 0 && storedGeneration <= goneThrough)
        )
          return { state: "uncertain" };
      }
      if (mode === "reconcile" && (!prior || prior.state === "prepared"))
        return { state: "absent" };
      if (!prior || prior.state === "prepared")
        insist(
          active?.observation.outcome === "ok",
          "community_storage_access_unconfirmed",
          503,
        );
      // A dispatched operation from the older journal has no generation column.
      // It can only be attributed if this vault has never rotated.
      if (prior && prior.state !== "prepared" && storedGeneration === null)
        insist(
          active?.generation === 1,
          "community_pin_generation_unknown",
          409,
        );
      const generation = boundPrepared
        ? storedGeneration
        : prior?.state === "prepared"
          ? active?.generation
          : (storedGeneration ?? active?.generation);
      insist(generation, "community_storage_access_unconfirmed", 503);
      const capture = async () => {
        await db
          .prepare(
            "INSERT INTO pin_credentials VALUES(?,?) ON CONFLICT DO NOTHING",
          )
          .bind(operationId, generation)
          .run();
        insist(
          (await generationForOperation()) === generation,
          "community_pin_generation_changed",
          409,
        );
      };
      if (prior && prior.state !== "prepared" && storedGeneration === null)
        await capture();
      return input.vault.useToken(async (token): Promise<PinStatus> => {
        if (
          !returnedDoubt &&
          priorMatches &&
          (prior.state === "uncertain" ||
            (!inFlight.has(operationId) && prior.state === "running")) &&
          prior.result_json === null &&
          pinRefusalStatus(prior.provider_receipt_json) === null
        ) {
          const sentAt = await recordFirstLook(prior.provider_receipt_json);
          if (
            allowLateReset &&
            sentAt !== null &&
            nowMs() - sentAt >= DOUBT_WAIT_MS &&
            !(goneThrough > 0 && generation <= goneThrough)
          ) {
            const live = await input.vault.status();
            const removed = await db
              .prepare("SELECT 1 FROM video_pin_removals WHERE operation_id=?")
              .bind(operationId)
              .first();
            if (
              !removed &&
              live?.generation === generation &&
              live.observation.outcome === "ok" &&
              !(await openRemoval(d1, intent.uri, nowMs()))
            ) {
              const held = await holdsPin(
                ipfsUri(intent.uri).slice(7),
                token,
                send,
              );
              if (held === "missing") {
                const liveAfter = await input.vault.status();
                if (
                  liveAfter?.generation !== generation ||
                  liveAfter.observation.outcome !== "ok" ||
                  (await openRemoval(d1, intent.uri, nowMs()))
                )
                  return { state: "uncertain" };
                const states = inFlight.has(operationId)
                  ? "('uncertain')"
                  : "('running','uncertain')";
                const reset = await db.batch([
                  db
                    .prepare(
                      `UPDATE funded_pins SET state='prepared',provider_receipt_json=NULL
                       WHERE operation_id=? AND request_hash=? AND state IN ${states} AND result_json IS NULL
                         AND provider_receipt_json IS ?
                         AND EXISTS(SELECT 1 FROM pin_adds_sent s WHERE s.operation_id=funded_pins.operation_id AND s.sent_at=?)
                         AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=funded_pins.operation_id)
                         AND NOT EXISTS(SELECT 1 FROM pin_returned_doubt d WHERE d.operation_id=funded_pins.operation_id)`,
                    )
                    .bind(
                      operationId,
                      requestHash,
                      prior.provider_receipt_json,
                      sentAt,
                    ),
                  db
                    .prepare(
                      `DELETE FROM pin_adds_sent
                       WHERE operation_id=? AND sent_at=?
                         AND EXISTS(SELECT 1 FROM funded_pins f WHERE f.operation_id=? AND f.state='prepared' AND f.provider_receipt_json IS NULL AND f.result_json IS NULL)`,
                    )
                    .bind(operationId, sentAt, operationId),
                ]);
                if (reset[0]!.meta.changes === 1)
                  return mode === "reconcile"
                    ? { state: "absent" }
                    : { state: "prepared" };
                return { state: "uncertain" };
              }
            }
          }
        }
        let refusal: { error: unknown } | undefined;
        inFlight.set(operationId, (inFlight.get(operationId) ?? 0) + 1);
        let result: PinStatus;
        try {
          result = await fundedPin(
            d1,
            operationId,
            grant,
            intent,
            bytes,
            token,
            async (request) => {
              const isAdd = new URL(request.url).pathname === "/api/v0/add";
              if (isAdd) {
                try {
                  const checkGeneration = async () => {
                    await input.lease.assertHeld();
                    const live = await input.vault.status();
                    insist(
                      live?.generation === generation &&
                        live.observation.outcome === "ok",
                      "community_storage_access_unconfirmed",
                      503,
                    );
                  };
                  await checkGeneration();
                  await beforeAdd?.();
                  await checkGeneration();
                  // Final synchronous check after the last await, directly before the bytes leave.
                  insist(
                    db
                      .prepare(
                        "SELECT 1 FROM video_pin_removals WHERE operation_id=?",
                      )
                      .bind(operationId)
                      .allSync().results.length === 0,
                    role === undefined
                      ? "community_pin_removed"
                      : "video_pin_withdrawn",
                    409,
                  );
                  beforeSendSync?.();
                } catch (error) {
                  refusal = { error };
                  throw error;
                }
              }
              const response = await send(request);
              if (isAdd) {
                if (response.status === 402) {
                  if (storagePlanFullAt === undefined) storagePlanFullAt = await readStoragePlanFull();
                  storagePlanFullAt ??= nowMs();
                } else if (response.ok) {
                  storagePlanFullAt = null;
                }
              }
              return response;
            },
            mode,
            async () => {
              // A removal whose answer was lost can still arrive, and would take
              // this file away. Nothing is sent before it is over.
              insist(
                !(await openRemoval(d1, intent.uri, nowMs())),
                "community_pin_removal_open",
                503,
              );
              const live = await input.vault.status();
              insist(
                live?.generation === generation &&
                  live.observation.outcome === "ok" &&
                  (await checkPinListAccess(token, send)).state === "ok",
                "community_storage_access_unconfirmed",
                503,
              );
              // Commit bucket selection, send time and exclusive add ownership in one transaction.
              const claimable =
                "EXISTS(SELECT 1 FROM funded_pins WHERE operation_id=? AND state='prepared' AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=funded_pins.operation_id) AND NOT EXISTS(SELECT 1 FROM pin_returned_doubt d WHERE d.operation_id=funded_pins.operation_id))";
              const rows = await db.batch([
                db
                  .prepare(
                    `INSERT INTO pin_credentials(operation_id,generation)
                SELECT ?,? WHERE ${claimable}
                ON CONFLICT(operation_id) DO UPDATE SET generation=excluded.generation`,
                  )
                  .bind(operationId, generation, operationId),
                db
                  .prepare(
                    `INSERT INTO pin_adds_sent(operation_id,sent_at)
                SELECT ?,? WHERE ${claimable}
                ON CONFLICT(operation_id) DO UPDATE SET sent_at=excluded.sent_at`,
                  )
                  .bind(operationId, nowMs(), operationId),
                db
                  .prepare(
                    `UPDATE funded_pins SET state='running',provider_receipt_json=NULL
                WHERE operation_id=? AND state='prepared'
                  AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=funded_pins.operation_id)
                  AND NOT EXISTS(SELECT 1 FROM pin_returned_doubt d WHERE d.operation_id=funded_pins.operation_id)
                RETURNING operation_id`,
                  )
                  .bind(operationId),
              ]);
              if (rows[2]!.results.length !== 1) return false;
              insist(
                (await generationForOperation()) === generation,
                "community_pin_generation_changed",
                409,
              );
              return true;
            },
          );
        } finally {
          const left = (inFlight.get(operationId) ?? 1) - 1;
          if (left <= 0) inFlight.delete(operationId);
          else inFlight.set(operationId, left);
        }
        if (refusal) {
          // This caller owned the claim and never invoked the provider transport.
          const restore = `UPDATE funded_pins SET state='prepared' WHERE operation_id=?
            AND state='uncertain' AND provider_receipt_json IS NULL`;
          const restored =
            "EXISTS(SELECT 1 FROM funded_pins WHERE operation_id=? AND state='prepared' AND provider_receipt_json IS NULL AND result_json IS NULL)";
          if (storedGeneration === null && !hadPriorDispatch) {
            // Only release this call's new credential and send time if the
            // preceding update restored the unsent add in this same transaction.
            await db.batch([
              db.prepare(restore + " AND result_json IS NULL").bind(operationId),
              db
                .prepare(
                  `DELETE FROM pin_credentials WHERE operation_id=? AND generation=? AND ${restored}`,
                )
                .bind(operationId, generation, operationId),
              db
                .prepare(
                  `DELETE FROM pin_adds_sent WHERE operation_id=? AND ${restored}`,
                )
                .bind(operationId, operationId),
            ]);
          } else {
            await db.batch([
              db.prepare(restore + " AND result_json IS NULL").bind(operationId),
              db
                .prepare(
                  `DELETE FROM pin_adds_sent WHERE operation_id=? AND ${restored}`,
                )
                .bind(operationId, operationId),
            ]);
          }
          throw refusal.error;
        }
        if (!returnedDoubt && result.state === "uncertain") {
          const current = await db
            .prepare(
              "SELECT state,provider_receipt_json,result_json FROM funded_pins WHERE operation_id=?",
            )
            .bind(operationId)
            .first<{
              state: string;
              provider_receipt_json: string | null;
              result_json: string | null;
            }>();
          if (
            current &&
            (current.state === "uncertain" || current.state === "running") &&
            current.result_json === null
          )
            await recordFirstLook(current.provider_receipt_json);
        }
        return result;
      }, generation);
    };
  const executor: CommunityPinExecutor = {
    video: videoPins(db as unknown as D1Database, input, send, pinFor),
    held: (request, config) => videoHeld(input, send, request, config),
    pin: pinFor(),
    async release(request, authority, beforePurchase) {
      await input.lease.assertHeld();
      // Catalog releases read the sealed audio from the authenticated community source.
      return ownerReleaseFetch(request, db as unknown as D1Database, null, {
        ...authority,
        acrEndpoint: "",
        beforeLocalPurchase: beforePurchase,
        localPin: executor.pin,
      });
    },
    async remove(request, authority) {
      await input.lease.assertHeld();
      // The site asks again; nobody waits for this.
      insist(!adding && !removing, "early_pin_removal_busy", 503);
      const work = removeSongPin(db as unknown as D1Database, input, send, request, authority);
      removing = work;
      try {
        return await work;
      } finally {
        removing = undefined;
      }
    },
    async lost(request, authority) {
      await input.lease.assertHeld();
      return songFilesLost(db as unknown as D1Database, input, request, authority);
    },
    async storagePlanFull() {
      if (closed) return null;
      if (storagePlanFullAt === undefined) storagePlanFullAt = await readStoragePlanFull();
      if (storagePlanFullAt === null) return null;
      const waiting = await db
        .prepare(
          `SELECT 1 AS one FROM funded_pins f
           WHERE f.state IN ('prepared', 'running', 'uncertain')
             AND f.result_json IS NULL
             AND NOT EXISTS (SELECT 1 FROM video_pin_removals r WHERE r.operation_id = f.operation_id)
             AND NOT EXISTS (SELECT 1 FROM pin_returned_doubt d WHERE d.operation_id = f.operation_id)
             AND NOT EXISTS (SELECT 1 FROM pin_credentials c WHERE c.operation_id = f.operation_id AND c.generation <= COALESCE((SELECT max(through) FROM pin_buckets_gone), 0))
           LIMIT 1`,
        )
        .first<{ one: number }>();
      if (!waiting) {
        storagePlanFullAt = null;
        return null;
      }
      return storagePlanFullAt;
    },
    async journal(operationId) {
      await input.lease.assertHeld();
      const row = await db
        .prepare("SELECT * FROM funded_pins WHERE operation_id=?")
        .bind(operationId)
        .first<Record<string, unknown>>();
      if (!row) return null;
      return {
        operationId,
        state: row.state as CommunityPinJournalView["state"],
        grantHash: String(row.grant_hash),
        requestHash: String(row.request_hash),
        intent: row.intent_json ? JSON.parse(String(row.intent_json)) : null,
        result: row.result_json ? JSON.parse(String(row.result_json)) : null,
        providerReceipt: row.provider_receipt_json
          ? JSON.parse(String(row.provider_receipt_json))
          : null,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  return executor;
}
