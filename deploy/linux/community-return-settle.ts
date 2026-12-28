import { DatabaseSync } from "node:sqlite";
import { VIDEO_CONSENT } from "../../packages/community-media/contracts.ts";
import { PUBLIC_RETENTION_MS } from "../../packages/community-media/validation.ts";
import { LOST_LIVE, REVIEW_LIVE } from "../../services/return-hold-file.ts";
import { profileMediaHoldKey } from "../../packages/community-profile/store.ts";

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

/** The member may have withdrawn a pending public clip or New Dance routine after
 * this copy, whether queued, processing, waiting for storage, or awaiting publisher
 * funds or fees. Keep the recording, consent and any pin intent as evidence, retire
 * dead worker leases and storage turns, and hold before any worker or wallet refill
 * can publish it. One that was signed and not yet noted as sent keeps its row and
 * journal, and is only marked: the lost server may have posted or removed it since.
 * Operations noted as sent, submitted transactions, private Dance review,
 * performance clips and released Dance records stay untouched here. */
function holdWaitingVideos(db: DatabaseSync, now: number) {
  if (!has(db, "community_media")) return;
  const released = has(db, "dance_private_video_releases")
    ? `AND NOT EXISTS (SELECT 1 FROM dance_private_video_releases r
        WHERE r.community_id=m.community_id AND r.released_media_id=m.id)` : "";
  db.prepare(`UPDATE community_media AS m SET state='failed', revision=revision+1,
      expires_at=:expires, body=json_remove(json_set(body, '$.state','failed', '$.revision',revision+1,
        '$.expiresAt',CAST(:expires AS INTEGER), '$.error',:reason, '$.returnError',:reason),
        '$.claim', '$.interruptedClaim', '$.leaseUntil', '$.waitingSince')
    WHERE state IN ('queued','processing','publishing') AND purpose='public-feed'
      AND json_extract(body,'$.publicConsent')=1 AND json_extract(body,'$.publicationConsent')=:consent
      AND json_extract(body,'$.videoPost.operation') IS NULL
      AND json_extract(body,'$.videoPost.unsentCreate') IS NULL
      AND json_extract(body,'$.videoPost.transactionHash') IS NULL
      AND json_type(body,'$.performance') IS NULL AND request_id NOT LIKE 'dance-release:%'
      ${released}`).run({
    expires: now + PUBLIC_RETENTION_MS, reason: "media_public_consent_required",
    consent: VIDEO_CONSENT,
  });
  // The first mark stands: what a later look added to it must survive a repeat.
  if (has(db, "karaoke_state"))
    db.prepare(`INSERT OR IGNORE INTO karaoke_state(key,value)
      SELECT 'communityReturn:video:'||m.community_id||':'||m.id,
        json_object('preparedJson',json_extract(m.body,'$.videoPost.operation.prepared_json'))
      FROM community_media AS m
      WHERE m.state IN ('queued','processing','publishing') AND m.purpose='public-feed'
        AND json_extract(m.body,'$.publicConsent')=1 AND json_extract(m.body,'$.publicationConsent')=:consent
        AND json_type(m.body,'$.videoPost.operation.prepared_json')='text'
        AND json_type(m.body,'$.videoPost.operation.retryAt')='null'
        AND json_extract(m.body,'$.videoPost.operation.revertedHash') IS NULL
        AND json_extract(m.body,'$.videoPost.transactionHash') IS NULL
        AND json_type(m.body,'$.performance') IS NULL AND m.request_id NOT LIKE 'dance-release:%'
        ${released}`).run({ consent: VIDEO_CONSENT });
}

/** The paid Live that this site is signed for now, the copy it came from, and the
 * orders that the lost server had closed as too short. */
export interface PaidLiveNow {
  paidOwner: string; hostWallet: string; copySha256: string; closed?: string[];
  /** Recordings are read through a writer beside the site, and that one is gone. */
  private?: true;
}

/** A copied choice is historical. Leave receipts, intents and any winning
 * rendition intact. An unfinished publication needs this return's consent. */
function holdDance(db: DatabaseSync, returnId?: string) {
  if (!has(db, "dance_reviews")) return;
  if (!has(db, "dance_private_video_releases")) {
    if (db.prepare("SELECT 1 FROM dance_captures WHERE json_extract(capture_json,'$.version')='pirate.dance/2' LIMIT 1").get())
      throw Error("community_return_dance_changed");
    return;
  }
  // An interrupted public copy must still identify the exact winning release.
  if (db.prepare(`SELECT 1 FROM community_media m LEFT JOIN dance_private_video_releases p
      ON p.released_media_id=m.id AND p.release_state='released'
    LEFT JOIN dance_reviews r ON r.review_id=p.review_id
    WHERE m.state='publishing' AND m.request_id LIKE 'dance-release:%'
      AND (r.review_id IS NULL OR r.community_id<>m.community_id OR r.account_id<>m.account_id) LIMIT 1`).get())
    throw Error("community_return_dance_changed");
  // A withdrawn or revoked winner can still have an unresolved create.
  // Do not carry a grant for that operation across another return.
  const pending = db.prepare(`SELECT r.review_id, r.community_id, r.account_id, r.media_id,
      r.recording_digest, r.receipt_json, r.media_json, c.capture_json, p.released_media_id,
      COALESCE(json_extract(i.preimage_json,'$.publicationChoiceSnapshot.choiceRevision'),v.choice_revision,1) AS choice_revision,
      (c.community_id=r.community_id AND c.account_id=r.account_id
       AND (v.review_id IS NULL OR (v.community_id=r.community_id AND v.account_id=r.account_id))
       AND (p.review_id IS NULL OR (p.community_id=r.community_id AND p.account_id=r.account_id
         AND p.verdict_command_id=i.command_id
         AND p.choice_revision=COALESCE(json_extract(i.preimage_json,'$.publicationChoiceSnapshot.choiceRevision'),1)
         AND (p.release_state='released')=(p.released_media_id IS NOT NULL)))
       AND (p.released_media_id IS NULL OR (m.community_id=r.community_id AND m.account_id=r.account_id
         AND m.request_id='dance-release:'||r.review_id||':'||i.command_id
         AND m.purpose='public-feed' AND json_extract(m.body,'$.id')=m.id
         AND json_extract(m.body,'$.requestId')=m.request_id AND json_extract(m.body,'$.state')=m.state
         AND json_extract(m.body,'$.recordingSha256')=substr(r.recording_digest,3)))) AS bound
    FROM dance_reviews r LEFT JOIN dance_captures c ON c.capture_id=r.review_id
    LEFT JOIN dance_private_visibility v ON v.review_id=r.review_id
    LEFT JOIN dance_decision_intents i ON i.review_id=r.review_id
    LEFT JOIN dance_private_video_releases p ON p.review_id=r.review_id
    LEFT JOIN community_media m ON m.id=p.released_media_id
    WHERE (json_extract(c.capture_json,'$.version')='pirate.dance/2' OR c.capture_id IS NULL)
      AND (p.review_id IS NULL OR p.release_state IN ('pending','failed')
        OR (p.release_state='released' AND (m.state='publishing' OR m.id IS NULL
          OR (m.state IN ('withdrawn','revoked','expired')
            AND json_type(m.body,'$.videoPost.operation.prepared_json')='text'
            AND json_extract(m.body,'$.videoPost.transactionHash') IS NULL
            AND json_extract(m.body,'$.videoPost.operation.revertedHash') IS NULL))))`).all();
  // Submit may still be in a member's journal. Mark the capture before
  // reopening the site, even if its upload has not finished yet.
  const unsubmitted = db.prepare(`SELECT capture_id, community_id, account_id, capture_json
    FROM dance_captures c WHERE json_extract(capture_json,'$.version')='pirate.dance/2'
      AND json_extract(capture_json,'$.publication.kind')='private'
      AND NOT EXISTS(SELECT 1 FROM dance_reviews r WHERE r.review_id=c.capture_id)`).all();
  if (!pending.length && !unsubmitted.length) return;
  if (!returnId || !/^[a-f0-9]{64}$/.test(returnId)) throw Error("community_return_hold_changed");
  const store = db.prepare(`INSERT INTO karaoke_state(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
    WHERE json_extract(karaoke_state.value,'$.returnId') IS NOT json_extract(excluded.value,'$.returnId')`);
  for (const row of unsubmitted) {
    const capture = JSON.parse(String(row.capture_json));
    if (capture.captureId !== row.capture_id || capture.communityId !== row.community_id ||
        capture.learner.accountId !== row.account_id) throw Error("community_return_dance_changed");
    store.run(`communityReturn:dance:${row.community_id}:${row.capture_id}`, JSON.stringify({
      returnId, accountId: row.account_id, wallet: capture.learner.wallet,
      choiceRevision: 1, releaseId: null, granted: false,
    }));
  }
  // A held winner is still waiting, but must not occupy a due storage turn.
  // Keep its original position across interrupted and repeated returns.
  const park = db.prepare(`UPDATE community_media SET body=json_set(body,
      '$.danceWaitingSince',json_extract(body,'$.waitingSince'),'$.waitingSince',CAST(? AS INTEGER))
    WHERE id=? AND state='publishing' AND json_extract(body,'$.waitingSince') IS NOT NULL
      AND json_extract(body,'$.danceWaitingSince') IS NULL`);
  const disarm = db.prepare(`UPDATE dance_private_video_releases SET staged_media_id=NULL,staged_rendition_key=NULL,
      release_state='pending' WHERE review_id=? AND release_state IN ('pending','failed')`);
  for (const row of pending) {
    const capture = JSON.parse(String(row.capture_json)), receipt = JSON.parse(String(row.receipt_json));
    const media = JSON.parse(String(row.media_json));
    if (!row.bound || capture.publication.kind !== "private" || capture.captureId !== row.review_id ||
        capture.communityId !== row.community_id || capture.learner.accountId !== row.account_id ||
        receipt.submissionId !== row.review_id || receipt.communityId !== row.community_id ||
        receipt.accountId !== row.account_id || receipt.mediaId !== row.media_id ||
        media.recordingSha256 !== row.recording_digest || media.accountId !== row.account_id ||
        media.communityId !== row.community_id) throw Error("community_return_dance_changed");
    store.run(`communityReturn:dance:${row.community_id}:${row.review_id}`, JSON.stringify({
      returnId, accountId: row.account_id, wallet: capture.learner.wallet,
      mediaId: row.media_id, mediaRevision: receipt.mediaRevision, digest: row.recording_digest,
      choiceRevision: row.choice_revision, releaseId: row.released_media_id, granted: false,
    }));
    if (row.released_media_id) park.run(Number.MAX_SAFE_INTEGER, row.released_media_id);
    disarm.run(row.review_id);
  }
}

/** The community's own database. */
export function settleCommunity(file: string, now = Date.now(), live?: PaidLiveNow, returnId?: string) {
  return change(file, (db) => {
    holdDance(db, returnId);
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
      // The post stays and says that the Live ended.
      if (live?.private) db.prepare(`UPDATE live_broadcasts SET revision=revision+1,updated_at_ms=:now,
        broadcast_json=json_set(broadcast_json,'$.updatedAtMs',:now,'$.replayLostAtMs',:now)
        WHERE admission_state='ended' AND json_valid(broadcast_json) AND json_type(broadcast_json,'$.replayLostAtMs') IS NULL`).run({ now });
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
    // Copied profile pictures may have been removed after the snapshot. Keep the
    // stored bytes and profile rows reversible, and withhold them until revalidated
    // or replaced by a fresh member upload.
    if (has(db, "community_profiles") && has(db, "karaoke_state")) db.prepare(`INSERT INTO karaoke_state(key,value)
      SELECT DISTINCT ${profileMediaHoldKey("community_id", "ref")}, '1' FROM (
        SELECT community_id, avatar_ref AS ref FROM community_profiles WHERE avatar_ref IS NOT NULL
        UNION ALL
        SELECT community_id, cover_ref AS ref FROM community_profiles WHERE cover_ref IS NOT NULL
      ) WHERE true
      ON CONFLICT(key) DO NOTHING`).run();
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
