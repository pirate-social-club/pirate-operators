import { sha256, type Hex } from "viem";
import { canonical, exact, hashJson, insist, integer, jsonBody, object } from "../packages/community/common.ts";
import { assertDeployment, type Enrollment } from "../packages/community/hosted-enrollment.ts";
import { allOperations, loadEnrollment, requireActive } from "../packages/community/hosted-enrollment-store.ts";
import type { HostedRuntime } from "../packages/community/hosted-topup-chain.ts";
import { sharedBytes32 } from "../packages/community/shared-identity.ts";
import {
  authenticateHostedRequest, createHostedEnrollmentService, hostedError, hostedResponse,
  ownHostedRuntime, readHostedRequest, type InstallationAdmission,
} from "../services/hosted-community-enrollment.ts";
import type { PrimaryConfiguration } from "../services/hosted-primary-runtime.ts";
import { isCanonicalSharedLabel } from "../packages/community-names/v4-codec.ts";
import { namedHost } from "../packages/community/named-host.ts";
import { readBounded } from "../packages/community/ipfs.ts";
import {
  authenticate, checkChallenge, lifetimeMs, peerResponse, remaining, requireValid,
  verifierKeys, verifyTag, VerifierFailure, type VerifierKeys,
} from "../packages/community/hns-verifier-exchange.ts";
import { CENTRAL_TEN_YEAR_SECONDS, selectedNetwork, type ActiveNetworkProfile } from "./network.ts";

// Provision one private, authenticated exchange per network. It has no URL
// argument. Only this dependency may resolve a name, check its control,
// restrict connections to public peers and validate TLS before reading.
export type SharedVerifier = VerifierKeys & {
  verifierId: string;
  exchange(init: RequestInit): Promise<Response>;
};

export interface RegistrationOptions {
  network?: string;
  requireCredentialBinding?: boolean;
  openPublisherTopup?: boolean;
}

function privateVerifier(input: SharedVerifier) {
  const { verifierId } = input;
  insist(typeof verifierId === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(verifierId) &&
    typeof input.exchange === "function", "central_verifier_unavailable", 503);
  const keys = verifierKeys(input);
  const exchange = input.exchange.bind(input);
  return { verifierId, keys, exchange };
}

function checkOrigin(origin: string, primary: boolean) {
  const { hostname } = new URL(origin);
  const labels = hostname.split(".");
  insist(origin === "https://" + hostname && namedHost(hostname) && labels.length >= 2 &&
    !/(^|\.)(localhost|local|internal|home\.arpa|onion)$/.test(hostname) &&
    (!primary || (labels.length === 2 && labels.every(label => isCanonicalSharedLabel(label)))),
    "installation_origin_invalid", 409);
  return primary;
}

function expectedHostInstallationId(origin: string): string {
  return new URL(origin).hostname.split(".").join("-");
}

// Same IPv4-only placement as the primary approval protocol. Disallow
// special-use ranges even when an authenticated verifier reports one.
function publicPeer(value: unknown) {
  const peer = object(value);
  exact(peer, ["ipv4", "ipv6", "spkiSha256"]);
  const { ipv4, ipv6, spkiSha256 } = peer;
  requireValid(typeof ipv4 === "string" && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(ipv4) &&
    new URL("https://" + ipv4).hostname === ipv4 && ipv6 === null &&
    typeof spkiSha256 === "string" && /^[a-f0-9]{64}$/.test(spkiSha256) && !/^0+$/.test(spkiSha256));
  const [a, b, c] = ipv4.split(".").map(Number);
  requireValid(a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 ||
      (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113));
  return { ipv4, ipv6, spkiSha256 };
}

type Verifier = ReturnType<typeof privateVerifier>;
async function verifyPrimary(r: HostedRuntime, network: ActiveNetworkProfile, verifier: Verifier, e: Enrollment, primary: boolean,
  challenge: string, init: RequestInit, authorizationHash: Hex, previousSequence: number) {
  const origin = e.plan.config.app.origin;
  checkOrigin(origin, primary);
  checkChallenge(challenge, origin);
  const { communityId, installationId } = e.plan.profile;
  const { searchParams } = new URL(challenge);
  requireValid(searchParams.get("enrollmentId") === e.id && searchParams.get("communityId") === communityId &&
    searchParams.get("installationId") === installationId && init.signal && init.redirect === "manual" &&
    init.method === "GET" && init.cache === "no-store");
  const start = Date.now();
  const issuedAt = r.now();
  const request = {
    schema: "pirate.installation-observation-request/1", network: network.stage, chainId: e.plan.profile.chainId,
    serviceOrigin: r.policy.serviceOrigin, verifierId: verifier.verifierId, mode: primary ? "hns-primary" : "web2",
    enrollmentId: e.id, communityId, installationId, origin, planCommitment: e.plan.commitment,
    challenge, nonce: searchParams.get("nonce")!, authorizationHash, previousSequence,
    issuedAt, validUntil: issuedAt + lifetimeMs / 1000,
  };
  const body = new TextEncoder().encode(canonical(request));
  const tag = await authenticate(verifier.keys.request, body);
  const signal = AbortSignal.any([init.signal, AbortSignal.timeout(remaining(start))]);
  const response = await verifier.exchange({
    method: "POST", redirect: "manual", cache: "no-store", signal, body,
    headers: { "content-type": "application/json", "x-pirate-request": tag },
  });
  requireValid(response.status === 200 && !response.redirected &&
    response.headers.get("content-type") === "application/json" &&
    response.headers.get("cache-control") === "no-store" &&
    (!response.headers.has("age") || response.headers.get("age") === "0"));
  const bytes = await readBounded(response, 128 * 1024 + 1024);
  await verifyTag(verifier.keys.answer, response.headers.get("x-pirate-answer"), bytes, tag);
  signal.throwIfAborted();
  remaining(start);
  const end = bytes.indexOf(10);
  requireValid(end > 0 && end < 1024 && bytes.length - end - 1 <= 128 * 1024);
  const line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
  const observation = object(JSON.parse(line));
  exact(observation, ["requestHash", "verifierId", "observedAt", "validUntil", "authority", "tlsVerified", "peer"]);
  const { observedAt, validUntil } = observation;
  requireValid(canonical(observation) === line && observation.requestHash === hashJson(request) &&
    observation.verifierId === verifier.verifierId && observation.tlsVerified === true &&
    observation.authority === (primary ? "handshake-control-and-resolution" : "web2-dns") &&
    typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt >= issuedAt &&
    typeof validUntil === "number" && Number.isSafeInteger(validUntil) && validUntil <= request.validUntil &&
    observedAt <= r.now() && r.now() < validUntil);
  const peer = publicPeer(observation.peer);
  const readback = bytes.slice(end + 1);
  return { peer, observation: { ...observation, readbackSha256: sha256(readback), authorizationHash },
    nonce: request.nonce, start, validUntil,
    response: peerResponse(new Response(readback, {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    }), peer) };
}

export type Placement = {
  network: ActiveNetworkProfile["stage"]; serviceOrigin: string; verifierId: string; primary: boolean;
  enrollmentId: Hex; installationId: Hex; communityId: Hex; origin: string; planCommitment: Hex;
  generation: number; hostFingerprint: string; commitmentHash: Hex;
  peer: ReturnType<typeof publicPeer>;
  credentialBinding?: {
    credentialSha256: Hex;
    hostInstallationId: string;
    planDigest: string;
  };
  reviewedWindow?: {
    validFrom: number;
    expiresAt: number;
  };
};

async function placement(db: D1Database, id: Hex): Promise<Placement | undefined> {
  const row = await db.prepare("SELECT binding FROM installation_admissions WHERE enrollment_id=?")
    .bind(id).first<{ binding: string }>();
  return row ? JSON.parse(row.binding) : undefined;
}

function matches(r: HostedRuntime, network: ActiveNetworkProfile, e: Enrollment, site: Placement) {
  return site.network === network.stage && site.serviceOrigin === r.policy.serviceOrigin &&
    site.enrollmentId === e.id && site.installationId === e.plan.profile.installationId &&
    site.communityId === e.plan.profile.communityId && site.origin === e.plan.config.app.origin &&
    site.planCommitment === e.plan.commitment;
}

// A single HTTP request owns its observation. Never carry a peer between
// callers. The hosted journal authorizes the move and consumes its sequence.
function withAdmission(r: HostedRuntime, network: ActiveNetworkProfile, db: D1Database, verifier: Verifier, path: string,
  body: Record<string, unknown>, requireCredentialBinding: boolean, saved?: Placement) {
  const move = path === "/primary-recheck" ? object(body.message) : undefined;
  const primary = move || path === "/status" ? saved?.primary === true : body.hostnameMode === "hns-primary";
  const previousSequence = move ? Number(move.previousSequence) : 0;
  let site = saved;
  let evidence: Awaited<ReturnType<typeof verifyPrimary>> | undefined;
  const runtime = { ...r, primary: {
    ...r.primary!,
    listed: (origin: string) => checkOrigin(origin, primary),
    installation(origin: string) {
      if (!primary || !site?.primary || site.origin !== origin) return;
      if (evidence) {
        remaining(evidence.start);
        insist(r.now() < evidence.validUntil, "central_observation_invalid", 503);
      }
      const { enrollmentId, communityId, installationId } = site;
      const peer = move && evidence ? evidence.peer : site.peer;
      const hostFingerprint = move && evidence ? String(move.hostFingerprint).slice(2) : site.hostFingerprint;
      return { enrollmentId, communityId, installationId, previousSequence, hostFingerprint, ...peer };
    },
  } };
  const admission: InstallationAdmission = {
    async read(e, challenge, init) {
      try {
        if (move) requireValid(saved?.primary && matches(r, network, e, saved) && saved.verifierId === verifier.verifierId);
        evidence = await verifyPrimary(r, network, verifier, e, primary, challenge, init, hashJson(body), previousSequence);
        return evidence.response;
      } catch (error) {
        if (error instanceof VerifierFailure) throw error;
        throw new VerifierFailure();
      }
    },
    async admit(e, checked) {
      const { commitment, observed } = checked;
      insist(evidence && observed === evidence.peer, "central_observation_invalid", 503);
      insist(!primary || /^[a-f0-9]{64}$/.test(commitment.hostFingerprint), "installation_plan_commitment_invalid", 409);
      if (path === "/redeem") await requireActive(r.db, e, r.now());
      insist(r.now() < evidence.validUntil, "central_observation_invalid", 503);
      remaining(evidence.start);
      if (requireCredentialBinding) {
        insist(checked.credentialBinding, "installation_credential_binding_required", 409);
      }
      const credentialBinding = checked.credentialBinding;
      const { communityId, installationId } = e.plan.profile;
      let reviewedWindow: { validFrom: number; expiresAt: number } | undefined;
      if (credentialBinding) {
        insist(
          credentialBinding.hostInstallationId === expectedHostInstallationId(e.plan.config.app.origin),
          "installation_credential_binding_invalid",
          409,
        );
        // Refuse genuinely conflicting global identities BEFORE sending any on-chain registration tx,
        // while allowing exact retries and allowing distinct hostnames that share a lossy slug.
        const existingCreds = await db.prepare(
          `SELECT community_id, enrollment_id, installation_id, host_installation_id, credential_sha256, plan_digest
           FROM community_credentials
           WHERE community_id=? OR enrollment_id=? OR installation_id=? OR credential_sha256=? OR plan_digest=?`,
        )
          .bind(
            communityId,
            e.id,
            installationId,
            credentialBinding.credentialSha256,
            credentialBinding.planDigest,
          )
          .all<{
            community_id: string;
            enrollment_id: string;
            installation_id: string;
            host_installation_id: string;
            credential_sha256: string;
            plan_digest: string;
          }>();
        for (const row of existingCreds.results) {
          insist(
            row.community_id === communityId &&
              row.enrollment_id === e.id &&
              row.installation_id === installationId &&
              row.host_installation_id === credentialBinding.hostInstallationId &&
              row.credential_sha256 === credentialBinding.credentialSha256 &&
              row.plan_digest === credentialBinding.planDigest,
            "central_registration_conflict",
            409,
          );
        }
        const pendingAdmissions = await db.prepare(
          `SELECT enrollment_id FROM installation_admissions
           WHERE enrollment_id!=? AND (
             community_id=? OR installation_id=? OR
             json_extract(binding, '$.credentialBinding.credentialSha256')=? OR
             json_extract(binding, '$.credentialBinding.planDigest')=?
           ) LIMIT 1`,
        )
          .bind(
            e.id,
            communityId,
            installationId,
            credentialBinding.credentialSha256,
            credentialBinding.planDigest,
          )
          .first<{ enrollment_id: string }>();
        insist(!pendingAdmissions, "central_registration_conflict", 409);

        // Require the exact reviewed ten-year publishingWindow from signed host settings
        // before admitting any shared registration or submitting any on-chain effect.
        const win = await db.prepare(
          `SELECT reviewed_valid_from, reviewed_expires_at FROM host_settings_windows
           WHERE community_id=? AND origin=? AND controller=? AND publisher=? AND host_installation_id=?`,
        )
          .bind(
            communityId,
            e.plan.config.app.origin,
            e.plan.config.controller,
            e.plan.config.publisher,
            credentialBinding.hostInstallationId,
          )
          .first<{ reviewed_valid_from: number; reviewed_expires_at: number }>()
          .catch(() => null);
        if (
          win &&
          Number.isSafeInteger(win.reviewed_valid_from) &&
          Number.isSafeInteger(win.reviewed_expires_at) &&
          win.reviewed_expires_at - win.reviewed_valid_from === CENTRAL_TEN_YEAR_SECONDS
        ) {
          reviewedWindow = { validFrom: win.reviewed_valid_from, expiresAt: win.reviewed_expires_at };
        }
        if (requireCredentialBinding) {
          insist(reviewedWindow !== undefined, "central_host_settings_required", 409);
        }
      }
      const binding: Placement = {
        network: network.stage, serviceOrigin: r.policy.serviceOrigin, verifierId: verifier.verifierId, primary,
        enrollmentId: e.id, installationId, communityId, origin: e.plan.config.app.origin,
        planCommitment: e.plan.commitment, generation: commitment.generation,
        hostFingerprint: commitment.hostFingerprint, commitmentHash: hashJson(commitment), peer: evidence.peer,
        ...(credentialBinding ? { credentialBinding } : {}),
        ...(reviewedWindow ? { reviewedWindow } : {}),
      };
      const json = canonical(binding);
      await db.prepare(`INSERT INTO installation_admissions
        (enrollment_id,installation_id,community_id,binding,challenge_nonce,observation)
        VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .bind(e.id, installationId, communityId, json, evidence.nonce, canonical(evidence.observation)).run();
      site = await placement(db, e.id);
      insist(site && canonical(site) === json, "central_admission_conflict", 409);
      insist(r.now() < evidence.validUntil, "central_observation_invalid", 503);
      remaining(evidence.start);
    },
  };
  return { runtime, admission };
}

function settings(network: ActiveNetworkProfile, e: Enrollment) {
  const { chainId, directory, communityId, installationId } = e.plan.profile;
  return canonical({
    network: network.stage, chainId, directory, communityId, installationId,
    origin: e.plan.config.app.origin, configurationUri: e.plan.uri, publisher: e.plan.config.publisher,
  });
}

async function materialize(
  r: HostedRuntime,
  network: ActiveNetworkProfile,
  db: D1Database,
  id: Hex,
  approved: boolean,
  limit: number,
  requireReviewedWindow: boolean,
) {
  const e = await loadEnrollment(r.db, id);
  if (e.plan.profile.chainId !== network.chainId) return;
  const op = (await allOperations(r.db, id)).find(row => row.kind === "registration");
  if (op?.state !== "consumed") return;
  insist(op.tx_hash && op.receipt, "central_receipt_missing", 503);
  const site = await placement(db, id);
  insist(site && matches(r, network, e, site) && (!site.primary || approved), "central_admission_missing", 409);
  const { communityId, installationId } = e.plan.profile;
  const data = settings(network, e);
  // A retry after a lost D1 reply may only recover the exact same row.
  await db.prepare(`INSERT INTO communities
    (community_id,installation_id,enrollment_id,registration_tx,settings,daily_limit)
    VALUES(?,?,?,?,?,?) ON CONFLICT(community_id) DO NOTHING`)
    .bind(communityId, installationId, id, op.tx_hash, data, limit).run();
  const saved = await db.prepare(`SELECT 1 FROM communities WHERE community_id=? AND
    installation_id=? AND enrollment_id=? AND registration_tx=? AND settings=?`)
    .bind(communityId, installationId, id, op.tx_hash, data).first();
  insist(saved, "central_registration_conflict", 409);
  if (site.credentialBinding) {
    const { hostInstallationId, credentialSha256, planDigest } = site.credentialBinding;
    let reviewedValidFrom: number | null = site.reviewedWindow?.validFrom ?? null;
    let reviewedExpiresAt: number | null = site.reviewedWindow?.expiresAt ?? null;
    if (reviewedValidFrom === null || reviewedExpiresAt === null) {
      const win = await db.prepare(
        `SELECT reviewed_valid_from, reviewed_expires_at FROM host_settings_windows
         WHERE community_id=? AND origin=? AND controller=? AND publisher=? AND host_installation_id=?`,
      )
        .bind(
          communityId,
          e.plan.config.app.origin,
          e.plan.config.controller,
          e.plan.config.publisher,
          hostInstallationId,
        )
        .first<{ reviewed_valid_from: number; reviewed_expires_at: number }>()
        .catch(() => null);
      if (
        win &&
        Number.isSafeInteger(win.reviewed_valid_from) &&
        Number.isSafeInteger(win.reviewed_expires_at) &&
        win.reviewed_expires_at - win.reviewed_valid_from === CENTRAL_TEN_YEAR_SECONDS
      ) {
        reviewedValidFrom = win.reviewed_valid_from;
        reviewedExpiresAt = win.reviewed_expires_at;
      }
    }
    if (requireReviewedWindow) {
      insist(
        reviewedValidFrom !== null &&
          reviewedExpiresAt !== null &&
          reviewedExpiresAt - reviewedValidFrom === CENTRAL_TEN_YEAR_SECONDS,
        "central_host_settings_required",
        409,
      );
    }
    await db.prepare(`INSERT INTO community_credentials
      (community_id,enrollment_id,installation_id,host_installation_id,credential_sha256,plan_digest,reviewed_valid_from,reviewed_expires_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(community_id) DO NOTHING`)
      .bind(
        communityId,
        id,
        installationId,
        hostInstallationId,
        credentialSha256,
        planDigest,
        reviewedValidFrom,
        reviewedExpiresAt,
      ).run();
    const savedCred = await db.prepare(`SELECT reviewed_valid_from, reviewed_expires_at FROM community_credentials
      WHERE community_id=? AND enrollment_id=? AND installation_id=? AND host_installation_id=? AND credential_sha256=? AND plan_digest=?`)
      .bind(communityId, id, installationId, hostInstallationId, credentialSha256, planDigest)
      .first<{ reviewed_valid_from: number | null; reviewed_expires_at: number | null }>();
    insist(
      savedCred !== null &&
        (reviewedValidFrom === null ||
          (savedCred.reviewed_valid_from === reviewedValidFrom &&
            savedCred.reviewed_expires_at === reviewedExpiresAt)),
      "central_registration_conflict",
      409,
    );
  }
}

async function readSettings(r: HostedRuntime, network: ActiveNetworkProfile, db: D1Database, request: Request) {
  const body = await readHostedRequest(r, request);
  exact(body, ["enrollmentId", "controllerSignature"]);
  const e = await authenticateHostedRequest(r, body);
  assertDeployment(r.policy, e.plan);
  await requireActive(r.db, e, r.now());
  const day = Math.floor(r.now() / 86400);
  const { communityId, installationId } = e.plan.profile;
  const data = settings(network, e);
  const row = await db.prepare(`UPDATE communities SET
      reads=CASE WHEN day < ? THEN 1 ELSE reads+1 END, day=?
    WHERE community_id=? AND installation_id=? AND enrollment_id=? AND settings=?
      AND (day < ? OR (day=? AND reads < daily_limit))
    RETURNING daily_limit-reads AS remaining`)
    .bind(day, day, communityId, installationId, e.id, data, day, day).first<{ remaining: number }>();
  if (!row) {
    const saved = await db.prepare("SELECT 1 FROM communities WHERE community_id=? AND enrollment_id=? AND settings=?")
      .bind(communityId, e.id, data).first();
    insist(saved, "central_registration_pending", 409);
    return hostedResponse({ error: "settings_quota_exhausted" }, 429);
  }
  return hostedResponse({ ...JSON.parse(data), remaining: row.remaining });
}

export function createRegistration(input: HostedRuntime, communities: D1Database,
  routes: PrimaryConfiguration, dailySettingsReads: number, dependency?: SharedVerifier,
  options?: RegistrationOptions) {
  const network = selectedNetwork(options?.network ?? "testnet");
  const requireCredentialBinding = options?.requireCredentialBinding ?? false;
  const openPublisherTopup = options?.openPublisherTopup ?? false;
  const base = ownHostedRuntime(input);
  const r = openPublisherTopup ? { ...base, openPublisherTopup: true } : base;
  insist(r.policy.deployment.chainId === network.chainId, "central_network_disabled", 503);
  insist(r.primary && !routes.installations?.length, "central_routes_required", 503);
  insist(communities && typeof communities.prepare === "function", "central_communities_unavailable", 503);
  const verifier = dependency && privateVerifier(dependency);
  const limit = integer(dailySettingsReads, 1, 100000);
  return async (request: Request) => {
    try {
      const url = new URL(request.url);
      insist(!url.search && !url.hash && ["/prepare", "/redeem", "/status", "/settings", "/primary-recheck"].includes(url.pathname),
        "not_found", 404);
      insist(url.origin === r.policy.serviceOrigin &&
        (!request.headers.has("host") || request.headers.get("host") === url.host), "wrong_host", 403);
      insist(verifier, "central_verifier_unavailable", 503);
      const path = url.pathname;
      if (path === "/settings") return await readSettings(r, network, communities, request);
      insist(request.method === "POST" && !request.headers.has("cookie"), "invalid_request", 403);
      const body = await jsonBody(request, path === "/primary-recheck" ? 40 * 1024 : 128 * 1024);
      const id = path === "/prepare" ? undefined :
        sharedBytes32(path === "/primary-recheck" ? object(body.message).enrollmentId : body.enrollmentId);
      const saved = id ? await placement(communities, id) : undefined;
      const { runtime, admission } = withAdmission(r, network, communities, verifier, path, body, requireCredentialBinding, saved);
      const response = await createHostedEnrollmentService(runtime, admission)(new Request(request.url, {
        method: "POST", headers: request.headers, body: JSON.stringify(body),
      }));
      if (!response.ok || !id || path === "/primary-recheck") return response;
      const status = await response.json() as { enrollmentId: Hex; primaryApproval?: unknown };
      insist(status.enrollmentId === id, "central_registration_conflict", 409);
      if (path === "/redeem" && saved)
        insist(body.installationCommitment && hashJson(body.installationCommitment) === saved.commitmentHash,
          "central_admission_conflict", 409);
      await materialize(runtime, network, communities, id, !!status.primaryApproval, limit, requireCredentialBinding);
      return hostedResponse(status);
    } catch (error) { return hostedError(error); }
  };
}
