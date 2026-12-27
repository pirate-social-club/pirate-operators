import { DatabaseSync } from "node:sqlite";
import { VIDEO_CONSENT } from "../../packages/community-media/contracts.ts";
import { NEW_CHOREOGRAPHY_CLIP_POLICY, PUBLIC_RETENTION_MS } from "../../packages/community-media/validation.ts";
import { LOST_LIVE, REVIEW_LIVE } from "../../services/return-hold-file.ts";

/** What the lost server had begun and nobody can finish. It runs on the databases
 * of a copy while no site has them open. Each part is one transaction and changes
 * nothing the second time, so a cut return simply runs it again. */
const has = (db: DatabaseSync, table: string) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;
function change<T>(file: string, work: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}
const count = (value: { changes: number | bigint }) => Number(value.changes);

/** The member may have withdrawn a waiting clip after this copy. Keep the
 * recording and consent as evidence, but retire its storage turn before any
 * worker can wake it. Journaled purchases and transactions still need readback. */
function holdWaitingVideos(db: DatabaseSync, now: number) {
  if (!has(db, "community_media")) return;
  const released = has(db, "dance_private_video_releases")
    ? `AND NOT EXISTS (SELECT 1 FROM dance_private_video_releases r
        WHERE r.community_id=m.community_id AND r.released_media_id=m.id)` : "";
  db.prepare(`UPDATE community_media AS m SET state='failed', revision=revision+1,
      expires_at=:expires, body=json_set(body, '$.state','failed', '$.revision',revision+1,
        '$.expiresAt',CAST(:expires AS INTEGER), '$.error',:reason, '$.returnError',:reason)
    WHERE state='publishing' AND purpose='public-feed'
      AND json_extract(body,'$.publicConsent')=1 AND json_extract(body,'$.publicationConsent')=:consent
      AND json_extract(body,'$.waitingSince') IS NOT NULL AND json_extract(body,'$.videoPost') IS NULL
      AND COALESCE(json_extract(body,'$.danceIntent'),'none')='none'
      AND json_extract(body,'$.mediaPolicyVersion') IS NOT :choreography
      AND json_type(body,'$.performance') IS NULL AND request_id NOT LIKE 'dance-release:%'
      ${released}`).run({
    expires: now + PUBLIC_RETENTION_MS, reason: "media_public_consent_required",
    consent: VIDEO_CONSENT, choreography: NEW_CHOREOGRAPHY_CLIP_POLICY.version,
  });
}

/** The paid Live that this site is signed for now, the copy it came from, and the
 * orders that the lost server had closed as too short. */
export interface PaidLiveNow { paidOwner: string; hostWallet: string; copySha256: string; closed?: string[] }

/** The community's own database. */
export function settleCommunity(file: string, now = Date.now(), live?: PaidLiveNow) {
  return change(file, (db) => {
    holdWaitingVideos(db, now);
    // A copy holds no sign-in. This does not rely on what wrote it.
    for (const table of ["community_sessions", "login_challenges"]) if (has(db, table)) db.exec(`DELETE FROM ${table}`);
    let broadcasts: string[] = [], paidWithoutBroadcast: string[] = [], payouts: string[] = [];
    if (has(db, "live_broadcasts")) {
      // Never retire a copied claim as an unpublished, retryable start.
      const open = `admission_state IN ('preparing','live')
        OR (json_valid(broadcast_json) AND json_extract(broadcast_json,'$.replayPending')=1)`;
      const events = has(db, "live_swarm_publication_events");
      if (live && has(db, "live_paid_orders")) {
        // A confirmed playlist can precede admission. Nothing in the copy
        // proves that an unconfirmed attempt stayed unused after the snapshot.
        const spent = events ? `EXISTS (SELECT 1 FROM live_broadcasts b JOIN live_swarm_publication_events e
          ON e.community_id=b.community_id AND e.broadcast_id=b.broadcast_id
          WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND e.kind='playlist' AND e.status='confirmed')` : "0";
        const changed = "(lower(o.owner)<>lower(:owner) OR lower(o.host_wallet)<>lower(:host))";
        const keys = { lost: LOST_LIVE, review: REVIEW_LIVE, owner: live.paidOwner, host: live.hostWallet };
        // A later return with another writer moves the original review, keeping
        // its first reference and any closure. Only this key settles a mismatch.
        db.prepare(`UPDATE karaoke_state SET key=:lost||substr(key,length(:review)+1)
          WHERE key IN (SELECT :review||o.nonce FROM live_paid_orders o WHERE ${changed})`).run(keys);
        db.prepare(`INSERT OR IGNORE INTO karaoke_state(key,value)
          SELECT iif(${changed},:lost,:review)||o.nonce,
            json_patch(json_object('copySha256',:copy,'payer',o.payer,'paid',json(iif(o.tx IS NULL,'false','true')),
              'settledAt',:now,'closed',json('false')), iif(${spent},'{"spent":true}','{}'))
          FROM live_paid_orders o WHERE (o.tx IS NOT NULL OR o.expires_ms>:now)
            AND NOT EXISTS(SELECT 1 FROM live_broadcasts b WHERE b.community_id=o.community_id
              AND b.setup_id=o.setup_id AND b.admission_state IN ('live','ended'))
            AND NOT EXISTS(SELECT 1 FROM karaoke_state WHERE key=:lost||o.nonce)`)
          .run({ ...keys, copy: live.copySha256, now });
        if (live.closed?.length) db.prepare(`UPDATE karaoke_state SET value=json_set(value,'$.closed',json('true'))
          WHERE key IN (SELECT :lost||value FROM json_each(:closed) UNION ALL SELECT :review||value FROM json_each(:closed))
            AND NOT COALESCE(json_extract(value,'$.closed'),0)`)
          .run({ lost: LOST_LIVE, review: REVIEW_LIVE, closed: JSON.stringify(live.closed) });
      }
      if (events) {
        // Stop delivery without erasing an outstanding dispatch marker.
        db.prepare(`UPDATE live_swarm_publication_events SET status='skipped',error=COALESCE(error,'live_replay_lost')
          WHERE status IN ('pending','uploading') AND (community_id,broadcast_id) IN
            (SELECT community_id,broadcast_id FROM live_broadcasts WHERE ${open})`).run();
        db.prepare("UPDATE live_swarm_publications SET lease_owner=NULL,lease_expires_at_ms=0 WHERE lease_owner IS NOT NULL").run();
      }
      broadcasts = (db.prepare(`UPDATE live_broadcasts SET admission_state='ended',revision=revision+1,updated_at_ms=:now,
        broadcast_json=json_set(json_remove(broadcast_json,'$.replayPending'),'$.state','ended',
          '$.endedAtMs',COALESCE(json_extract(broadcast_json,'$.endedAtMs'),:now),'$.updatedAtMs',:now,'$.replayLostAtMs',:now)
        WHERE ${open} RETURNING broadcast_id AS id`).all({ now }) as { id: string }[]).map((row) => row.id);
      if (has(db, "live_paid_orders")) paidWithoutBroadcast = (db.prepare(`SELECT o.setup_id AS id FROM live_paid_orders o
        WHERE o.tx IS NOT NULL AND NOT EXISTS(SELECT 1 FROM live_broadcasts b WHERE b.community_id=o.community_id
          AND b.setup_id=o.setup_id AND b.admission_state<>'unpublished') ORDER BY o.setup_id`).all() as { id: string }[])
        .map((row) => row.id);
    }
    if (has(db, "reward_payments")) {
      // The lost server may have sent these after the copy was made. With a time of
      // dispatch they can only be settled by what PayOnce recorded on the chain.
      db.prepare(`UPDATE reward_payments SET state='review_required',dispatch_at=COALESCE(dispatch_at,prepared_at)
        WHERE state IN ('prepared','awaiting_signature','submitted')`).run();
      payouts = (db.prepare("SELECT payment_id AS id FROM reward_payments WHERE state='review_required' ORDER BY payment_id")
        .all() as { id: string }[]).map((row) => row.id);
    }
    return { broadcasts, paidWithoutBroadcast, payouts };
  });
}

/** One Telegram store. Chats, lessons and their order stay. */
export function settleTelegram(file: string, now = Date.now()) {
  return change(file, (db) => {
    if (!has(db, "telegram_journal")) return { messages: 0, updates: 0, recordings: 0 };
    const rows = (prefix: string) => `key>='${prefix}:' AND key<'${prefix};'`;
    const set = (prefix: string, changes: string, states: string) => count(db.prepare(
      `UPDATE telegram_journal SET value=json_set(value,${changes}) WHERE ${rows(prefix)} AND json_extract(value,'$.state') ${states}`,
    ).run({ now }));
    const reason = "'$.failure','community_return'";
    const messages = set("outbox", `'$.state','cancelled',${reason},'$.resolvedAt',:now`,
      "IN ('pending','sending') OR (" + rows("outbox") + " AND json_extract(value,'$.state')='unknown' AND COALESCE(json_extract(value,'$.unrecoverable'),0)=0)");
    const updates = set("update", `'$.state','failed',${reason},'$.failedAt',:now`, "IN ('queued','processing')");
    // The copy can fall between a guest outcome and its application. Remember
    // exactly which attempt matched both locks before retiring the queues.
    const outcomes = db.prepare(`SELECT trial.key AS lesson, pending.key AS pending,
        json_extract(job.value,'$.id') AS id, json_extract(job.value,'$.state') AS state
      FROM (SELECT key,value FROM telegram_journal WHERE ${rows("lesson-pending")}) pending
      JOIN telegram_journal trial ON trial.key='trial:'||substr(pending.key,length('lesson-pending:')+1)
      JOIN telegram_journal job ON job.key='speech-job:'||json_extract(pending.value,'$')
      WHERE json_extract(trial.value,'$.state.status')='active'
        AND json_extract(trial.value,'$.state.currentAttemptId')=json_extract(pending.value,'$')
        AND json_extract(job.value,'$.id')=json_extract(pending.value,'$')
        AND json_extract(job.value,'$.lessonId')=json_extract(trial.value,'$.id')
        AND json_extract(job.value,'$.mode')='trial'
        AND (json_extract(job.value,'$.state')='assessed' OR
          (json_extract(job.value,'$.state')='settling'
            AND json_extract(job.value,'$.resolution.state')='succeeded') OR
          (json_extract(job.value,'$.state')='refused'
            AND (json_type(job.value,'$.resolution') IS NULL OR json_extract(job.value,'$.resolution.state')='refused')))`).all();
    const remember = db.prepare("INSERT OR IGNORE INTO telegram_journal(key,value) VALUES(?,json_quote(?))");
    const release = db.prepare("UPDATE telegram_journal SET value=json_set(value,'$.state.currentAttemptId',NULL) WHERE key=?");
    const clear = db.prepare("DELETE FROM telegram_journal WHERE key=?");
    for (const { lesson, pending, id, state } of outcomes) {
      // A saved grade may still be waiting for its original budget receipt.
      // Leave that state intact. Only an authorized resume can consume it.
      if (state !== "refused") {
        remember.run(`return-assessed:${id}`, lesson);
        continue;
      }
      remember.run(`return-refused:${id}`, lesson);
      release.run(lesson);
      clear.run(pending);
    }
    const recordings = set("speech-job", `'$.state','cancelled',${reason},'$.finishedAt',:now`,
      `NOT IN ('refused','applied','cancelled')
       AND NOT (json_extract(value,'$.state') IN ('assessed','settling') AND EXISTS (
         SELECT 1 FROM telegram_journal saved WHERE saved.key='return-assessed:'||substr(telegram_journal.key,length('speech-job:')+1)
       ))`);
    for (const prefix of ["update-ready", "job-ready", "lost-reply"])
      db.exec(`DELETE FROM telegram_journal WHERE ${rows(prefix)}`);
    return { messages, updates, recordings };
  });
}

/** The operator's store. Its next transaction number may be older than the chain. */
export function settleOperator(file: string, chainNonce: number) {
  if (!Number.isSafeInteger(chainNonce) || chainNonce < 0) throw Error("community_return_nonce_invalid");
  return change(file, (db) => {
    if (!has(db, "records")) return false;
    return count(db.prepare("UPDATE records SET value=:next WHERE key='op:nonce' AND CAST(value AS INTEGER)<:nonce")
      .run({ next: String(chainNonce), nonce: chainNonce })) > 0;
  });
}

/** After a return from a copy, mark every unfinished pin operation without a
 * result so nothing claims it for a new send or resets it. Its state, receipt,
 * credential binding and sending time stay untouched. */
export function settlePinJournal(file: string) {
  return change(file, (db) => {
    if (!has(db, "funded_pins")) return 0;
    db.exec(
      "CREATE TABLE IF NOT EXISTS pin_returned_doubt (operation_id TEXT PRIMARY KEY)",
    );
    return count(
      db
        .prepare(
          `INSERT OR IGNORE INTO pin_returned_doubt(operation_id)
           SELECT operation_id FROM funded_pins
           WHERE state IN ('prepared','running','uncertain') AND result_json IS NULL`,
        )
        .run(),
    );
  });
}
