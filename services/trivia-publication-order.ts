// Private, disabled proof. Only a fresh offline application fixture installs
// these statements. There is deliberately no backfill or startup migration.
import type { DatabaseSync } from "node:sqlite";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { quarantined, validatePostForEvent } from "../packages/community/post-manifest.ts";
import { filesLostGuard, unresolvedKey } from "../packages/community/lost-files.ts";
import { requireJob } from "./song-trivia-machine.ts";
import { publicationRevision, type PublicationEvidence } from "./trivia-publication-revision.ts";

function editTrigger(update: boolean) {
  const before = update ? "OLD.value" : "NULL";
  return `CREATE TRIGGER trivia_order_${update ? "update" : "insert"}
    AFTER ${update ? "UPDATE OF value" : "INSERT"} ON karaoke_state
    WHEN NEW.key LIKE 'publicSong:%' AND json_extract(${before},'$.withdrawnAt') IS NULL
    BEGIN
      INSERT INTO trivia_edit_history(song,ordinal,submission,request_hash,input_hash,prior,change)
      SELECT song,ordinal+1,submission,request_hash,input_hash,${before},NEW.value
      FROM trivia_edit_history WHERE song=NEW.key AND EXISTS
        (SELECT 1 FROM trivia_edit_history h WHERE h.song=NEW.key AND h.ordinal=1)
      ORDER BY ordinal DESC LIMIT 1;
    END`;
}

// The successful job insert is in the sealing batch. Its conflict path does
// nothing. The earlier artist upload is part of row one, never an edit.
export const orderJournal = [
  `CREATE TABLE trivia_edit_history(
     song TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>0), submission TEXT NOT NULL,
     request_hash TEXT NOT NULL, input_hash TEXT NOT NULL, prior TEXT, change TEXT,
     event TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
     PRIMARY KEY(song,ordinal))`,
  `CREATE TRIGGER trivia_order_first AFTER INSERT ON publication_jobs
    BEGIN
      INSERT INTO trivia_edit_history(song,ordinal,submission,request_hash,input_hash,prior,change)
      SELECT 'publicSong:'||json_extract(NEW.authority_json,'$.communityId')||':'||s.post_id,
        1,s.submission_id,s.request_hash,NEW.input_hash,NULL,k.value
      FROM media_submissions s LEFT JOIN karaoke_state k
        ON k.key='publicSong:'||json_extract(NEW.authority_json,'$.communityId')||':'||s.post_id
      WHERE s.submission_id=NEW.submission_id AND s.upload_state='sealed';
    END`,
  editTrigger(false), editTrigger(true),
];

export interface AcceptedChange { eventId: string; title: string; artist: string | null; withdrawn: boolean }
// Held outside the restored database. The test installation witnesses actual
// successful commands. A restored database cannot issue itself this evidence.
export interface AcceptedTip {
  issued: CommunityConfig;
  current: CommunityConfig;
  visible: boolean;
  id: string;
  submission: string;
  inputHash: string;
  transaction: string;
  blockHash: string;
  blockNumber: string;
  changes: readonly AcceptedChange[];
}

interface Row {
  account_id: string; author_id: string; captured_wallet: string;
  metadata_json: string; request_hash: string; audio_bytes: number; audio_sha256: string;
  job_id: string; input_hash: string; authority_json: string;
  operation_id: string; operation_hash: string; request_json: string; result_json: string;
  manifest_json: string; manifest_sha256: string; manifest_uri: string;
  configuration_revision: number; revision: number; change: string | null;
}

function snapshot(db: DatabaseSync, tip: AcceptedTip): PublicationEvidence {
  const { issued, current, id, submission, transaction, changes } = tip;
  const community = issued.communityId, song = `publicSong:${community}:${id}`;
  const row = db.prepare(`SELECT s.account_id,s.author_id,s.captured_wallet,s.metadata_json,s.request_hash,
      s.audio_bytes,s.audio_sha256,j.job_id,j.input_hash,j.authority_json,
      o.operation_id,o.request_hash AS operation_hash,o.request_json,o.result_json,
      p.manifest_json,p.manifest_sha256,p.manifest_uri,p.configuration_revision,p.revision,k.value AS change
    FROM media_submissions s JOIN publication_jobs j ON j.submission_id=s.submission_id
    JOIN external_operations o ON o.job_id=j.job_id AND o.step='publication'
    JOIN public_post_revisions p ON p.post_id=s.post_id AND p.author_id=s.author_id
    LEFT JOIN karaoke_state k ON k.key=?
    WHERE s.submission_id=? AND s.post_id=? AND s.upload_state='sealed' AND s.sealed_at IS NOT NULL
      AND j.phase='published' AND o.status='confirmed' AND o.provider_id=?
      AND NOT EXISTS(SELECT 1 FROM publication_amendments WHERE job_id=j.job_id)
      AND p.community_id=? AND p.transaction_hash=o.provider_id AND p.block_hash=? AND p.block_number=?
      AND p.quarantined=0 AND p.revision=1 AND NOT EXISTS
       (SELECT 1 FROM public_post_revisions n WHERE n.community_id IN (p.community_id,?) AND n.post_id=p.post_id
         AND (n.revision>p.revision OR n.community_id<>p.community_id))
      AND NOT EXISTS(SELECT 1 FROM transaction_guards WHERE guard_id=?)`)
    .get(song, submission, id, transaction, community, tip.blockHash, tip.blockNumber,
      unresolvedKey(community), filesLostGuard(community, id)) as unknown as Row | undefined;
  requireJob(row && row.input_hash === tip.inputHash && tip.visible === true, "denied");

  const event = { communityId: community, postId: bytes32(id), authorId: bytes32(row.author_id),
    chainId: issued.chainId, postsContract: issued.postsContract, kind: 0 as const,
    manifestURI: row.manifest_uri, manifestSha256: bytes32(row.manifest_sha256),
    revision: row.revision, configurationRevision: row.configuration_revision };
  requireJob(!quarantined(event, BigInt(tip.blockNumber), [issued], current), "denied");
  const manifest = validatePostForEvent(JSON.parse(row.manifest_json), event, issued);
  requireJob(manifest.schema !== "pirate.community-post/2", "denied");
  if (manifest.recognition) {
    requireJob(db.prepare(`SELECT 1 FROM publication_catalog_obligations WHERE job_id=? AND reservation_id=?
      AND intent_sha256=? AND json_extract(intent_json,'$.communityId')=? AND state='complete' AND promotion_receipt_json IS NOT NULL
      AND json_extract(intent_json,'$.inputHash')=? AND chain_receipt_json=?
      AND json_extract(posting_json,'$.operationId')=? AND json_extract(posting_json,'$.transactionHash')=?
      AND json_extract(posting_json,'$.requestHash')=?`)
      .get(row.job_id, manifest.recognition.reservationId, manifest.recognition.intentSha256, community,
        row.input_hash, row.result_json, row.operation_id, transaction, row.operation_hash), "denied");
  }

  // Reconstruct the two distinct server digests exactly as the seal did.
  const authority = object(JSON.parse(row.authority_json));
  const { accountId, authorId, wallet, creator, policy, ownerAuthorizationSha256, artwork, ...profile } = authority;
  const metadata = object(JSON.parse(row.metadata_json)), lyrics = object(metadata.lyrics);
  const { audio_sha256: audioSha256, audio_bytes: audioBytes } = row;
  const input = { ...metadata, lyrics: lyrics.sourceText, audioSha256, audioBytes };
  requireJob(accountId === row.account_id && authorId === row.author_id && wallet === row.captured_wallet &&
    profile.publisher === issued.publisher && profile.moderationSigner === issued.policies.moderationSigner &&
    profile.communityId === community && profile.chainId === issued.chainId && profile.postsContract === issued.postsContract &&
    profile.configurationRevision === issued.configurationRevision &&
    lyrics.postId === id && lyrics.communityId === community && metadata.title === manifest.title &&
    metadata.language === manifest.language && hashJson({ input, profile }) === row.request_hash &&
    hashJson({ metadata, audioSha256, audioBytes, authority }) === row.input_hash, "denied");

  const request = object(JSON.parse(row.request_json)), sent = object(request.publication);
  const confirmed = object(JSON.parse(row.result_json));
  requireJob(row.operation_id === hashJson({ job: row.job_id, step: "publication" }) &&
    row.operation_hash === hashJson(request) && request.inputHash === row.input_hash &&
    sent.communityId === community && sent.postId === id && sent.authorId === authorId &&
    sent.configurationRevision === row.configuration_revision && sent.manifestSha256 === row.manifest_sha256 &&
    sent.manifestURI === row.manifest_uri && confirmed.transactionHash === transaction &&
    confirmed.blockHash === tip.blockHash && confirmed.blockNumber === tip.blockNumber &&
    confirmed.postId === id && confirmed.revision === row.revision, "denied");

  const journal = db.prepare(`SELECT * FROM trivia_edit_history WHERE song=? ORDER BY ordinal`);
  let prior: string | null = null, ordinal = 0, eventId = "";
  for (const entry of journal.iterate(song)) {
    const expected = changes[ordinal++];
    requireJob(expected && entry.ordinal === ordinal && entry.submission === submission &&
      entry.request_hash === row.request_hash && entry.input_hash === row.input_hash &&
      entry.prior === prior && (entry.change === null || typeof entry.change === "string"), "denied");
    const change: Record<string, unknown> = entry.change === null ? {} : object(JSON.parse(entry.change));
    requireJob((ordinal !== 1 || (change.title === undefined && change.titledAt === undefined)) &&
      expected.title === (change.title ?? manifest.title) && expected.artist === (change.artist ?? null) &&
      expected.withdrawn === false && change.withdrawnAt === undefined, "denied");
    requireJob(entry.event === expected.eventId && typeof entry.event === "string" && /^[a-f0-9]{32}$/.test(entry.event), "denied");
    eventId = entry.event;
    prior = entry.change;
  }
  const latest = changes[ordinal - 1];
  requireJob(latest && ordinal === changes.length && prior === row.change, "denied");
  const identity = { community, postId: id, submissionId: submission };
  const author = row.author_id, manifestDigest = row.manifest_sha256;
  const proof: PublicationEvidence = {
    accepted: { ...identity, author, input, uploadState: "sealed", requestHash: row.request_hash,
      profile: profile as PublicationEvidence["accepted"]["profile"] },
    job: { ...identity, id: row.job_id, author, inputHash: row.input_hash, phase: "published", manifestDigest },
    manifest, receipt: { ...identity, transaction, manifestDigest, final: true },
    current: { community, postId: id, visible: true, withdrawn: false, quarantined: false,
      title: latest.title, artist: latest.artist, ordinal, eventId },
  };
  publicationRevision(community, id, proof);
  return proof;
}

export function readAcceptedPublication(db: DatabaseSync, tip?: AcceptedTip) {
  if (!tip || !db.isOpen || db.isTransaction) return;
  try {
    db.exec("BEGIN");
    const proof = snapshot(db, tip);
    db.exec("COMMIT");
    return proof;
  } catch {
    if (db.isOpen && db.isTransaction) db.exec("ROLLBACK");
    return;
  }
}
