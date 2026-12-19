/** Stage an unfunded, check-only Bee client. This module cannot launch a
 * process, create state, reach a node, submit a transaction or grant Live. */
import { BEE_BINARY_SHA256 as binary, BEE_PAYLOAD } from "./web2-bee-payload.ts";
import assert from "node:assert/strict";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { profileDigest } from "./profile-canonical.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "./record-verification.ts";
import { assertNoDirectLiveGraphBindings, validateWeb2LivePolicy } from "./web2-live-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

export interface Web2BeeSelection {
  schema: "pirate.local-bee-client/1";
  payment: "required";
  mode: "light";
  version: "2.8.5";
  binarySha256: string;
  shipmentSha256?: string;
  chainId: 100;
  community: string;
  hostWallet: string;
  owner: string;
  writer: string;
  gateway: string;
  checkPeerSha256: string;
  identityManifestSha256: string;
}
const fields = [
  "schema", "payment", "mode", "version", "binarySha256", "chainId",
  "community", "hostWallet", "owner", "writer", "gateway",
  "checkPeerSha256", "identityManifestSha256",
];
type Candidate = Omit<Web2RuntimeBindingPolicy, "issuedAt" | "expiresAt">;
const digest = (s: string) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s) && !/^0+$/.test(s);
const address = (s: string) => typeof s === "string" && /^0x[0-9a-f]{40}$/.test(s) && !/^0x0+$/.test(s);
function origin(value: string) {
  assert(typeof value === "string" && URL.canParse(value), "web2_bee_origin");
  const url = new URL(value);
  assert(url.protocol === "https:" && url.origin === value, "web2_bee_origin");
}

export function validateBeeSelection(p: Candidate): void {
  if (!Object.hasOwn(p, "liveClient")) return;
  const c = p.liveClient;
  assert(c && typeof c === "object" && !Array.isArray(c) &&
    Object.keys(c).length === fields.length + Number(Object.hasOwn(c, "shipmentSha256")) &&
    fields.every(k => Object.hasOwn(c, k)),
    "web2_bee_shape");
  if (Object.hasOwn(c, "shipmentSha256"))
    assert(digest(c.shipmentSha256!), "web2_bee_shipment_pin");
  if (Object.hasOwn(p, "live")) {
    assert(p.live && p.live.enabled === false, "web2_bee_mixed");
    validateWeb2LivePolicy(p.live);
  }
  assert(c.schema === "pirate.local-bee-client/1" && c.mode === "light" &&
    c.version === "2.8.5" && c.binarySha256 === binary && c.payment === "required" &&
    c.chainId === 100, "web2_bee_profile");
  assert(p.installationId && p.graph.installationId === p.installationId &&
    Number.isSafeInteger(p.generation) && p.generation > 0 &&
    typeof p.graph.durableScope === "string" && p.graph.durableScope.length > 0 &&
    p.preassignedCommunityKey && directoryInstanceId(6343, p.preassignedCommunityKey) === c.community,
    "web2_bee_community");
  assert(address(c.owner) && address(c.hostWallet) && c.owner !== c.hostWallet &&
    digest(c.checkPeerSha256) && digest(c.identityManifestSha256) &&
    c.checkPeerSha256 !== c.identityManifestSha256, "web2_bee_identity");
  origin(p.origin);
  origin(c.writer);
  origin(c.gateway);
  assert(new Set([p.origin,c.writer,c.gateway]).size === 3 &&
    Array.isArray(p.graph.allowedOrigins) && p.graph.allowedOrigins.includes(c.writer),
    "web2_bee_origin");
  assertNoDirectLiveGraphBindings(p.graph);
}

// No implicit inclusion, removal or migration during an ordinary upgrade.
export function assertBeeContinuity(prior?: Web2BeeSelection, next?: Web2BeeSelection) {
  assert(prior === undefined ? next === undefined :
    next !== undefined && profileDigest(prior) === profileDigest(next), "web2_bee_continuity");
}

export function beeState(p: Candidate) {
  validateBeeSelection(p);
  const c = p.liveClient;
  assert(c, "web2_bee_missing");
  const scope = profileDigest({ installationId: p.installationId,
    durableScope: p.graph.durableScope, community: c.community });
  return {
    root: "/var/lib/pirate-bee/" + scope, scope, owner: c.owner,
    identityManifestSha256: c.identityManifestSha256,
    mode: "0700", initialize: false, identityReadOnly: true, exclusiveWriter: true,
    restore: "complete-offline-snapshot-with-monotonic-issuer-counters",
  } as const;
}

const checks = ["/health", "/readiness", "/addresses", "/node", "/chainstate", "/peers"] as const;

export function packSignedBee(record: SignedRecord<Web2RuntimeBindingPolicy>, trust: TrustAnchor,
  expectedBodyDigest: string, now: number) {
  const p = verifyRecord(record, trust);
  assert(p.schema === "pirate.web2-runtime-binding-policy/1" &&
    profileDigest(p) === expectedBodyDigest && Number.isSafeInteger(now) &&
    Number.isSafeInteger(p.issuedAt) && Number.isSafeInteger(p.expiresAt) &&
    p.issuedAt <= now && now < p.expiresAt, "web2_bee_admission");
  const state = beeState(p);
  const c = p.liveClient!;
  return {
    schema: "pirate.web2-bee-pack/1", activation: "staged-only",
    policyDigest: profileDigest(record), installationId: p.installationId,
    generation: p.generation, community: c.community, chainId: c.chainId,
    hostWallet: c.hostWallet, gateway: c.gateway, payment: "required",
    canGoLive: false, checkoutEnabled: false, state,
    ...(c.shipmentSha256 ? { shipmentSha256: c.shipmentSha256 } : {}),
    executable: {
      platform: "linux-amd64", file: BEE_PAYLOAD, version: c.version, sha256: binary,
      argv: ["start", "--node-mode=light", "--mainnet=true", "--network-id=1",
        "--swap-enable=false", "--chequebook-enable=false", "--swap-initial-deposit=0",
        "--storage-incentives-enable=false", "--api-addr=127.0.0.1:1633",
        "--p2p-addr=:1634", "--blockchain-rpc-endpoint=http://127.0.0.1:18545",
        "--data-dir=" + state.root, "--password-file=/run/credentials/bee.password"],
    },
    isolation: { network: "dedicated-namespace", rpc: "read-only-gnosis",
      allowTransactions: false, allowWallet: false, allowUploads: false },
    interface: { origin: c.writer, authentication: "mutual-tls",
      checkPeerSha256: c.checkPeerSha256, methods: ["GET"], paths: [...checks] },
  } as const;
}
export type BeePack = ReturnType<typeof packSignedBee>;

/** Only a verified TLS socket may supply peer evidence. Never use request
 * headers. Re-derive the pack from active signed policy before mounting it. */
export function beeCheckPath(pack: BeePack, peer: {authorized: boolean; certificateSha256: string},
  method: string, target: string) {
  assert(peer.authorized === true && digest(peer.certificateSha256) &&
    peer.certificateSha256 === pack.interface.checkPeerSha256, "web2_bee_peer");
  assert(method === "GET" && checks.some(path => path === target), "web2_bee_route");
  return target;
}
