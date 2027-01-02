/** One read-only, pre-registration request. The pinned launcher supplies
 * origin and trust through a pipe. No input from the service selects either. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { bytes32, exact, jsonBody, object } from "../../packages/community/common.ts";
import { hash } from "./backend-state.ts";
import { canonicalDigest, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { canonicalProfile } from "./profile-canonical.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "./web2-grant-contract.ts";
import { hostServices, refusePlaceholders, type HostFacts } from "./web2-host-compose.ts";
import { selectedWeb2Network } from "./web2-network-profile.ts";
import { serviceInterfaceBytes } from "./web2-service-interface.ts";

interface SettingsRequest {
  origin: string;
  trust: TrustAnchor;
  intent: {
    origin: string; installationId: string; communityId: string; issuerDigest: string;
    hostnameMode: string; communityKey: string; drawingWallet?: string;
    addresses: Record<string, string>; rewardsProgramId: string; features: HostFacts["features"];
    controller: string; discussion: boolean; shipmentSha256: string; serviceInterfaceSha256: string;
  };
}

export async function sharedSettings({ origin, trust, intent }: SettingsRequest, send = fetch) {
  assert(new URL(origin).origin === origin && origin.startsWith("https://") && trust?.spki && trust.keyId,
    "shared_service_unavailable");
  const network = selectedWeb2Network("testnet");
  assert(intent.serviceInterfaceSha256 === hash(serviceInterfaceBytes), "shared_interface_mismatch");
  const request = JSON.stringify({ ...intent, schema: "pirate.web2-host-settings-request/1", network: network.stage,
    chainId: network.chainId, audience: origin, nonce: randomBytes(32).toString("hex") });
  const response = await send(origin + "/v1/host-settings", {
    method: "POST", body: request, redirect: "error", credentials: "omit", cache: "no-store",
    headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(20_000),
  }).catch(() => { throw Error("shared_service_unavailable"); });
  if (response.status === 403 && !response.redirected) {
    // Central emits 29 bytes. Keep the limit below even a duplicate error field.
    const denial = await jsonBody(response, 32).catch(() => null);
    if (denial?.error === "site_not_approved" && Object.keys(denial).length === 1) {
      throw Error("site_not_approved");
    }
  }
  assert(response.status === 200 && !response.redirected, "shared_settings_unavailable");
  const record = await jsonBody(response, 256 * 1024);
  exact(record, ["schema", "keyId", "body", "signature"]);
  const body = object(verifyRecord(record as unknown as SignedRecord<unknown>, trust));
  exact(body, ["schema", "requestSha256", "issuedAt", "expiresAt", "services", "recognition"]);
  assert(body.schema === "pirate.web2-host-settings/1" && body.requestSha256 === hash(request), "shared_request_mismatch");
  const now = Math.floor(Date.now() / 1000), { issuedAt, expiresAt } = body;
  assert(typeof issuedAt === "number" && Number.isSafeInteger(issuedAt) && issuedAt <= now &&
    typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && now < expiresAt && expiresAt - issuedAt <= 300,
    "shared_evidence_expired");

  refusePlaceholders(body.services);
  const { row, policy, controller, recognition, songEngagement, trust: managedTrust, window } = hostServices(body.services, intent.features,
    { rewardsProgramId: intent.rewardsProgramId });
  assert(canonicalDigest(trust) !== intent.issuerDigest &&
    canonicalDigest(managedTrust) === canonicalDigest(trust) &&
    typeof window.validFrom === "number" && Number.isSafeInteger(window.validFrom) &&
    typeof window.expiresAt === "number" && Number.isSafeInteger(window.expiresAt) &&
    window.expiresAt - window.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS &&
    policy.deployment.chainId === network.chainId &&
    policy.registrarRevision === network.sharedRegistrarRevision &&
    policy.serviceOrigin === origin &&
    row.communityId === intent.communityId && controller === intent.controller, "shared_settings_mismatch");
  assert(intent.discussion === true ? songEngagement && Object.hasOwn(songEngagement, "requested") :
    intent.discussion === false && !songEngagement, "shared_discussion_mismatch");

  // Only the service has provider credentials. Require its signed result of
  // checking the actual identify host and access key against this binding.
  const checked = object(body.recognition);
  exact(checked, ["profileSha256", "providerBindingSha256", "accessKeySha256", "identifyHostChecked"]);
  assert(checked.profileSha256 === recognition.sha256 && checked.providerBindingSha256 === recognition.providerBindingSha256 &&
    checked.identifyHostChecked === true && bytes32(checked.accessKeySha256), "shared_recognition_mismatch");
  return { services: canonicalProfile(row), recognition: checked, expiresAt };
}
