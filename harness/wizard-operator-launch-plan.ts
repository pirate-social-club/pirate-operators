// The reviewed inputs of one launch sitting.
//
// The plan is one private file, approved by the SHA-256 of its bytes. It carries
// the host's signed binding policy and the host issuer's public key. The site
// address, community, publisher and installation come only from that policy, after
// its signature has been checked. Nothing here has a default, and no deployment
// is named in the code.
//
// The issuer key is part of the plan, so its signature check alone does not prove
// which host signed. The reviewer compares the key with the host's installed
// issuer record before approving the plan.
//
// {
//   "schema": "pirate.wizard-launch-plan/1",
//   "communityName": "...", "signingOrigin": "https://...",
//   "trust": { "keyId": "...", "spki": "..." },
//   "hostPolicy": { the signed pirate.web2-runtime-binding-policy/1 record },
//   "preflightBundleSha256": "64 hex characters",
//   "song": { "title": "...", "lyrics": "...",
//     "files": { "mix": { "bytes": 1, "sha256": "..." }, "vocals": {}, "instrumental": {} } }
// }
import { createJSON, hash, installationReference, rawDigest } from "../deploy/linux/backend-state.ts";
import { readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { ProvisioningInputsBundle } from "../deploy/linux/web2-provisioning-preflight.ts";
import { exact, insist, integer, MAX_AUDIO_BYTES, object, text } from "../packages/community/common.ts";
import { namedHost } from "../packages/community/named-host.ts";
import { directoryInstanceId, sharedBytes32 } from "../packages/community/shared-identity.ts";
import type { LaunchSong } from "./wizard-operator-launch-drive.ts";
import { OperatorRefusal } from "./wizard-operator-pair-browser.ts";

const CHAIN_ID = 6343;

export interface LaunchPlan {
  /** The one HTTPS address this sitting may open. */
  origin: string;
  domain: string;
  communityId: string;
  publisher: string;
  /** The host installation, which is not the Directory installation. */
  installationId: string;
  communityName: string;
  signingOrigin: string;
  preflightBundleSha256: string;
  song: LaunchSong;
}

function httpsOrigin(value: unknown): string {
  insist(typeof value === "string", "launch_origin_invalid");
  const url = new URL(value);
  // Comparing with the parsed origin refuses a path, a login and any other spelling.
  insist(url.protocol === "https:" && url.origin === value && url.port === "" &&
    url.hostname.includes(".") && namedHost(url.hostname) && !url.hostname.endsWith(".eth"), "launch_origin_invalid");
  return value;
}

function plainText(value: unknown, max: number, pattern: RegExp): string {
  const given = text(value, max);
  insist(given.trim() === given && given !== "" && !pattern.test(given), "launch_text_invalid");
  return given;
}

const sha256 = (value: unknown): string => {
  insist(typeof value === "string" && rawDigest(value), "launch_digest_invalid");
  return value;
};

function songOf(value: unknown): LaunchSong {
  const song = object(value), files = object(song.files);
  exact(song, ["title", "lyrics", "files"]);
  exact(files, ["mix", "vocals", "instrumental"]);
  const pin = (given: unknown) => {
    const file = object(given);
    exact(file, ["bytes", "sha256"]);
    return { bytes: integer(file.bytes, 1, MAX_AUDIO_BYTES), sha256: sha256(file.sha256) };
  };
  return {
    title: plainText(song.title, 200, /[\x00-\x1f]/),
    // A text area changes a carriage return, and the page could then never match.
    lyrics: plainText(song.lyrics, 20_000, /[\x00-\x09\x0b-\x1f]/),
    files: { mix: pin(files.mix), vocals: pin(files.vocals), instrumental: pin(files.instrumental) },
  };
}

function verified(value: unknown, now: number): LaunchPlan {
  const plan = object(value), trust = object(plan.trust), record = object(plan.hostPolicy);
  exact(plan, ["schema", "communityName", "signingOrigin", "trust", "hostPolicy", "preflightBundleSha256", "song"]);
  exact(trust, ["keyId", "spki"]);
  exact(record, ["schema", "keyId", "body", "signature"]);
  insist(plan.schema === "pirate.wizard-launch-plan/1", "launch_plan_invalid");

  const host = object(verifyRecord(record as unknown as SignedRecord<unknown>, trust as unknown as TrustAnchor));
  const installationId = text(host.installationId, 256);
  insist(host.schema === "pirate.web2-runtime-binding-policy/1" && installationReference(installationId) &&
    object(host.graph).installationId === installationId && object(host.target).installationId === installationId,
    "launch_host_invalid");
  insist(integer(host.issuedAt, 1, Number.MAX_SAFE_INTEGER) <= now &&
    integer(host.expiresAt, 1, Number.MAX_SAFE_INTEGER) > now, "launch_host_inactive");
  // Both are optional in the stock policy. Launch needs them to know the community before Connect.
  const publisher = text(object(host.publisherCustody).publisher, 42);
  insist(/^0x[0-9a-f]{40}$/.test(publisher) && !/^0x0+$/.test(publisher), "launch_publisher_invalid");
  const communityId = directoryInstanceId(CHAIN_ID, sharedBytes32(host.preassignedCommunityKey));

  const origin = httpsOrigin(host.origin), signingOrigin = httpsOrigin(plan.signingOrigin);
  insist(signingOrigin !== origin, "launch_origin_invalid");
  return {
    origin, signingOrigin, domain: new URL(origin).hostname, communityId, publisher, installationId,
    communityName: plainText(plan.communityName, 128, /[\x00-\x1f]/),
    preflightBundleSha256: sha256(plan.preflightBundleSha256), song: songOf(plan.song),
  };
}

/** Reads the plan only if it is the approved file. Every refusal looks the same from outside. */
export async function readLaunchPlan(path: string, approval: string): Promise<LaunchPlan> {
  try {
    const raw = await readPrivateText(path);
    insist(rawDigest(approval) && hash(raw) === approval, "launch_plan_not_approved");
    return Object.freeze(verified(JSON.parse(raw), Date.now()));
  } catch {
    // Parser and file errors can quote the plan.
    throw new OperatorRefusal("identity_mismatch");
  }
}

/**
 * Copies the reviewed preflight bundle into the handoff directory and returns
 * the copy's path. The stock preflight reads its bundle more than once, and only
 * the copy is certain to stay the one that was checked.
 *
 * The bundle must describe this launch. Otherwise a green report could belong to
 * another site or signing helper. `origin` is the local Wizard address, which
 * also opens the signing window.
 */
export async function keepReviewedBundle(path: string, plan: LaunchPlan, origin: string, directory: string): Promise<string> {
  const unreadable = (): never => { throw new OperatorRefusal("handoff_unverified"); };
  const raw = await readPrivateText(path).catch(unreadable);
  if (hash(raw) !== plan.preflightBundleSha256) throw new OperatorRefusal("identity_mismatch");
  const bundle = await (async () => object(JSON.parse(raw)) as unknown as ProvisioningInputsBundle)().catch(unreadable);
  if (bundle.wizard?.origin !== origin || bundle.dns?.hostname !== plan.domain ||
      bundle.signingHelper?.signingOrigin !== plan.signingOrigin || bundle.signingHelper.openerOrigin !== origin)
    throw new OperatorRefusal("bundle_origin_mismatch");
  const saved = await createJSON(directory, "preflight-bundle", bundle).catch(unreadable);
  return directory + "/" + saved.relativePath;
}
