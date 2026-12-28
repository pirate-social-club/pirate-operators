// The site records its order in song_publication_order. A witness outside that
// database (deploy/linux/trivia-witness.ts) keeps what trivia has seen of it,
// and only an order that the witness holds counts as publication evidence.
import type { DatabaseSync } from "node:sqlite";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { quarantined, validatePostForEvent } from "../packages/community/post-manifest.ts";
import { filesLostGuard, unresolvedKey } from "../packages/community/lost-files.ts";
import { requireJob } from "./song-trivia-machine.ts";
import { publicationRevision, type PublicationEvidence } from "./trivia-publication-revision.ts";

export interface AcceptedChange { eventId: string; title: string; artist: string | null; withdrawn: boolean }
// Held outside the site's database, which cannot issue itself this evidence.
export interface AcceptedOrder {
  /** The configuration that the song was published under. */
  configurationRevision: number;
  submission: string;
  inputHash: string;
  transaction: string;
  blockHash: string;
  blockNumber: string;
  changes: readonly AcceptedChange[];
}
export interface AcceptedTip extends AcceptedOrder {
  issued: CommunityConfig;
  current: CommunityConfig;
  visible: boolean;
  id: string;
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

  const journal = db.prepare("SELECT * FROM song_publication_order WHERE community_id=? AND post_id=? ORDER BY ordinal");
  let prior: string | null = null, ordinal = 0, eventId = "";
  for (const entry of journal.iterate(community, id)) {
    const expected = changes[ordinal++];
    requireJob(expected && entry.ordinal === ordinal && entry.submission_id === submission &&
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

/** What the site's database says now, for the witness to compare and keep. It is
 * no evidence by itself. Undefined until the song is published and in order. */
export function siteOrder(db: DatabaseSync, community: string, id: string): AcceptedOrder | undefined {
  const row = db.prepare(`SELECT s.submission_id,j.input_hash,p.manifest_json,p.transaction_hash,p.block_hash,p.block_number,
      p.configuration_revision,(SELECT json_group_array(json_object('event',event,'change',change)) FROM
        (SELECT event,change FROM song_publication_order WHERE community_id=p.community_id AND post_id=p.post_id ORDER BY ordinal)) AS changes
    FROM public_post_revisions p JOIN media_submissions s ON s.post_id=p.post_id
    JOIN publication_jobs j ON j.submission_id=s.submission_id AND j.phase='published'
    WHERE p.community_id=? AND p.post_id=? AND p.revision=1 AND p.quarantined=0`).get(community, id);
  if (!row) return;
  const { title } = object(JSON.parse(String(row.manifest_json)));
  const changes = (JSON.parse(String(row.changes)) as { event: string; change: string | null }[]).map(({ event, change }) => {
    const shown = change === null ? {} : object(JSON.parse(change));
    return { eventId: event, title: String(shown.title ?? title), artist: (shown.artist ?? null) as string | null,
      withdrawn: shown.withdrawnAt !== undefined };
  });
  if (!changes.length) return;
  return { submission: String(row.submission_id), inputHash: String(row.input_hash), transaction: String(row.transaction_hash),
    blockHash: String(row.block_hash), blockNumber: String(row.block_number), configurationRevision: Number(row.configuration_revision), changes };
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
