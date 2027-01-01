/** Read-only VPS settings. All trust and lookups belong to the mount. */
import assert from "node:assert/strict";
import { bytes32, CommunityError, exact, hashJson, hashText, integer, object } from "../../packages/community/common.ts";
import { address, httpsOrigin } from "../../packages/community/manifest-core.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { recognitionProfile } from "../../packages/recognition/intent.ts";
import { validateProviderBinding } from "../../packages/recognition/provider-binding.ts";
import { CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256, selectedNetwork } from "../network.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  sha256Hex,
  signRecord,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../record-signing.ts";
import { checkPublicServices, HOST_FEATURES, type HostFeature } from "./services.ts";

function checkRecognitionBinding(
  profileInput: unknown,
  bindingInput: unknown,
  credentials: { accessKey: string; host?: string },
) {
  const profile = recognitionProfile(profileInput);
  const row = object(bindingInput);
  const host = credentials.host ?? String(row.identifyHost);
  try {
    const binding = validateProviderBinding(bindingInput, profile, {
      host,
      accessKey: credentials.accessKey,
      accessSecret: "",
    });
    return {
      profileSha256: profile.sha256,
      providerBindingSha256: profile.providerBindingSha256,
      accessKeySha256: binding.accessKeySha256,
      identifyHostChecked: credentials.host !== undefined,
    };
  } catch {
    const digest = row.accessKeySha256;
    throw new Error(
      digest === hashText(credentials.accessKey)
        ? "host_setup_recognition_access_key_raw_sha256"
        : digest !== hashJson({ accessKey: credentials.accessKey })
          ? "host_setup_recognition_access_key_mismatch"
          : row.identifyHost !== host
            ? "host_setup_recognition_identify_host_mismatch"
            : row.namespace !== profile.namespace || hashJson(row) !== profile.providerBindingSha256
              ? "host_setup_recognition_profile_mismatch"
              : "host_setup_recognition_binding_invalid",
    );
  }
}

export interface Intent {
  schema: "pirate.web2-host-settings-request/1";
  network: string;
  chainId: number;
  audience: string;
  origin: string;
  hostnameMode: "web2" | "hns-primary";
  installationId: string;
  communityKey: string;
  communityId: string;
  controller: string;
  addresses: { publisher: string; operator: string; "live-feed": string };
  issuerDigest: string;
  rewardsProgramId: string;
  features: HostFeature[];
  discussion: boolean;
  shipmentSha256: string;
  serviceInterfaceSha256: string;
  drawingWallet?: string;
}

interface Evidence {
  trust: TrustAnchor;
  /** Read only current evidence. Never prepare a site or start provisioning here. */
  read(intentSha256: string, intent: Intent): Promise<SignedRecord<unknown> | undefined>;
}
export interface SettingsSource {
  network?: string;
  origin: string;
  shipmentSha256: string;
  policySha256: string;
  serviceInterfaceSha256?: string;
  trust: TrustAnchor;
  key: Uint8Array;
  /** Current admission and capacity check, without a reservation. */
  available(): Promise<boolean>;
  site: Evidence;
  /** Independent receipt validator's signed readback before registration. */
  activities?: Evidence;
  /** Independent signed readback proving the songs-only Handshake primary path
   * (fixed no-activity features, original-slot collector selection and
   * service-side routing) is supported for this approved installation. */
  primarySongsOnly?: Evidence;
  recognition: { binding: unknown; host: string; accessKey: string };
  now?: () => number;
}

const digest = (value: unknown) => typeof value === "string" && /^(?!0{64}$)[0-9a-f]{64}$/.test(value);
const headers = { "cache-control": "no-store" };
const refuse = (status: number, error: string) => Response.json({ error }, { status, headers });

// The pinned client sends compact JSON. Keep those exact bytes for the nonce-bound
// reply and reject ambiguous encodings (including repeated keys) before lookup.
async function parse(request: Request, source: SettingsSource, stage: string, chainId: number, serviceInterfaceSha256: string) {
  assert(request.headers.get("content-type") === "application/json" && !request.headers.has("content-encoding"));
  const reader = request.body!.getReader(), bytes = Buffer.alloc(8192);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, length);
      length += value.length;
    }
  } catch {
    void reader.cancel().catch(() => {});
    throw Error("invalid_body");
  } finally {
    reader.releaseLock();
  }
  const raw = bytes.subarray(0, length);
  const row = object(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(raw)));
  assert(raw.equals(Buffer.from(JSON.stringify(row))));
  const drawing = Object.hasOwn(row, "drawingWallet");
  exact(row, ["schema", "network", "chainId", "nonce", "audience", "origin", "hostnameMode", "installationId",
    "communityKey", "communityId", "controller", "addresses", "issuerDigest", "rewardsProgramId", "features",
    "discussion", "shipmentSha256", "serviceInterfaceSha256", ...(drawing ? ["drawingWallet"] : [])]);
  const { nonce, ...scope } = row;
  assert(row.schema === "pirate.web2-host-settings-request/1" && row.network === stage && row.chainId === chainId &&
    row.audience === source.origin && digest(nonce) && digest(row.issuerDigest) && digest(row.shipmentSha256) &&
    row.shipmentSha256 === source.shipmentSha256 && row.serviceInterfaceSha256 === serviceInterfaceSha256);
  const hostname = new URL(httpsOrigin(row.origin)).hostname, labels = hostname.split(".");
  assert(row.origin === "https://" + hostname && hostname.length <= 200 && labels.length >= 2 &&
    labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    /[a-z]/.test(labels.at(-1)!) && !hostname.endsWith(".localhost") && row.installationId === labels.join("-"));
  assert(row.hostnameMode === "web2" || (row.hostnameMode === "hns-primary" && labels.length === 2 &&
    labels.every(label => label.slice(2, 4) !== "--")));
  assert(row.communityId === directoryInstanceId(chainId, bytes32(row.communityKey)));
  bytes32(row.rewardsProgramId);
  const accounts = object(row.addresses);
  exact(accounts, ["publisher", "operator", "live-feed"]);
  const wallets = [row.controller, ...Object.values(accounts), ...(drawing ? [row.drawingWallet] : [])];
  assert(new Set(wallets.map(value => address(value))).size === wallets.length);
  const f = row.features;
  assert(typeof row.discussion === "boolean" && Array.isArray(f) && f.every(name => HOST_FEATURES.includes(name)) &&
    new Set(f).size === f.length && (!(f.includes("study") || f.includes("karaoke")) || f.includes("dance")) &&
    (!f.includes("rewards") || f.includes("karaoke")) && (!drawing || f.includes("rewards")));
  return { intent: scope as unknown as Intent, intentSha256: canonicalDigest(scope), requestSha256: sha256Hex(raw) };
}

function verified(record: SignedRecord<unknown>, trust: TrustAnchor, intentSha256: string, schema: string, now: number) {
  exact(object(record), ["schema", "keyId", "body", "signature"]);
  const body = object(verifyRecord(structuredClone(record), trust));
  assert(body.schema === schema && body.intentSha256 === intentSha256);
  const issuedAt = integer(body.issuedAt, 1, now);
  const until = integer(body.expiresAt, issuedAt + 1, issuedAt + 300);
  assert(until > now);
  return { body, until };
}

export async function hostSettings(request: Request, source?: SettingsSource): Promise<Response> {
  if (request.method !== "POST") return refuse(405, "post_required");
  if (!source) return refuse(503, "settings_unavailable");
  if (request.url !== source.origin + "/v1/host-settings") return refuse(404, "unknown_endpoint");
  let network;
  try { network = selectedNetwork(source.network ?? "testnet"); }
  catch { return refuse(503, "settings_unavailable"); }
  const serviceInterfaceSha256 = source.serviceInterfaceSha256 ?? CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256;
  const now = () => (source.now ? source.now() : Math.floor(Date.now() / 1000));
  const input = await parse(request, source, network.stage, network.chainId, serviceInterfaceSha256).catch(() => undefined);
  if (!input) return refuse(400, "invalid_settings_request");
  const { intent, intentSha256, requestSha256 } = input;
  try {
    httpsOrigin(source.origin);
    // The single scoped service issuer signs host-settings and may also issue
    // site evidence, but it must never equal the host's own issuer identity.
    for (const pin of [source.trust, source.site.trust]) assert(canonicalPublicKeyIdentity(pin) !== intent.issuerDigest);
    assert(await source.available() === true);
    const record = await source.site.read(intentSha256, intent);
    if (!record) return refuse(403, "site_not_approved");
    const site = verified(record, source.site.trust, intentSha256, "pirate.host-settings-site/1", now());
    exact(site.body, ["schema", "state", "intentSha256", "installationId", "issuedAt", "expiresAt", "services"]);
    // The verified installation ID is distinct from the VPS's local hostname slug.
    const installationId = bytes32(site.body.installationId);
    assert(site.body.state === "approved");
    const services = object(site.body.services);
    assert(!Object.hasOwn(services, "dance") && !Object.hasOwn(services, "learning"));
    let expiresAt = site.until;
    let primarySongsOnly: Record<string, unknown> | undefined;
    if (intent.hostnameMode === "hns-primary" && !intent.features.includes("dance")) {
      const evidence = source.primarySongsOnly;
      if (!evidence) return refuse(409, "hns_primary_activities_required");
      assert(canonicalPublicKeyIdentity(evidence.trust) !== intent.issuerDigest);
      const proof = await evidence.read(intentSha256, intent);
      if (!proof) return refuse(409, "hns_primary_activities_required");
      const verifiedPrimary = verified(proof, evidence.trust, intentSha256, "pirate.host-settings-primary-songs-only/1", now());
      const { body } = verifiedPrimary;
      exact(body, ["schema", "state", "issuedAt", "expiresAt", "intentSha256", "servicesSha256",
        "network", "chainId", "communityId", "installationId", "siteOrigin", "publisher",
        "features", "collectorSlot", "routingMode", "recognitionProfileSha256"]);
      assert(body.state === "approved" && body.network === network.stage && body.chainId === network.chainId &&
        body.communityId === intent.communityId && body.installationId === installationId &&
        body.siteOrigin === intent.origin && body.publisher === intent.addresses.publisher &&
        body.servicesSha256 === canonicalDigest(services) &&
        body.collectorSlot === "original" && body.routingMode === "shared-collectors" &&
        Array.isArray(body.features) && body.features.length === intent.features.length &&
        body.features.every((name, i) => name === intent.features[i]));
      primarySongsOnly = body;
      expiresAt = Math.min(expiresAt, verifiedPrimary.until);
    }
    let contracts: Record<string, unknown> | undefined;
    if (intent.features.includes("dance")) {
      const evidence = source.activities;
      if (!evidence) return refuse(409, "activity_receipts_pending");
      assert(canonicalPublicKeyIdentity(evidence.trust) !== intent.issuerDigest);
      const receipt = await evidence.read(intentSha256, intent);
      if (!receipt) return refuse(409, "activity_receipts_pending");
      const activity = verified(receipt, evidence.trust, intentSha256, "pirate.host-settings-activities/1", now());
      const { body } = activity;
      const learning = intent.features.includes("study") || intent.features.includes("karaoke");
      exact(body, ["schema", "state", "issuedAt", "expiresAt", "intentSha256", "servicesSha256",
        "network", "chainId", "communityId", "installationId", "controller", "publisher",
        "contracts", "dance", ...(learning ? ["learning"] : [])]);
      assert(body.state === "confirmed" && body.network === network.stage && body.chainId === network.chainId &&
        body.communityId === intent.communityId && body.installationId === installationId &&
        body.controller === intent.controller && body.publisher === intent.addresses.publisher &&
        body.servicesSha256 === canonicalDigest(services));
      contracts = object(body.contracts);
      exact(contracts, ["dance", "learning"]);
      services.dance = body.dance;
      if (learning) services.learning = body.learning;
      expiresAt = Math.min(expiresAt, activity.until);
    }
    const profile = checkPublicServices(services, intent, source, contracts, primarySongsOnly !== undefined);
    if (primarySongsOnly) assert(primarySongsOnly.recognitionProfileSha256 === profile.sha256);
    const { binding, accessKey, host } = source.recognition;
    assert(typeof host === "string" && host && typeof accessKey === "string" && accessKey);
    const recognition = checkRecognitionBinding(profile, binding, { accessKey, host });
    assert(recognition.identifyHostChecked);
    const issuedAt = now();
    assert(issuedAt < expiresAt && expiresAt - issuedAt <= 300);
    const result = signRecord({ schema: "pirate.web2-host-settings/1", requestSha256, issuedAt, expiresAt,
      services, recognition }, source.trust, source.key);
    const json = JSON.stringify(result);
    assert(Buffer.byteLength(json) <= 256 * 1024);
    return new Response(json, { headers: { ...headers, "content-type": "application/json" } });
  } catch (error) {
    if (error instanceof CommunityError && error.status === 409) {
      return refuse(409, error.code);
    }
    // Neither malformed evidence nor a provider failure may echo private input.
    return refuse(503, "settings_unavailable");
  }
}
