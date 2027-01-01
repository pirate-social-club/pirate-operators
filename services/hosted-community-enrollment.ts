import { recoverTypedDataAddress, type Hex } from "viem";
import { verifyAccountTypedData } from "../packages/community/account-signature-verifier.ts";
import { installationPlanCommitmentTypedData, parseInstallationPlanCommitment } from "../packages/community/web2-installation-commitment.ts";
import { randomBytes } from "node:crypto";
import {
  canonical,
  CommunityError,
  exact,
  hashText,
  insist,
  jsonBody,
  object,
} from "../packages/community/common.ts";
import { primaryError, recheckPrimary, registrationApproval, rememberInstallation, requirePrimaryInstallation } from "./hosted-primary-approval.ts";
import { VerifierFailure, isVerifierReason, observedPeer } from "../packages/community/hns-verifier-exchange.ts";
import { preparePin, readBounded } from "../packages/community/ipfs.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  installationReadbackTypedData,
  isReadbackV2,
  parseInstallationReadbackProof,
  type Web2InstallationReadbackCredentialBinding,
} from "../packages/community/web2-installation-readback.ts";
import { sharedBytes32 } from "../packages/community/shared-identity.ts";
import {
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import {
  assertDeployment,
  enrollmentDocument,
  enrollmentTypedData,
  ownPolicy,
  policyHash,
  signature,
  verifyEnrollmentProof,
  setupView,
  assertFreshBlock,
  wei,
  type Enrollment,
} from "../packages/community/hosted-enrollment.ts";
import {
  allOperations,
  ownHostedSchemaContext,
  assertHostedSchema,
  checkBudgetNamespace,
  ensureBudgetNamespace,
  findInvite,
  loadEnrollment,
  loadOriginalPolicy,
  redeemEnrollment,
  renewPreparation,
  requireActive,
  savePreparation,
} from "../packages/community/hosted-enrollment-store.ts";
import {
  executeHostedOperation,
  reconcileHostedOperation,
  type HostedRuntime,
} from "../packages/community/hosted-topup-chain.ts";

export function ownHostedRuntime(input: HostedRuntime): HostedRuntime {
  const p = ownPolicy(input.policy);
  return Object.freeze({
    ...input,
    policy: p,
    schemaContext: input.schemaContext === undefined ? undefined : ownHostedSchemaContext(input.schemaContext),
    registrar: Object.freeze({ ...input.registrar }),
    funder: Object.freeze({ ...input.funder }),
  });
}
function checkHostedRequest(r: HostedRuntime, request: Request) {
  insist(
    new URL(request.url).origin === r.policy.serviceOrigin,
    "wrong_host",
    403,
  );
  insist(request.method === "POST", "post_required", 405);
  // No cookies or ambient authority; proofs are required on every action.
  insist(!request.headers.has("cookie"), "cookie_authority_not_supported", 403);
}
async function readCheckedRequest(
  r: HostedRuntime,
  request: Request,
  initializeBudget: boolean,
) {
  checkHostedRequest(r, request);
  await assertHostedSchema(r.db, r.schemaContext);
  if (initializeBudget) await ensureBudgetNamespace(r.db, r.policy);
  else await checkBudgetNamespace(r.db, r.policy);
  return jsonBody(request, 128 * 1024);
}
export async function readHostedRequest(r: HostedRuntime, request: Request) {
  return readCheckedRequest(r, request, true);
}
export function hostedResponse(value: unknown, status = 200) {
  return new Response(
    JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? String(v) : v)),
    {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
}
export function hostedError(error: unknown) {
  if (error instanceof Error && !(error instanceof CommunityError)) console.error(JSON.stringify({
    event: "hosted_unavailable", errorClass: error.name, frame: error.stack?.split("\n")[1]?.trim(),
  }));
  return hostedResponse(
    {
      error:
        error instanceof CommunityError ? error.code : "hosted_unavailable",
    },
    error instanceof CommunityError ? error.status : 503,
  );
}
export async function authenticateHostedRequest(
  r: HostedRuntime,
  body: Record<string, unknown>,
  purpose: "setup" | "funding" = "funding",
): Promise<Enrollment> {
  let id: Hex, sig: Hex;
  try {
    id = sharedBytes32(body.enrollmentId);
    sig = signature(body.controllerSignature);
  } catch {
    insist(false, "enrollment_authentication_failed", 403);
  }
  try {
    const e = await loadEnrollment(r.db, id),
      p = await loadOriginalPolicy(r.db, e);
    assertDeployment(p, e.plan);
    await verifyEnrollmentProof(
      r.client,
      p,
      e,
      e.plan.config.controller,
      sig,
      r.now,
      purpose,
    );
    return e;
  } catch (error) {
    // Missing IDs and invalid local proofs share one opaque refusal. Unavailable
    // chain/storage evidence is not a final denial of the controller's authority.
    if (
      error instanceof CommunityError &&
      (error.code === "enrollment_not_found" ||
        error.code === "controller_proof_invalid")
    )
      insist(false, "enrollment_authentication_failed", 403);
    insist(false, "enrollment_authentication_unavailable", 503);
  }
}
export async function publicHostedStatus(r: HostedRuntime, e: Enrollment, purpose: "setup" | "settle" = "settle") {
  const originalRuntime = { ...r, policy: await loadOriginalPolicy(r.db, e) };
  const ops = await allOperations(r.db, e.id),
    states = [];
  for (const op of ops) {
    const current = await reconcileHostedOperation(originalRuntime, e, op, purpose);
    states.push({
      kind: current.kind,
      state: current.state,
      transactionHash: current.tx_hash,
      receipt: current.receipt ? JSON.parse(current.receipt) : null,
    });
  }
  return {
    schema: "pirate.hosted-enrollment-status/1",
    enrollmentId: e.id,
    communityId: e.plan.profile.communityId,
    installationId: e.plan.profile.installationId,
    profile: web2ProfileDocument(e.plan.profile),
    configurationUri: e.plan.uri,
    operations: states,
  };
}
// A shared registrar supplies both halves together, scoped to one request.
// Admission runs only after the installation and both signatures agree.
export interface InstallationAdmission {
  read(e: Enrollment, challenge: string, init: RequestInit): Promise<Response>;
  admit(e: Enrollment, checked: Awaited<ReturnType<typeof verifyHostedInstallation>>): Promise<void>;
}

/** Verify that the exact controller-authorized installation is the live public
 * HTTPS site immediately before the registrar signs or broadcasts registration.
 * The response is not evidence transported across time: it must be a fresh
 * no-store readback from the enrollment's exact origin, and every validated
 * configuration field must equal the enrollment for registration, or the
 * safe authorized configuration for recovery or a later recheck. */
async function checkPublisher(r: HostedRuntime, e: Enrollment, expected = e.plan.config,
  admission?: InstallationAdmission) {
  const origin = new URL(e.plan.config.app.origin);
  insist(origin.protocol === "https:", "installation_origin_not_https", 409);
  const url = new URL("/.well-known/pirate-community.json", origin);
  const nonce = `0x${randomBytes(32).toString("hex")}` as Hex;
  url.searchParams.set("enrollmentId", e.id);
  url.searchParams.set("communityId", e.plan.profile.communityId);
  url.searchParams.set("installationId", e.plan.profile.installationId);
  url.searchParams.set("nonce", nonce);
  if (!admission && r.primary?.listed(origin.origin)) {
    requirePrimaryInstallation(r, e);
    insist(r.readInstallation, "hns_verifier_unavailable", 503);
  }
  const transport = admission ? admission.read.bind(admission, e) :
    r.readInstallation ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  let response: Response;
  try {
    response = await transport(url.toString(), {
      method: "GET",
      cache: "no-store",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    if (error instanceof VerifierFailure && isVerifierReason(error.reason))
      throw new CommunityError(error.reason, 503);
    throw new CommunityError("installation_https_unavailable", 503);
  }
  insist(response.status === 200, "installation_https_unavailable", 503);
  insist(
    response.headers.get("content-type")?.split(";")[0] === "application/json" &&
      response.headers.get("cache-control")?.toLowerCase().includes("no-store") &&
      (!response.headers.has("age") || response.headers.get("age") === "0"),
    "installation_response_not_fresh",
    503,
  );
  const bytes = await readBounded(response, 128 * 1024);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new CommunityError("installation_readback_invalid", 503);
  }
  let installed;
  let proof;
  try {
    const row = object(body);
    exact(row, ["schema", "configuration", "proof"]);
    insist(
      row.schema === "pirate.web2-installation-readback-response/1",
      "installation_readback_invalid",
      503,
    );
    installed = validateWeb2Configuration(row.configuration, e.plan.profile);
    proof = parseInstallationReadbackProof(row.proof);
  } catch (error) {
    if (error instanceof CommunityError) throw error;
    throw new CommunityError("installation_readback_invalid", 503);
  }
  insist(
    canonical(installed) === canonical(expected),
    "installation_configuration_mismatch",
    409,
  );
  let recovered: string;
  try {
    if (proof.schema === "pirate.web2-installation-readback/2") {
      const { schema: _schema, signature: readbackSignature, ...message } = proof;
      recovered = await recoverTypedDataAddress({
        ...installationReadbackTypedData(installed, message),
        signature: readbackSignature,
      });
    } else {
      const { schema: _schema, signature: readbackSignature, ...message } = proof;
      recovered = await recoverTypedDataAddress({
        ...installationReadbackTypedData(installed, message),
        signature: readbackSignature,
      });
    }
  } catch {
    throw new CommunityError("installation_proof_invalid", 409);
  }
  insist(
    proof.enrollmentId === e.id &&
      proof.communityId === installed.communityId &&
      proof.installationId === installed.installationId &&
      proof.nonce === nonce &&
      proof.originHash === hashText(installed.app.origin) &&
      proof.configurationDigest === hashText(canonical(installed)) &&
      proof.publisher === installed.publisher &&
      recovered.toLowerCase() === installed.publisher,
    "installation_proof_invalid",
    409,
  );
  const credentialBinding: Web2InstallationReadbackCredentialBinding | undefined = isReadbackV2(proof)
    ? {
        credentialSha256: proof.credentialSha256,
        hostInstallationId: proof.hostInstallationId,
        planDigest: proof.planDigest,
      }
    : undefined;
  return { installed, proof, observed: observedPeer(response), hostFingerprint: proof.hostFingerprint, credentialBinding };
}

export async function verifyHostedInstallation(r: HostedRuntime, e: Enrollment, commitmentValue: unknown,
  expected = e.plan.config, admission?: InstallationAdmission) {
  const { installed, proof, observed, credentialBinding } = await checkPublisher(r, e, expected, admission);
  let commitment;
  try {
    commitment = parseInstallationPlanCommitment(commitmentValue);
  } catch {
    throw new CommunityError("installation_plan_commitment_invalid", 409);
  }
  const { schema: _commitmentSchema, controllerSignature, ...plan } = commitment;
  insist(
    commitment.enrollmentId === e.id &&
      commitment.communityId === installed.communityId &&
      commitment.installationId === installed.installationId &&
      commitment.generation === proof.generation &&
      commitment.planId === proof.planId &&
      commitment.durableScope === proof.durableScope &&
      commitment.releaseArtifactDigest === proof.releaseArtifactDigest &&
      commitment.releaseSourceDigest === proof.releaseSourceDigest &&
      commitment.targetDigest === proof.targetDigest &&
      commitment.hostFingerprint === proof.hostFingerprint,
    "installation_plan_commitment_mismatch",
    409,
  );
  const safe = await setupView(r.client, r.policy, r.now);
  const valid = await verifyAccountTypedData(r.client, {
    data: installationPlanCommitmentTypedData(e.plan.profile, plan),
    address: e.plan.config.controller,
    signature: controllerSignature,
    blockNumber: safe.number,
  });
  insist(
    (await r.client.getBlock({ blockNumber: safe.number })).hash === safe.hash,
    "hosted_chain_reorganized",
    503,
  );
  assertFreshBlock(safe, r.policy, r.now());
  insist(valid, "installation_plan_commitment_invalid", 409);
  const checked = {
    observed,
    commitment,
    hostFingerprint: commitment.hostFingerprint,
    ...(credentialBinding ? { credentialBinding } : {}),
  };
  await admission?.admit(e, checked);
  return checked;
}

/** Whether the registrar could sign now. It never signs, and opens nothing:
 * redeem still makes every check of its own. */
async function registrationState(r: HostedRuntime, primary: boolean): Promise<"open" | "closed"> {
  try {
    if (primary) await checkedOpening(r);
    else await r.registrar.assertCanSign?.();
    return "open";
  } catch (error) {
    if (
      error instanceof CommunityError &&
      ["hosted_effect_key_unavailable", "hosted_effect_key_mismatch"].includes(error.code)
    )
      return "closed";
    throw error;
  }
}

// Preserve the ordinary preparation digest. For a primary, remember the
// selection independently of the mutable route and installation tables.
function preparationHash(e: Enrollment, primary: boolean) {
  return hashText(canonical({ plan: e.plan.commitment, policy: e.policyHash, notice: e.noticeSha256,
    ...(primary ? { hostnameMode: "hns-primary" } : {}) }));
}

async function checkedOpening(r: HostedRuntime) {
  const signer = r.registrar;
  insist(signer && signer.address === r.policy.registrar && typeof signer.signTransaction === "function" &&
    typeof signer.assertCanSign === "function", "hosted_effect_key_unavailable", 503);
  const until = await signer.assertCanSign();
  insist(typeof until === "number" && Number.isSafeInteger(until) &&
    until >= 1_000_000_000 && until <= 9_999_999_999 && until > r.now(),
    "hosted_effect_key_unavailable", 503);
  return until;
}

/** Only after controller authentication. No proof, operation or signature is
 * inferred from an existing claim. The caller still runs those checks. */
export async function claimPreparedEnrollment(r: HostedRuntime, e: Enrollment, primaryRequested: boolean,
  beforeClaim?: () => Promise<void>) {
  insist(e.policyHash === policyHash(r.policy), "hosted_policy_changed", 409);
  await requireActive(r.db, e, r.now());
  const primary = !!r.primary?.listed(e.plan.config.app.origin);
  const saved = await r.db.prepare(`SELECT p.request_hash, b.id AS bound
    FROM hosted_preparations p LEFT JOIN hosted_enrollments b ON b.id=p.id WHERE p.id=?`)
    .bind(e.id).first<{ request_hash: string; bound: string | null }>();
  const requestHash = preparationHash(e, primary);
  insist((!primaryRequested || primary) && saved?.request_hash === requestHash,
    "hns_verifier_unavailable", 503);
  if (r.primary?.reviewedOpening && !saved.bound)
    insist(primary && e.inviteId === null && e.allowanceId === null, "hns_verifier_unavailable", 503);
  if (primary && !saved.bound) {
    if (!beforeClaim) requirePrimaryInstallation(r, e);
    const until = await checkedOpening(r);
    const reviewed = r.primary?.reviewedOpening;
    if (reviewed) insist(reviewed.until === until && reviewed.preparation === hashText(canonical(enrollmentDocument(e))),
      "hosted_effect_binding_changed", 503);
    if (beforeClaim) {
      await beforeClaim();
      requirePrimaryInstallation(r, e);
    }
    await redeemEnrollment(r.db, e, r.now(), { kind: "primary", until, requestHash });
  } else {
    if (!saved.bound) await beforeClaim?.();
    await redeemEnrollment(r.db, e, r.now(), primary ? { kind: "bound" } : { kind: "ordinary" });
  }
  return primary;
}

export function createHostedEnrollmentService(input: HostedRuntime, admission?: InstallationAdmission) {
  const r = ownHostedRuntime(input);
  return async function fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path === "/primary-recheck" && r.primary) {
        checkHostedRequest(r, request);
        try {
          const body = await jsonBody(request, 40 * 1024);
          await assertHostedSchema(r.db, r.schemaContext);
          return hostedResponse(await recheckPrimary(r, body, (e, expected) => checkPublisher(r, e, expected, admission)));
        } catch (error) {
          const failure = primaryError(error);
          const reply = hostedResponse({ error: failure.code, ...failure.details }, failure.status);
          if (failure.status === 503) reply.headers.set("retry-after", "60");
          return reply;
        }
      }
      insist(
        ["/prepare", "/readiness", "/redeem", "/status"].includes(path),
        "not_found",
        404,
      );
      if (path === "/readiness") {
        // A page polls this, so it takes no proof, reads one row and no chain,
        // and says nothing about the key. It answers only for a saved preparation.
        checkHostedRequest(r, request);
        const body = await jsonBody(request, 1024);
        exact(body, ["enrollmentId"]);
        const saved = await loadEnrollment(r.db, sharedBytes32(body.enrollmentId));
        return hostedResponse({
          schema: "pirate.hosted-enrollment-readiness/1",
          enrollmentId: saved.id,
          registration: await registrationState(r, !!r.primary?.listed(saved.plan.config.app.origin)),
        });
      }
      const body = await readCheckedRequest(r, request, path !== "/prepare");
      const primaryRequested = (path === "/prepare" || path === "/redeem") && Object.hasOwn(body, "hostnameMode");
      if (primaryRequested) insist(body.hostnameMode === "hns-primary", "invalid_fields");
      const mode = primaryRequested ? ["hostnameMode"] : [];
      if (path === "/prepare") {
        exact(body, [
          "profile",
          "config",
          "uri",
          "noticeSha256",
          ...mode,
          ...(Object.hasOwn(body, "inviteToken") ? ["inviteToken"] : []),
        ]);
        insist(typeof body.uri === "string", "invalid_prepare");
        insist(
          body.noticeSha256 === r.policy.noticeSha256,
          "pilot_notice_required",
          403,
        );
        insist(
          body.inviteToken === undefined ||
            body.inviteToken === null ||
            typeof body.inviteToken === "string",
          "invalid_invite",
        );
        const now = r.now(),
          invite =
            body.inviteToken === undefined || body.inviteToken === null
              ? null
              : await findInvite(r.db, body.inviteToken, r.policy, now);
        const plan = prepareWeb2Registration(
          parseWeb2ProfileDocument(body.profile),
          body.config,
          body.uri,
          r.policy.registrar,
          wei(r.policy.registrarRevision),
        );
        assertDeployment(r.policy, plan);
        const primary = !!r.primary?.listed(plan.config.app.origin);
        insist(!primaryRequested || primary, "hns_verifier_unavailable", 503);
        const pin = await preparePin(
          new TextEncoder().encode(canonical(plan.config)),
          "application/json",
        );
        insist(pin.uri === plan.uri, "configuration_cid_mismatch");
        const stored = await readBounded(
          await r.readConfiguration(plan.uri),
          128 * 1024,
        );
        insist(
          stored.length === pin.byteLength &&
            hashText(
              new TextDecoder("utf-8", { fatal: true }).decode(stored),
            ) === pin.sha256,
          "configuration_pin_unavailable",
          503,
        );
        const candidate: Enrollment = {
          schema: "pirate.hosted-enrollment/1",
          id: hashText(
            invite
              ? `hosted-enrollment:${invite.id}`
              : `hosted-enrollment:${plan.commitment}`,
          ),
          inviteId: invite?.id ?? null,
          allowanceId: invite?.allowance_id ?? null,
          expiresAt: Math.min(
            invite?.expires_at ?? Number.MAX_SAFE_INTEGER,
            now + r.policy.challengeSeconds,
          ),
          policyHash: policyHash(r.policy),
          noticeSha256: r.policy.noticeSha256,
          plan,
        };
        let e = await savePreparation(r.db, candidate, preparationHash(candidate, primary), r.policy);
        if (e.expiresAt <= r.now()) {
          // A registration that already reached the chain settles instead.
          // Only a sent one can have, so nothing else costs a chain read.
          const sent = (await allOperations(r.db, e.id)).some(
            (op) => op.kind === "registration" && op.state === "dispatched",
          );
          if (sent) await publicHostedStatus(r, e);
          e = await renewPreparation(r.db, e, candidate.expiresAt, r.now());
        }
        insist(e.expiresAt > r.now(), "enrollment_inactive", 409);
        return hostedResponse({
          schema: e.schema,
          enrollmentId: e.id,
          expiresAt: e.expiresAt,
          typedData: enrollmentTypedData(e),
        });
      }
      exact(body, ["enrollmentId", "controllerSignature", ...mode,
        ...(Object.hasOwn(body, "installationCommitment") ? ["installationCommitment"] : [])]);
      const e = await authenticateHostedRequest(r, body, "setup");
      let checked: Awaited<ReturnType<typeof verifyHostedInstallation>> | undefined;
      if (path === "/redeem") {
        // An unknown installation must prove control before reserving either
        // unique ID. A retry that could send again still needs a fresh proof.
        const verify = async () => {
          checked = await verifyHostedInstallation(r, e, body.installationCommitment, e.plan.config, admission);
        };
        const primary = await claimPreparedEnrollment(r, e, primaryRequested, admission && verify);
        await executeHostedOperation(r, e, "registration", undefined, async () => {
          if (!checked) await verify();
          if (primary) await rememberInstallation(r, e, checked!);
        });
      }
      const status = await publicHostedStatus(r, e, "setup");
      // Registration remains readable if the verifier or signing key is down.
      // A later authenticated status can recover from the saved commitment.
      const primaryApproval = await registrationApproval(r, e, status.operations.find(op => op.kind === "registration"),
        checked, (commitment, expected) => verifyHostedInstallation(r, e, commitment, expected, admission)).catch(() => undefined);
      return hostedResponse(primaryApproval ? { ...status, primaryApproval } : status);
    } catch (error) {
      return hostedError(error);
    }
  };
}
