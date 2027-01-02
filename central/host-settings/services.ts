import assert from "node:assert/strict";
import { bytes32, exact, hashText, insist, integer, object, text } from "../../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../../packages/community/hosted-enrollment.ts";
import { address, decimal, httpsOrigin } from "../../packages/community/manifest-core.ts";
import { recognitionProfile } from "../../packages/recognition/intent.ts";
import { quicknetOffchainSource } from "../../packages/rewards/quicknet-authority.ts";
import { quicknetRuntimePin, rewardProgramScope, web2RewardProfile } from "../../packages/rewards/validation.ts";
import { parseCanonicalDanceSourceV2 } from "../../services/dance-canonical-verdict-publisher.ts";
import { songEngagementScope } from "../../services/song-verification.ts";
import { parseSpeechAdmissionPolicy } from "../../services/study-speech-admission.ts";
import { CENTRAL_TEN_YEAR_SECONDS, selectedNetwork } from "../network.ts";
import { canonicalDigest, canonicalPublicKeyIdentity } from "../record-signing.ts";
import type { Intent, SettingsSource } from "./index.ts";

export const HOST_FEATURES = ["study", "karaoke", "dance", "live", "rewards", "telegram"] as const;
export type HostFeature = (typeof HOST_FEATURES)[number];

const PLACEHOLDER = /<REPLACE|<[A-Z][A-Z0-9_|-]+>|<[A-Z][A-Z0-9_-]*\|[^>]*>/;

function refusePlaceholders(value: unknown, path: readonly string[] = []): void {
  if (typeof value === "string") {
    if (!PLACEHOLDER.test(value)) return;
    const names = path.map((name) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase());
    const odd = names.findIndex((name) => !/^[a-z0-9_]{1,40}$/.test(name));
    const shown = odd < 0 ? names : names.slice(0, odd);
    while (shown.join("_").length > 60) shown.pop();
    throw new Error(["host_setup_placeholder_in", ...(shown.length ? shown : ["services"])].join("_"));
  }
  if (Array.isArray(value)) value.forEach((item, index) => refusePlaceholders(item, [...path, String(index)]));
  else if (value !== null && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) {
      refusePlaceholders(name, path);
      refusePlaceholders(item, [...path, name]);
    }
  }
}

function optionalFields(value: unknown, required: string[], optional: string[] = []) {
  const row = object(value);
  exact(row, [...required, ...optional.filter((key) => Object.hasOwn(row, key))]);
  return row;
}

function hostServices(
  input: unknown,
  selectedFeatures: readonly HostFeature[],
  setup?: { returning?: true; rewardsProgramId: string },
) {
  const row = optionalFields(
    input,
    [
      "schema", "chainRpcUrl", "signing", "managedInputsTrust", "enrollment", "deployment",
      "signingKeyId", "moderationSigner", "recognition", "controller", "publishingWindow", "communityId", "funding",
    ],
    ["learning", "dance", "live", "rewards", "mirrors", "songEngagement"],
  );
  insist(row.schema === "pirate.web2-host-services/1", "host_setup_services_schema_invalid");
  const has = (name: HostFeature) => selectedFeatures.includes(name);
  insist(
    new Set(selectedFeatures).size === selectedFeatures.length &&
      selectedFeatures.every((name) => HOST_FEATURES.includes(name)),
    "host_setup_features_invalid",
  );
  insist(!has("rewards") || has("karaoke"), "host_setup_rewards_requires_karaoke");
  for (const [section, selected] of [
    ["learning", has("study") || has("karaoke")],
    ["dance", has("dance")],
    ["live", has("live")],
    ["rewards", has("rewards")],
  ] as const) {
    insist(Object.hasOwn(row, section) === selected, `host_setup_${section}_selection_mismatch`);
  }
  let songEngagement;
  if (Object.hasOwn(row, "songEngagement")) {
    const choice = object(row.songEngagement);
    const requested = Object.hasOwn(choice, "requested");
    const { veryAppId } = fields(choice, [requested ? "requested" : "enabled", "veryAppId"]);
    const communityId = bytes32(row.communityId);
    const scope = songEngagementScope(communityId);
    const code = "host_setup_song_engagement_invalid";
    const rewardsAppId = has("rewards") ? object(row.rewards).veryAppId : null;
    insist(typeof veryAppId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(veryAppId) && scope !== "0", code);
    const schema = "pirate.song-engagement/1";
    const purpose = "song-engagement";
    const identity = { communityId, scope, appId: veryAppId };
    if (requested) {
      insist(choice.requested === true && setup && (setup.returning === undefined || setup.returning === true), code);
      const rewardsScope = has("rewards") ? rewardProgramScope(setup.rewardsProgramId).externalNullifier : null;
      insist(
        rewardsScope !== scope &&
          (!has("rewards") || (typeof rewardsAppId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(rewardsAppId))),
        code,
      );
      songEngagement = { schema, requested: true, purpose, ...identity, rewardsAppId, rewardsScope };
    } else {
      insist(choice.enabled === false && rewardsAppId !== veryAppId, code);
      songEngagement = { schema, enabled: false, purpose, ...identity };
    }
  }
  const signing = fields(row.signing, ["origin", "closureSha256"]);
  const closure = bytes32(signing.closureSha256);
  const trust = fields(row.managedInputsTrust, ["keyId", "spki"]);
  const enrollment = fields(row.enrollment, ["notice", "policy"]);
  const policy = policyDocument(parsePolicyDocument(enrollment.policy));
  const notice = text(enrollment.notice, 8192);
  insist(hashText(notice) === policy.noticeSha256, "host_setup_notice_mismatch");
  const deployment = fields(row.deployment, ["freshness", "ipfsGateways", "managedOrigin", "postingPeriod", "posts"]);
  insist(Array.isArray(deployment.ipfsGateways) && deployment.ipfsGateways.length > 0, "host_setup_gateways_required");
  const window = fields(row.publishingWindow, ["validFrom", "expiresAt"]);
  const funding = optionalFields(row.funding, ["publisherMinimumWei"], ["drawingMinimumWei"]);
  const least = (value: unknown) => {
    insist(typeof value === "string" && /^[1-9][0-9]{0,30}$/.test(value), "host_setup_funding_invalid");
    return value;
  };
  endpoint(row.chainRpcUrl);
  endpoint(signing.origin);
  return {
    row,
    policy,
    notice,
    deployment,
    window,
    ...(songEngagement && { songEngagement }),
    publisherMinimumWei: least(funding.publisherMinimumWei),
    drawingMinimumWei: funding.drawingMinimumWei === undefined ? undefined : least(funding.drawingMinimumWei),
    rpcUrl: row.chainRpcUrl as string,
    signing: { origin: new URL(signing.origin as string).origin, closure },
    trust: { keyId: text(trust.keyId, 8192), spki: text(trust.spki, 8192) },
    recognition: recognitionProfile(row.recognition),
    controller: address(row.controller),
    moderationSigner: address(row.moderationSigner),
    signingKeyId: text(row.signingKeyId, 8192),
  };
}

type Row = Record<string, unknown>;
function fields(value: unknown, keys: string[]) {
  const row = object(value);
  exact(row, keys);
  return row;
}
function endpoint(value: unknown) {
  const url = new URL(text(value));
  assert(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash);
}
function current(from: unknown, until: unknown, now: number) {
  integer(from, 1, now);
  integer(until, now + 1, Number.MAX_SAFE_INTEGER);
}

function liveSelection(value: unknown, localOnly: boolean) {
  const live = object(value);
  address(live.hostWallet);
  const local = !Object.hasOwn(live, "swarmNodeUrl");
  assert(local || !localOnly);
  const keys = ["hostWallet"];
  if (!local) {
    keys.push("swarmNodeUrl", "swarmGatewayUrl");
    endpoint(live.swarmNodeUrl);
    endpoint(live.swarmGatewayUrl);
  }
  if (!local && Object.hasOwn(live, "postageBatchId")) {
    exact(live, [...keys, "postageBatchId"]);
    assert(typeof live.postageBatchId === "string" && /^(?!0{64}$)[a-f0-9]{64}$/.test(live.postageBatchId));
  } else {
    if (!local) {
      assert(address(live.paidOwner) !== live.hostWallet);
      keys.push("paidOwner");
    }
    exact(live, [...keys, "gnosisRpcUrls"]);
    assert(Array.isArray(live.gnosisRpcUrls) && new Set(live.gnosisRpcUrls).size === 2 && live.gnosisRpcUrls.length === 2);
    live.gnosisRpcUrls.forEach(endpoint);
  }
}

function contract(value: unknown, expected: string, runtime: string) {
  const receipt = fields(value, ["address", "runtimeCodeHash", "transactionHash", "blockHash"]);
  bytes32(receipt.transactionHash);
  bytes32(receipt.blockHash);
  assert(address(receipt.address) === expected && bytes32(receipt.runtimeCodeHash) === runtime);
}

// hostServices checks which sections are selected. Composition normally opens
// their contents later. Close them here too, before any public serialization.
function activities(row: Row, intent: Intent, contracts: Row, directory: string, runtime: string, posts: Row, chainId: number, now: number) {
  const dance = object(row.dance);
  const reviewer = Object.hasOwn(dance, "reviewerConsent");
  exact(dance, ["source", "captureTtlMs", "rulesDocument", "rubricText", "consent", "ownerWindow",
    ...(reviewer ? ["reviewerConsent"] : [])]);
  const doc = fields(dance.source, ["schema", "domain", "pin", "sourceHash", "capturePolicy", "capturePolicyRuntimeHash"]);
  fields(doc.domain, ["chainId", "verifier", "communityId"]);
  fields(doc.pin, ["directory", "directoryRuntimeHash", "learningRecords", "learningRecordsRuntimeHash", "posts",
    "postsRuntimeHash", "executionRule", "deploymentBlock", "runtimeCodeHash"]);
  const { source: { domain, pin } } = parseCanonicalDanceSourceV2(JSON.stringify(doc));
  assert(domain.chainId === BigInt(chainId) && domain.communityId === intent.communityId && pin.directory === directory &&
    pin.directoryRuntimeHash === runtime && pin.posts === posts.address && pin.postsRuntimeHash === posts.runtimeCodeHash);
  contract(contracts.dance, domain.verifier, pin.runtimeCodeHash);
  integer(dance.captureTtlMs, 1, Number.MAX_SAFE_INTEGER);
  assert(text(dance.rulesDocument, 8192) && text(dance.rubricText, 8192));
  const window = fields(dance.ownerWindow, ["validFromSeconds", "expiresAtSeconds"]);
  current(window.validFromSeconds, window.expiresAtSeconds, now);
  for (const value of reviewer ? [dance.consent, dance.reviewerConsent] : [dance.consent]) {
    const consent = fields(value, ["version", "text", "publicityText", "admission"]);
    assert(text(consent.version) && consent.admission === "admitted" && text(consent.publicityText) &&
      text(consent.text).includes(text(consent.publicityText)));
  }
  // Even Dance alone pins the Learning contract used at revision 2.
  contract(contracts.learning, pin.learningRecords, pin.learningRecordsRuntimeHash);
  if (!Object.hasOwn(row, "learning")) return;
  const learning = fields(row.learning, ["contract", "paymentToken", "speechAdmission"]);
  assert(address(learning.contract) === pin.learningRecords);
  const token = address(learning.paymentToken), limits = object(learning.speechAdmission);
  assert(!Object.hasOwn(limits, "communityId"));
  parseSpeechAdmissionPolicy({ ...limits, communityId: intent.communityId });
  if (!Object.hasOwn(row, "rewards")) return;
  const rewards = fields(row.rewards, ["token", "decimals", "operatorWallet", "payoutWallet", "veryAppId", "rpcUrl", "group"]);
  const { group, ...profile } = rewards;
  assert(address(rewards.token) === token);
  const params = fields(group, ["numerator", "denominator", "prizeAtomic", "delayMs", "sealMarginMs"]);
  web2RewardProfile(JSON.stringify({ ...profile, schema: "pirate.manual-rewards/1", mode: `quicknet-${chainId}`,
    chainId, ticketWallet: "", programId: intent.rewardsProgramId,
    quicknet: { ...params, verifierCodeHash: quicknetRuntimePin },
    resultSourceHash: quicknetOffchainSource({ operator: intent.addresses.operator, issuer: intent.addresses.publisher,
      contract: pin.learningRecords, token }), ...(intent.drawingWallet && { drawingWallet: intent.drawingWallet }) }));
}

export function checkPublicServices(row: Row, intent: Intent, source: SettingsSource, contracts?: Row, _primarySongsOnly = false) {
  const network = selectedNetwork(source.network ?? "testnet");
  const now = source.now ? source.now() : Math.floor(Date.now() / 1000);
  refusePlaceholders(row);
  const { policy, deployment, recognition, songEngagement, trust, window, drawingMinimumWei } =
    hostServices(row, intent.features, { rewardsProgramId: intent.rewardsProgramId });
  assert(row.controller === intent.controller && row.communityId === intent.communityId &&
    policy.serviceOrigin === source.origin && policy.deployment.chainId === network.chainId &&
    policy.registrarRevision === String(network.registrar.revision) &&
    canonicalDigest(policy) === source.policySha256 && canonicalDigest(object(row.enrollment).policy) === source.policySha256);
  assert(intent.discussion ? songEngagement && Object.hasOwn(songEngagement, "requested") : !songEngagement);
  assert(Boolean(intent.drawingWallet) === (drawingMinimumWei !== undefined));
  // Single scoped service issuer signs settings and managed service inputs,
  // while never matching the host's own issuer identity.
  assert(canonicalDigest(trust) === canonicalDigest(source.trust));
  assert(canonicalPublicKeyIdentity(trust) !== intent.issuerDigest);
  httpsOrigin(object(row.signing).origin);
  httpsOrigin(deployment.managedOrigin);
  (deployment.ipfsGateways as unknown[]).forEach(endpoint);
  assert(text(deployment.postingPeriod));
  const freshness = fields(deployment.freshness, ["maxSafeBlockAgeSeconds"]);
  assert(freshness.maxSafeBlockAgeSeconds === String(policy.maxSafeBlockAgeSeconds));
  const posts = fields(deployment.posts, ["address", "runtimeCodeHash", "deploymentBlock"]);
  address(posts.address);
  bytes32(posts.runtimeCodeHash);
  decimal(posts.deploymentBlock);
  current(window.validFrom, window.expiresAt, now);
  // Join advertised settings window to the single ten-year publishing term.
  assert((window.expiresAt as number) - (window.validFrom as number) === CENTRAL_TEN_YEAR_SECONDS);
  if (Object.hasOwn(row, "live")) liveSelection(row.live, intent.hostnameMode === "hns-primary");
  if (contracts) activities(row, intent, contracts, policy.deployment.directory, policy.deployment.directoryCodeHash, posts, network.chainId, now);
  return recognition;
}
