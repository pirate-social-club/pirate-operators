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
import { preparePin, readBounded } from "../packages/community/ipfs.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  installationReadbackTypedData,
  parseInstallationReadbackProof,
} from "../packages/community/web2-installation-readback.ts";
import { sharedBytes32 } from "../packages/community/shared-identity.ts";
import {
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import {
  assertDeployment,
  enrollmentTypedData,
  ownPolicy,
  policyHash,
  signature,
  verifyEnrollmentProof,
  wei,
  type Enrollment,
} from "../packages/community/hosted-enrollment.ts";
import {
  allOperations,
  ownHostedSchemaContext,
  assertHostedSchema,
  ensureBudgetNamespace,
  findInvite,
  loadEnrollment,
  loadOriginalPolicy,
  redeemEnrollment,
  savePreparation,
  saveEnsPreparation,
  loadEnsProof,
  loadPreparation,
} from "../packages/community/hosted-enrollment-store.ts";
import {
  parseHostedEnsObservation,
  validateHostedEnsRequest,
  verifyHostedEnsRequest,
} from "./hosted-ens-verification.ts";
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
export async function readHostedRequest(r: HostedRuntime, request: Request) {
  insist(
    new URL(request.url).origin === r.policy.serviceOrigin,
    "wrong_host",
    403,
  );
  insist(request.method === "POST", "post_required", 405);
  // No cookies or ambient authority; proofs are required on every action.
  insist(!request.headers.has("cookie"), "cookie_authority_not_supported", 403);
  await assertHostedSchema(r.db, r.schemaContext);
  await ensureBudgetNamespace(r.db, r.policy);
  return jsonBody(request, 128 * 1024);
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
export async function publicHostedStatus(r: HostedRuntime, e: Enrollment) {
  const originalRuntime = { ...r, policy: await loadOriginalPolicy(r.db, e) };
  const ops = await allOperations(r.db, e.id),
    states = [];
  for (const op of ops) {
    const current = await reconcileHostedOperation(originalRuntime, e, op);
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
/** Verify that the exact controller-authorized installation is the live public
 * HTTPS site immediately before the registrar signs or broadcasts registration.
 * The response is not evidence transported across time: it must be a fresh
 * no-store readback from the enrollment's exact origin, and every validated
 * configuration field must equal the configuration committed in the enrollment. */
export async function verifyHostedInstallation(
  r: HostedRuntime,
  e: Enrollment,
  commitmentValue: unknown,
): Promise<void> {
  const origin = new URL(e.plan.config.app.origin);
  insist(origin.protocol === "https:", "installation_origin_not_https", 409);
  const url = new URL("/.well-known/pirate-community.json", origin);
  const nonce = `0x${randomBytes(32).toString("hex")}` as Hex;
  url.searchParams.set("enrollmentId", e.id);
  url.searchParams.set("communityId", e.plan.profile.communityId);
  url.searchParams.set("installationId", e.plan.profile.installationId);
  url.searchParams.set("nonce", nonce);
  const transport = r.readInstallation ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  let response: Response;
  try {
    response = await transport(url.toString(), {
      method: "GET",
      cache: "no-store",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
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
    canonical(installed) === canonical(e.plan.config),
    "installation_configuration_mismatch",
    409,
  );
  const { schema: _schema, signature: readbackSignature, ...message } = proof;
  let recovered: string;
  try {
    recovered = await recoverTypedDataAddress({
      ...installationReadbackTypedData(installed, message),
      signature: readbackSignature,
    });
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
  const safe = await r.client.getBlock({ blockTag: "safe" });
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
  insist(valid, "installation_plan_commitment_invalid", 409);
}

export function createHostedEnrollmentService(input: HostedRuntime) {
  const r = ownHostedRuntime(input);
  return async function fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      insist(
        ["/prepare", "/redeem", "/status"].includes(path),
        "not_found",
        404,
      );
      const body = await readHostedRequest(r, request);
      if (path === "/prepare") {
        exact(body, [
          "profile",
          "config",
          "uri",
          "noticeSha256",
          ...(Object.hasOwn(body, "inviteToken") ? ["inviteToken"] : []),
          ...(Object.hasOwn(body, "ensVerification") ? ["ensVerification"] : []),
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
        let ensValidation: Awaited<ReturnType<typeof validateHostedEnsRequest>> | undefined;
        if (Object.hasOwn(body, "ensVerification")) {
          insist(r.ens, "ens_verification_unavailable", 503);
          ensValidation = await validateHostedEnsRequest({
            value: body.ensVerification,
            config: r.ens.config,
            now,
          });
          insist(
            ensValidation.request.commitment === plan.commitment &&
              ensValidation.request.installationId === plan.config.installationId &&
              ensValidation.request.communityId === plan.config.communityId &&
              ensValidation.request.controller === plan.config.controller &&
              ensValidation.request.origin === plan.config.app.origin,
            "ens_plan_binding_mismatch",
            409,
          );
        }
        const ph = policyHash(r.policy),
          requestHash = hashText(
            canonical({
              plan: plan.commitment,
              policy: ph,
              notice: r.policy.noticeSha256,
              ...(ensValidation ? { ensVerification: ensValidation.request } : {}),
            }),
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
          policyHash: ph,
          noticeSha256: r.policy.noticeSha256,
          plan,
        };
        let e: Enrollment;
        if (ensValidation) {
          const original = await loadPreparation(r.db, candidate.id);
          if (original) {
            insist(original.requestHash === requestHash, "invite_preparation_conflict", 409);
            const proof = await loadEnsProof(r.db, candidate.id);
            insist(
              proof && proof.node === ensValidation.request.node &&
                proof.assignment_digest === ensValidation.request.assignmentDigest &&
                proof.ipns_name === ensValidation.request.ipnsName &&
                proof.request === canonical(ensValidation.request),
              "ens_original_changed",
              503,
            );
            e = original.enrollment;
          } else {
            const ensProof = await verifyHostedEnsRequest({
              value: body.ensVerification,
              reader: r.ens!.reader,
              config: r.ens!.config,
              now,
            });
            e = await saveEnsPreparation(r.db, candidate, requestHash, r.policy, {
              node: ensProof.request.node,
              assignmentDigest: ensProof.request.assignmentDigest,
              ipnsName: ensProof.request.ipnsName,
              request: canonical(ensProof.request),
              observation: canonical(ensProof.observation),
            });
          }
        } else {
          e = await savePreparation(r.db, candidate, requestHash, r.policy);
        }
        insist(e.expiresAt > r.now(), "enrollment_inactive", 409);
        return hostedResponse({
          schema: e.schema,
          enrollmentId: e.id,
          expiresAt: e.expiresAt,
          typedData: enrollmentTypedData(e),
        });
      }
      exact(body, Object.hasOwn(body, "installationCommitment") ? ["enrollmentId", "controllerSignature", "installationCommitment"] : ["enrollmentId", "controllerSignature"]);
      const e = await authenticateHostedRequest(r, body);
      if (path === "/redeem") {
        insist(
          e.policyHash === policyHash(r.policy),
          "hosted_policy_changed",
          409,
        );
        await redeemEnrollment(r.db, e, r.now());
        await executeHostedOperation(r, e, "registration", undefined, async () => {
          await verifyHostedInstallation(r, e, body.installationCommitment);
          const proof = await loadEnsProof(r.db, e.id);
          if (proof) {
            insist(r.ens, "ens_verification_unavailable", 503);
            let checked: Awaited<ReturnType<typeof verifyHostedEnsRequest>>;
            try {
              checked = await verifyHostedEnsRequest({
                value: JSON.parse(proof.request),
                reader: r.ens.reader,
                config: r.ens.config,
                now: r.now(),
              });
            } catch (error) {
              if (error instanceof CommunityError && error.code === "ens_contenthash_mismatch")
                throw new CommunityError("ens_contenthash_changed", 409);
              throw error;
            }
            const original = parseHostedEnsObservation(JSON.parse(proof.observation));
            insist(
              checked.observation.resolver === original.resolver &&
                checked.observation.contenthash === original.contenthash &&
                checked.observation.assignmentDigest === original.assignmentDigest,
              "ens_contenthash_changed",
              409,
            );
          }
        });
      }
      return hostedResponse(await publicHostedStatus(r, e));
    } catch (error) {
      return hostedError(error);
    }
  };
}
