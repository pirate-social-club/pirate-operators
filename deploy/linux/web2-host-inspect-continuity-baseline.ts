/** Strict baseline parsing, canonical private-file reading, and structured diff
 * for Linux Web2 host continuity snapshots. */
import { isAbsolute, normalize } from "node:path";
import { exact, object } from "../../packages/community/common.ts";
import { readPrivateText } from "./installed-records.ts";
import { Web2HostInspectError } from "./web2-host-inspect-error.ts";
import type {
  ContinuityDifference,
  Web2HostContinuityDiff,
  Web2HostContinuitySnapshot,
} from "./web2-host-inspect-continuity.ts";

export const DEFAULT_AUDIO_RANGE = "bytes=0-1023";
export const BYTES32_RE = /^0x[0-9a-f]{64}$/i;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const MAX_BASELINE_BYTES = 256 * 1024;
const DECIMAL_RE = /^\d+$/;

export function validateCanonicalOrigin(origin: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Web2HostInspectError("continuity_origin_invalid", "continuity", "origin", "Signed canonical origin is not a valid URL.");
  }
  if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.username || parsed.password) {
    throw new Web2HostInspectError("continuity_origin_invalid", "continuity", "origin", "Signed canonical origin must be a bare HTTPS origin without credentials.");
  }
  return parsed;
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isPosSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isNonNegSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function parseContinuityBaseline(raw: unknown): Web2HostContinuitySnapshot {
  try {
    const root = object(raw);
    const c = root.schema === "pirate.web2-host-inspect/1" && root.continuity
      ? object(root.continuity) : root;
    exact(c, ["schema", "capturedAt", "identity", "wizard", "public", "authenticated"]);
    if (c.schema !== "pirate.web2-host-continuity/1" || !isPosSafeInt(c.capturedAt)) {
      throw new Error("bad_header");
    }

    const id = object(c.identity);
    exact(id, [
      "installationId",
      "communityId",
      "canonicalOrigin",
      "generation",
      "durableScope",
      "activeConfigurationRevision",
    ]);
    if (
      !isNonEmptyStr(id.installationId) ||
      typeof id.communityId !== "string" || !BYTES32_RE.test(id.communityId) ||
      typeof id.canonicalOrigin !== "string" ||
      !isPosSafeInt(id.generation) ||
      !isNonEmptyStr(id.durableScope) ||
      (id.activeConfigurationRevision !== null && !isPosSafeInt(id.activeConfigurationRevision))
    ) throw new Error("bad_identity");
    validateCanonicalOrigin(id.canonicalOrigin);

    const wiz = object(c.wizard);
    exact(wiz, [
      "originalPresent",
      "initializedMarkerPresent",
      "initializedMarkerValid",
      "phase",
      "registrationState",
    ]);
    if (
      typeof wiz.originalPresent !== "boolean" ||
      typeof wiz.initializedMarkerPresent !== "boolean" ||
      (wiz.initializedMarkerValid !== null && typeof wiz.initializedMarkerValid !== "boolean") ||
      !isNonEmptyStr(wiz.phase) ||
      (wiz.registrationState !== null && !isNonEmptyStr(wiz.registrationState))
    ) throw new Error("bad_wizard");

    const pub = object(c.public);
    exact(pub, ["community", "feed", "samplePost"]);
    const comm = object(pub.community);
    exact(comm, ["status", "communityId", "nameSha256", "postCount"]);
    if (
      comm.status !== "ok" ||
      typeof comm.communityId !== "string" || comm.communityId.toLowerCase() !== id.communityId.toLowerCase() ||
      typeof comm.nameSha256 !== "string" || !SHA256_HEX_RE.test(comm.nameSha256) ||
      !isNonNegSafeInt(comm.postCount)
    ) throw new Error("bad_community");

    const feed = object(pub.feed);
    exact(feed, ["status", "postCount"]);
    if (feed.status === "empty") {
      if (feed.postCount !== 0 || pub.samplePost !== null) throw new Error("bad_empty_feed");
    } else if (feed.status === "populated") {
      if (!isPosSafeInt(feed.postCount) || pub.samplePost === null) throw new Error("bad_populated_feed");
      const sp = object(pub.samplePost);
      exact(sp, [
        "postId",
        "transactionHash",
        "blockNumber",
        "audioByteLengthInProof",
        "stableProofSha256",
        "audioRange",
        "contentRange",
        "audioTotalBytes",
        "audioByteLength",
        "audioRangeSha256",
      ]);
      if (
        typeof sp.postId !== "string" || !BYTES32_RE.test(sp.postId) ||
        typeof sp.transactionHash !== "string" || !BYTES32_RE.test(sp.transactionHash) ||
        typeof sp.blockNumber !== "string" || !DECIMAL_RE.test(sp.blockNumber) ||
        !isPosSafeInt(sp.audioByteLengthInProof) ||
        typeof sp.stableProofSha256 !== "string" || !SHA256_HEX_RE.test(sp.stableProofSha256) ||
        sp.audioRange !== DEFAULT_AUDIO_RANGE ||
        !isPosSafeInt(sp.audioTotalBytes) ||
        sp.audioTotalBytes !== sp.audioByteLengthInProof ||
        !isPosSafeInt(sp.audioByteLength) ||
        typeof sp.audioRangeSha256 !== "string" || !SHA256_HEX_RE.test(sp.audioRangeSha256)
      ) throw new Error("bad_sample_post");
      const expectedEnd = Math.min(1023, sp.audioTotalBytes - 1);
      if (
        sp.contentRange !== `bytes 0-${expectedEnd}/${sp.audioTotalBytes}` ||
        sp.audioByteLength !== expectedEnd + 1
      ) throw new Error("bad_sample_range");
    } else {
      throw new Error("bad_feed_status");
    }

    const auth = object(c.authenticated);
    if (auth.status === "not_requested") {
      exact(auth, ["status"]);
    } else if (auth.status === "sign_in_pending") {
      exact(auth, ["status", "reason"]);
      if (auth.reason !== "guest_or_expired_session" && auth.reason !== "missing_runtime_auth") {
        throw new Error("bad_auth_reason");
      }
    } else if (auth.status === "verified") {
      exact(auth, [
        "status",
        "authorIdSha256",
        "accountIdSha256",
        "walletSha256",
        "profileRevision",
        "profileSha256",
        "hasDisplayName",
        "hasBio",
        "hasAvatar",
        "hasCover",
      ]);
      if (
        typeof auth.authorIdSha256 !== "string" || !SHA256_HEX_RE.test(auth.authorIdSha256) ||
        typeof auth.accountIdSha256 !== "string" || !SHA256_HEX_RE.test(auth.accountIdSha256) ||
        typeof auth.walletSha256 !== "string" || !SHA256_HEX_RE.test(auth.walletSha256) ||
        !isNonNegSafeInt(auth.profileRevision) ||
        typeof auth.profileSha256 !== "string" || !SHA256_HEX_RE.test(auth.profileSha256) ||
        typeof auth.hasDisplayName !== "boolean" ||
        typeof auth.hasBio !== "boolean" ||
        typeof auth.hasAvatar !== "boolean" ||
        typeof auth.hasCover !== "boolean"
      ) throw new Error("bad_verified_auth");
    } else {
      throw new Error("bad_auth_status");
    }

    return c as unknown as Web2HostContinuitySnapshot;
  } catch {
    throw new Web2HostInspectError(
      "continuity_baseline_invalid",
      "continuity",
      "baseline",
      "Baseline must be a valid pirate.web2-host-continuity/1 snapshot or inspect report containing one.",
    );
  }
}

export async function readContinuityBaselineFile(filePath: string): Promise<Web2HostContinuitySnapshot> {
  if (!isAbsolute(filePath) || normalize(filePath) !== filePath || filePath === "/") {
    throw new Web2HostInspectError("continuity_baseline_invalid", "continuity", "baselineFile", "Baseline path must be absolute and canonical.");
  }
  let text: string;
  try {
    text = await readPrivateText(filePath, MAX_BASELINE_BYTES);
  } catch {
    throw new Web2HostInspectError("continuity_baseline_invalid", "continuity", "baselineFile", "Baseline file must be a readable user-owned mode 0600 canonical file.");
  }
  try {
    return parseContinuityBaseline(JSON.parse(text));
  } catch (err) {
    if (err instanceof Web2HostInspectError) throw err;
    throw new Web2HostInspectError("continuity_baseline_invalid", "continuity", "baselineFile", "Malformed JSON in continuity baseline file.");
  }
}

export function compareContinuityBaseline(
  baseline: Web2HostContinuitySnapshot,
  current: Web2HostContinuitySnapshot,
): Web2HostContinuityDiff {
  const differences: ContinuityDifference[] = [];
  const push = (field: string, code: string, explanation: string) =>
    differences.push({ field, code, explanation });

  // Compare known identity fields while permitting expected generation increment across upgrade.
  if (baseline.identity.installationId !== current.identity.installationId)
    push("identity.installationId", "installation_id_changed", "Installation ID changed from baseline.");
  if (baseline.identity.communityId !== current.identity.communityId)
    push("identity.communityId", "community_id_changed", "Community ID changed from baseline.");
  if (baseline.identity.canonicalOrigin !== current.identity.canonicalOrigin)
    push("identity.canonicalOrigin", "canonical_origin_changed", "Canonical origin changed from baseline.");
  if (baseline.identity.durableScope !== current.identity.durableScope)
    push("identity.durableScope", "durable_scope_changed", "Durable scope changed from baseline.");

  if (baseline.wizard.originalPresent !== current.wizard.originalPresent)
    push("wizard.originalPresent", "wizard_original_presence_changed", "Wizard original journal presence changed from baseline.");
  if (baseline.wizard.initializedMarkerPresent !== current.wizard.initializedMarkerPresent)
    push("wizard.initializedMarkerPresent", "wizard_marker_presence_changed", "Wizard initialized marker presence changed from baseline.");
  if (baseline.wizard.initializedMarkerValid !== current.wizard.initializedMarkerValid)
    push("wizard.initializedMarkerValid", "wizard_marker_validity_changed", "Wizard initialized marker validity changed from baseline.");
  if (baseline.wizard.phase !== current.wizard.phase)
    push("wizard.phase", "wizard_phase_changed", "Wizard phase changed from baseline.");
  if (baseline.wizard.registrationState !== current.wizard.registrationState)
    push("wizard.registrationState", "wizard_registration_changed", "Wizard registration state changed from baseline.");

  if (baseline.public.community.nameSha256 !== current.public.community.nameSha256)
    push("public.community.nameSha256", "community_name_changed", "Community name digest changed from baseline.");
  if (baseline.public.feed.status === "populated" && current.public.feed.status === "empty")
    push("public.feed.status", "feed_regressed_empty", "Previously populated public feed is now empty.");

  if (baseline.public.samplePost !== null) {
    const b = baseline.public.samplePost;
    const c = current.public.samplePost;
    if (c === null || c.postId !== b.postId) {
      push("public.samplePost.postId", "sample_post_missing", "Baseline sample post is missing from the current public feed.");
    } else {
      if (c.transactionHash !== b.transactionHash)
        push("public.samplePost.transactionHash", "sample_post_tx_changed", "Sample post transaction hash changed.");
      if (c.blockNumber !== b.blockNumber)
        push("public.samplePost.blockNumber", "sample_post_block_changed", "Sample post block number changed.");
      if (c.stableProofSha256 !== b.stableProofSha256)
        push("public.samplePost.stableProofSha256", "sample_post_proof_changed", "Sample post stable proof digest changed.");
      if (c.audioTotalBytes !== b.audioTotalBytes || c.audioByteLength !== b.audioByteLength || c.contentRange !== b.contentRange)
        push("public.samplePost.contentRange", "sample_post_audio_range_changed", "Sample post audio length or Content-Range changed.");
      if (c.audioRangeSha256 !== b.audioRangeSha256)
        push("public.samplePost.audioRangeSha256", "sample_post_audio_bytes_changed", "Sample post audio byte range digest changed.");
    }
  }

  if (
    baseline.authenticated.status === "sign_in_pending" ||
    current.authenticated.status === "sign_in_pending"
  ) {
    push(
      "authenticated.status",
      "authenticated_sign_in_pending",
      "Authenticated continuity is pending sign-in on baseline or current snapshot.",
    );
  } else if (baseline.authenticated.status === "verified") {
    if (current.authenticated.status !== "verified") {
      push("authenticated.status", "authenticated_not_checked", "Baseline included verified authenticated continuity, but current check did not request it.");
    } else {
      if (current.authenticated.authorIdSha256 !== baseline.authenticated.authorIdSha256)
        push("authenticated.authorIdSha256", "authenticated_author_changed", "Authenticated author identity digest changed.");
      if (current.authenticated.accountIdSha256 !== baseline.authenticated.accountIdSha256)
        push("authenticated.accountIdSha256", "authenticated_account_changed", "Authenticated account identity digest changed.");
      if (current.authenticated.walletSha256 !== baseline.authenticated.walletSha256)
        push("authenticated.walletSha256", "authenticated_wallet_changed", "Authenticated wallet digest changed.");
      if (current.authenticated.profileSha256 !== baseline.authenticated.profileSha256)
        push("authenticated.profileSha256", "authenticated_profile_changed", "Authenticated owner profile fields changed from baseline.");
    }
  }

  return { matched: differences.length === 0, differences };
}
