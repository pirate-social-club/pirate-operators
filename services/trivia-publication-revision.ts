import { createHash } from "node:crypto";
import { hashJson } from "../packages/community/common.ts";
import { validatePost } from "../packages/community/post-manifest.ts";
import { requireJob, TriviaFault } from "./song-trivia-machine.ts";

// Only an installation can supply these joined rows, the original accepted
// material and an edit ordinal that advances even if a rename is reverted.
interface Identity { community: string; submissionId: string; postId: string }
export interface PublicationEvidence {
  accepted: Identity & {
    author: string; input: { audioSha256: string; audioBytes: number }; uploadState: string; requestHash: string;
    profile: { communityId: string; postsContract: string; chainId: number; configurationRevision: number };
  };
  job: Identity & { id: string; author: string; inputHash: string; phase: string; manifestDigest: string };
  manifest: unknown;
  receipt: Identity & { manifestDigest: string; transaction: string; final: boolean };
  current: { community: string; postId: string; visible: boolean; withdrawn: boolean; quarantined: boolean;
    title: string; artist: string | null; ordinal: number; eventId: string };
}

const digest = (value: string) => typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value) && !/^0x0+$/.test(value);
const present = (value: string | null) => typeof value === "string" && value.length <= 1024 && value.trim().length > 0;
export function publicationRevision(communityId: string, postId: string, proof?: PublicationEvidence) {
  try {
    requireJob(proof, "denied");
    const { accepted, job, receipt, current } = proof;
    const { submissionId, author, requestHash, input, profile } = accepted;
    const { title, artist, ordinal: order, eventId } = current;
    const manifest = validatePost(proof.manifest);
    const audio = manifest.media.find(media => media.role === "audio");
    const hashes = [requestHash, job.inputHash, job.manifestDigest, receipt.transaction];
    requireJob(artist && [submissionId, title, artist].every(present) &&
      [accepted, job, receipt, current].every(row => row.community === communityId && row.postId === postId) &&
      job.submissionId === submissionId && receipt.submissionId === submissionId &&
      job.id === "publication:" + submissionId && job.author === author && job.phase === "published" &&
      accepted.uploadState === "sealed" && hashes.every(digest) && new Set(hashes).size === hashes.length &&
      profile.communityId === communityId && profile.chainId === manifest.chainId &&
      profile.postsContract === manifest.postsContract && profile.configurationRevision === manifest.configurationRevision &&
      hashJson({ input, profile }) === requestHash && audio && audio.sha256 === input.audioSha256 &&
      audio.byteLength === input.audioBytes && manifest.postId === postId && manifest.communityId === communityId &&
      manifest.authorId === author && hashJson(manifest) === job.manifestDigest &&
      job.manifestDigest === receipt.manifestDigest && receipt.final === true &&
      current.visible === true && current.withdrawn === false && current.quarantined === false &&
      Number.isSafeInteger(order) && order > 0 && typeof eventId === "string" && /^[a-f0-9]{32}$/.test(eventId), "denied");
    const postRevision = createHash("sha256").update(JSON.stringify([
      "trivia-publication/2", communityId, postId, submissionId, author, ...hashes, title, artist, order, eventId,
    ])).digest("hex");
    return { communityId, postId, postRevision, submissionId, title, artist, order };
  } catch { throw new TriviaFault("denied"); }
}
