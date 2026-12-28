import type { Address, Hex } from "viem";
import { bytes32, canonical, hashJson, insist } from "../packages/community/common.ts";
import { parseDanceCaptureV2 } from "../packages/dance/capture-v2.ts";
import { REVIEW_WINDOW_MS } from "../packages/dance/contracts.ts";
import { decisionIntegrityHash } from "../packages/dance/intent.ts";
import { DanceStore } from "../packages/dance/store.ts";
import { digest, verify, type Signed, type Ticket } from "../packages/protocol/index.ts";
import {
  validateManifest, verifyKaraokeResult, type KaraokeManifest, type KaraokeResultBody, type OperatorQuote,
} from "../packages/protocol/payments.ts";
import { songKeyOf, type SongKey } from "../packages/protocol/records.ts";
import { StudyLessonStore } from "../packages/study/lesson-store.ts";
import {
  STUDY_V5_RESULT_SIGNING_KIND, studyV5RewardResultKey, validateStudyPrivateV5ResultBody,
} from "../packages/study/private-v5.ts";
import { studySourceSelection } from "../packages/study/public-source.ts";
import type { LaunchObservation, LaunchReference } from "./launch-leaderboard.ts";

// Private verifier output at one head. Verification includes the captured binding,
// historical signer/profile and the exact policy and target in force for this event.
export type LaunchEntry = {
  sourceId: string;
  version: number;
  accountId: string;
  bindingId: string;
  learner: Address;
  verified: true;
  handle: string | null;
} & (
  | { activity: LaunchReference["activity"]; outcome: "pending" }
  | ({
      outcome: "qualified" | "ineligible" | "invalidated" | "pre-policy";
      policy: Hex;
      evidence: Hex;
    } & (
      | { activity: "study"; operator: Address; profileHash: Hex }
      | { activity: "karaoke"; operator: Address; issuer: Address }
      | { activity: "dance"; sourceHash: Hex }
    ))
);

const mismatch = "launch_evidence_mismatch";

async function retained<T>(db: D1Database, key: string): Promise<T> {
  const row = await db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(key).first<{ value: string }>();
  insist(row, "missing_launch_evidence");
  return JSON.parse(row.value);
}

/** Cross-check the verified replay against primary storage. No settlement, repair or remote reads. */
export async function launchObservation(db: D1Database, song: SongKey, entry: LaunchEntry): Promise<LaunchObservation> {
  const { activity, sourceId, version, learner, accountId, verified } = entry;
  insist(verified === true && typeof sourceId === "string" && sourceId.length > 0 &&
    Number.isSafeInteger(version) && version > 0, mismatch);
  const ref = { id: hashJson({ activity, sourceId }), version, learner, verified, song } as const;
  if (entry.outcome === "pending") return { ...ref, activity, outcome: "pending" };

  const { outcome, evidence, policy } = entry;
  const decision = { ...ref, outcome, evidence, policy };
  const { communityId, postId } = song;
  const key = songKeyOf(song);
  if (entry.activity === "study") {
    const store = new StudyLessonStore(db);
    const row = await store.row({ accountId, communityId }, sourceId);
    // The clean-up empties a lesson after 30 days. Its signed result stays, and
    // still names the account, song, community and profile it was graded under.
    const state = row.history_deleted_at == null ? store.state(row) : null;
    const saved = state?.privateV5;
    insist(!state || (saved?.schema === "pirate.study-private-entry/5" && saved.version === 5 &&
      saved.publication.kind === "private" && !state.telegram && state.status === "completed" &&
      saved.profileHash === bytes32(entry.profileHash) && saved.learner === learner &&
      saved.source.communityId === communityId && saved.source.postId === postId &&
      saved.source.postsContract === song.posts && saved.source.chainId === song.chainId &&
      saved.source.revision === state.song.lyricRevision &&
      canonical(JSON.parse(row.song_json)) === canonical(state.song) &&
      state.song.postId === postId && state.song.communityId === communityId &&
      state.song.postsContract === song.posts && state.song.chainId === song.chainId), mismatch);
    const copy = await retained<{ lessonId: string; postId: Hex; result: Signed<unknown> }>(
      db, studyV5RewardResultKey(learner, postId, sourceId));
    const { body, outcomes } = validateStudyPrivateV5ResultBody(
      await verify(copy.result, STUDY_V5_RESULT_SIGNING_KIND, entry.operator, song.chainId));
    insist(copy.lessonId === sourceId && copy.postId === postId && digest(copy.result) === evidence &&
      body.lessonId === sourceId && body.learner === learner && body.accountId === accountId &&
      body.postId === postId && body.songKey === key && body.communityId === communityId &&
      body.profileHash === bytes32(entry.profileHash), mismatch);
    if (state && saved) {
      const lines = studySourceSelection(saved.source, outcomes.map(item => item.sourceOrdinal)).selected;
      insist(body.graderRevision === state.graderRevision &&
        canonical(lines) === canonical(state.items.map(item => item.line)) &&
        outcomes.every((item, i) => item.status === state.items[i].firstPassOutcome), mismatch);
    }
    return { ...decision, activity: "study", completedAt: body.completedAt };
  }

  bytes32(sourceId);
  if (entry.activity === "karaoke") {
    const ticket = await verify(await retained<Signed<Ticket>>(db, "ticket:" + sourceId),
      "ticket", entry.issuer, song.chainId);
    const owner = await retained<{ accountId: string; bindingId: string; wallet: string; ticketHash: Hex }>(
      db, "karaokeTicketOwner:" + sourceId);
    const copy = await retained<{ postId: Hex; result: Signed<KaraokeResultBody> }>(
      db, ["publicKaraokeResult", learner, postId, sourceId].join(":"));
    const body = await verify(copy.result, "result", entry.operator, song.chainId);
    const manifest = await retained<KaraokeManifest>(db, "manifest:" + ticket.manifestSha256);
    const quote = await retained<OperatorQuote>(db, "quote:" + ticket.quoteId);
    validateManifest(manifest, quote.maxSegmentMs);
    verifyKaraokeResult(body, manifest, quote);
    insist(owner.accountId === accountId && owner.bindingId === entry.bindingId && owner.wallet === learner &&
      owner.ticketHash === digest(ticket) && ticket.ticketId === sourceId && !ticket.authorizationId &&
      ticket.operator.toLowerCase() === entry.operator.toLowerCase() && ticket.participant.toLowerCase() === learner &&
      ticket.communityId === communityId && ticket.songHash === key && manifest.songHash === key &&
      manifest.song && songKeyOf(manifest.song) === key && copy.postId === postId && digest(copy.result) === evidence &&
      body.ticketId === sourceId && body.attemptId === digest(sourceId) && body.participant === ticket.participant &&
      body.communityId === communityId && body.community === ticket.community && body.songHash === key &&
      body.manifestSha256 === ticket.manifestSha256 && body.quoteId === ticket.quoteId &&
      body.mode === ticket.mode && body.mode === "performance" && body.serviceMode === "internal" &&
      body.finality === "final" && Number.isSafeInteger(body.revision) && body.revision > 0 &&
      (outcome !== "qualified" ||
        (body.status === "completed" && body.lines.some(line => line.status === "assessed"))), mismatch);
    return { ...decision, activity: "karaoke", performanceEndedAt: body.performanceEndedAt };
  }

  insist(entry.activity === "dance", mismatch);
  // DanceStore selects the last observation by rowid before any verdict filter.
  const review = await new DanceStore(db).review(sourceId);
  const capture = parseDanceCaptureV2(review.capture);
  const { receipt, decision: intent, canonical: observation } = review;
  const preimage = intent?.preimage;
  const latest = await db.prepare(
    `SELECT o.command_id,o.evidence_json FROM dance_reviews r
     JOIN dance_captures c ON c.capture_id=r.review_id AND c.account_id=r.account_id AND c.community_id=r.community_id
     JOIN dance_chain_observations o ON o.review_id=r.review_id
     WHERE r.review_id=? AND r.community_id=? AND r.account_id=? ORDER BY o.rowid DESC LIMIT 1`,
  ).bind(sourceId, communityId, accountId).first<{ command_id: string; evidence_json: string }>();
  insist(capture.captureId === sourceId && capture.communityId === communityId && capture.songKey === key &&
    capture.learner.accountId === accountId && capture.learner.wallet === learner &&
    receipt.accountId === accountId && receipt.communityId === communityId && receipt.submissionId === sourceId &&
    typeof receipt.sealedAtMs === "number" && Number.isSafeInteger(receipt.sealedAtMs) &&
    receipt.reviewDeadlineMs === receipt.sealedAtMs + REVIEW_WINDOW_MS &&
    receipt.trustedSubmittedAtMs >= receipt.sealedAtMs && receipt.trustedSubmittedAtMs < receipt.reviewDeadlineMs &&
    intent && latest && latest.command_id === intent.commandId &&
    canonical(JSON.parse(latest.evidence_json)) === canonical(observation) &&
    preimage && preimage.reviewDeadlineMs === receipt.reviewDeadlineMs &&
    preimage.submissionId === sourceId && preimage.commandId === intent.commandId &&
    preimage.publicationMode === "canonical-chain/1" && canonical(preimage.capture) === canonical(capture) &&
    preimage.trustedSubmittedAtMs === receipt.trustedSubmittedAtMs &&
    intent.localIntegrityHash === decisionIntegrityHash(preimage) &&
    observation && observation.verification === "coordinator-validated/1" &&
    bytes32(observation.evidenceHash) && observation.source.sourceHash === bytes32(entry.sourceHash) &&
    observation.source.communityId === communityId &&
    observation.source.chainId === song.chainId && observation.submissionId === sourceId &&
    observation.commandId === intent.commandId && observation.intentIntegrityHash === intent.localIntegrityHash &&
    observation.verdict === preimage.verdict && hashJson({ receipt, preimage, observation }) === evidence &&
    (outcome === "invalidated" || (observation.canonical === true && observation.removed === false &&
      observation.finality === "safe" && !review.localDenied &&
      (outcome !== "qualified" || observation.verdict === "pass"))), mismatch);
  return { ...decision, activity: "dance", trustedSubmittedAtMs: receipt.trustedSubmittedAtMs };
}
