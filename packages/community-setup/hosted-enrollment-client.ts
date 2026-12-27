import type { PrimaryRecheckRequest } from "./primary-registrar.ts";
import type { Hex } from "viem";
import {
  canonical,
  CommunityError,
  exact,
  hashText,
  insist,
  integer,
  object,
} from "../community/common.ts";
import { isVerifierReason } from "../community/hns-verifier-exchange.ts";
import { sharedBytes32 } from "../community/shared-identity.ts";
import { web2ProfileDocument } from "../community/web2-directory.ts";
import {
  assertDeployment,
  enrollmentDocument,
  enrollmentTypedData,
  HOSTED_NO_INVITE_ID,
  ownPolicy,
  parseEnrollment,
  parsePlan,
  planDocument,
  policyHash,
  signature,
  type HostedPolicy,
} from "../community/hosted-enrollment.ts";
import { parseInstallationPlanCommitment } from "../community/web2-installation-commitment.ts";
import type { Web2RegistrationPlan } from "../community/web2-registration-chain.ts";
import {
  hostedEnrollmentStatusFrom,
  type HostedEnrollmentStatus,
} from "./linux-web2-profile.ts";

export interface PreparedHostedEnrollment {
  schema: "pirate.hosted-enrollment/1";
  enrollmentId: Hex;
  expiresAt: number;
  typedData: unknown;
  enrollment: unknown;
}
const wire = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? String(v) : v)),
  );
const wireBytes32 = (value: unknown): Hex => {
  insist(
    typeof value === "string" && /^0x[0-9a-f]{64}(?![\s\S])/.test(value),
    "invalid_shared_bytes32",
  );
  return value as Hex;
};
async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Compare the entire requested EIP-712 message with the locally intended plan. */
export function checkedHostedPreparation(
  value: unknown,
  plan: Web2RegistrationPlan,
  policy: HostedPolicy,
  now: number,
): PreparedHostedEnrollment {
  const v = object(value);
  exact(v, ["schema", "enrollmentId", "expiresAt", "typedData"]);
  const typed = object(v.typedData),
    message = object(typed.message);
  const id = sharedBytes32(v.enrollmentId),
    wireInviteId = wireBytes32(message.inviteId),
    wireAllowanceId = wireBytes32(message.allowanceId);
  const inviteId = wireInviteId === HOSTED_NO_INVITE_ID ? null : wireInviteId,
    allowanceId =
      wireAllowanceId === HOSTED_NO_INVITE_ID ? null : wireAllowanceId;
  const expiresAt = integer(v.expiresAt, 1, Number.MAX_SAFE_INTEGER);
  insist(
    (inviteId === null) === (allowanceId === null) &&
      v.schema === "pirate.hosted-enrollment/1" &&
      id ===
        hashText(
          inviteId
            ? `hosted-enrollment:${inviteId}`
            : `hosted-enrollment:${plan.commitment}`,
        ) &&
      expiresAt > now &&
      expiresAt <= now + policy.challengeSeconds,
    "hosted_signing_request_changed",
    409,
  );
  const enrollment = {
    schema: "pirate.hosted-enrollment/1" as const,
    id,
    inviteId,
    allowanceId,
    expiresAt,
    policyHash: policyHash(policy),
    noticeSha256: policy.noticeSha256,
    plan,
  };
  const expected = wire(enrollmentTypedData(enrollment));
  insist(
    canonical(expected) === canonical(typed),
    "hosted_signing_request_changed",
    409,
  );
  return {
    schema: enrollment.schema,
    enrollmentId: id,
    expiresAt,
    typedData: expected,
    enrollment: wire(enrollmentDocument(enrollment)),
  };
}

export function createHostedEnrollmentClient(
  input: HostedPolicy,
  transport: typeof fetch = (...args) => globalThis.fetch(...args),
  clock = () => Math.floor(Date.now() / 1000),
  acceptPrimary?: (status: HostedEnrollmentStatus, approval: unknown) => Promise<void>,
  reportPrimaryFault?: (error: unknown) => void,
) {
  const policy = ownPolicy(input);
  async function exchange(path: string, body: unknown) {
    let response: Response;
    // Every state read of an open page can wait for readiness.
    const deadline = AbortSignal.timeout(path === "/readiness" ? 10_000 : 60_000);
    try {
      response = await bounded(
        transport(policy.serviceOrigin + path, {
          method: "POST",
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(wire(body)),
          signal: deadline,
        }),
        deadline,
      );
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (!response.body) throw Error("missing response");
      const reader = response.body.getReader();
      try {
        while (true) {
          const next = await bounded(reader.read(), deadline);
          if (next.done) break;
          size += next.value.length;
          if (size > 131_072) {
            await reader.cancel();
            throw Error("response limit");
          }
          chunks.push(next.value);
        }
      } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
      return { response, value };
    } catch (error) {
      if (error instanceof CommunityError) throw error;
      throw new CommunityError(
        path === "/status"
          ? "hosted_status_unavailable"
          : "hosted_acknowledgement_unknown",
        503,
      );
    }
  }
  async function post(path: string, body: unknown, uncertainServerError = false) {
    const { response, value } = await exchange(path, body);
    // Never reflect arbitrary provider strings (which can contain secrets).
    if (!response.ok) {
      const code =
        value && typeof value === "object" && "error" in value
          ? value.error
          : null;
      if (
        path === "/prepare" &&
        (code === "invite_unavailable" ||
          code === "invite_preparation_conflict") &&
        [403, 409].includes(response.status)
      )
        throw new CommunityError("hosted_invitation_refused", 409);
      if (
        response.status === 403 &&
        [
          "enrollment_authentication_failed",
          "controller_proof_invalid",
          "recipient_proof_set_mismatch",
        ].includes(String(code))
      )
        throw new CommunityError("hosted_authorization_refused", 409);
      if (response.status === 409 && code === "enrollment_inactive")
        throw new CommunityError("enrollment_inactive", 409);
      if (path === "/readiness" && response.status === 404 && code === "not_found")
        throw new CommunityError("hosted_readiness_unsupported", 404);
      // Preserve the pending redemption and check status before another attempt.
      if ((uncertainServerError || (path === "/prepare" && acceptPrimary)) &&
          response.status === 503 && isVerifierReason(code))
        throw new CommunityError(code, 503);
      // Transient /status read failures (5xx or 408) stay failed as HTTP 503
      // hosted_status_unavailable so callers preserve the ambiguous journal
      // and retry reads without misclassifying the read as a refusal or an
      // unsettled 200. Active /redeem 5xx or 408 stays unknown; expired-at-
      // start /redeem 5xx stays hosted_request_refused for expiry recovery.
      if (
        path === "/status" &&
        (response.status >= 500 || response.status === 408)
      )
        throw new CommunityError("hosted_status_unavailable", 503);
      if (
        uncertainServerError &&
        (response.status >= 500 || response.status === 408)
      )
        throw new CommunityError("hosted_acknowledgement_unknown", 503);
      throw new CommunityError(
        "hosted_request_refused",
        response.status === 429 ? 429 : response.status >= 500 ? 503 : 409,
      );
    }
    return value;
  }
  function original(prepared: PreparedHostedEnrollment) {
    const e = parseEnrollment(prepared.enrollment);
    const checked = checkedHostedPreparation(
      {
        schema: prepared.schema,
        enrollmentId: prepared.enrollmentId,
        expiresAt: prepared.expiresAt,
        typedData: prepared.typedData,
      },
      e.plan,
      policy,
      Math.min(clock(), e.expiresAt - 1),
    );
    insist(
      canonical(checked.enrollment) === canonical(prepared.enrollment),
      "hosted_original_changed",
      409,
    );
    return e;
  }
  async function action(
    path: string,
    prepared: PreparedHostedEnrollment,
    controllerSignature: unknown,
    proofs?: unknown,
    installationCommitmentValue?: unknown,
  ): Promise<HostedEnrollmentStatus> {
    const e = original(prepared);
    let installationCommitment;
    if (installationCommitmentValue !== undefined) {
      try {
        installationCommitment = parseInstallationPlanCommitment(
          installationCommitmentValue,
        );
      } catch {
        throw new CommunityError("invalid_installation_commitment", 409);
      }
      insist(
        installationCommitment.enrollmentId === e.id &&
          installationCommitment.communityId === e.plan.profile.communityId &&
          installationCommitment.installationId === e.plan.profile.installationId,
        "installation_plan_commitment_mismatch",
        409,
      );
    }
    const auth = {
      enrollmentId: e.id,
      controllerSignature: signature(controllerSignature),
      ...(acceptPrimary && path === "/redeem" ? { hostnameMode: "hns-primary" } : {}),
      ...(installationCommitment === undefined
        ? {}
        : { installationCommitment }),
    };
    const startedAt = clock();
    const uncertainServerError = path === "/redeem" && e.expiresAt > startedAt;
    const value = await post(
      path,
      proofs === undefined ? auth : { ...auth, recipientProofs: proofs },
      uncertainServerError,
    );
    const answer = acceptPrimary && (path === "/redeem" || path === "/status") && Object.hasOwn(object(value), "primaryApproval")
      ? object(value) : undefined;
    const { primaryApproval, ...rest } = answer ?? {};
    const status = hostedEnrollmentStatusFrom(answer ? rest : value);
    insist(
      status.enrollmentId === e.id &&
        status.configurationUri === e.plan.uri &&
        canonical(status.profile) ===
          canonical(web2ProfileDocument(e.plan.profile)),
      "hosted_status_context_changed",
      409,
    );
    if (answer && acceptPrimary) {
      // The registration status is already authenticated. An unusable
      // attachment must never turn a sent registration into a failed send.
      try {
        insist(status.operations.some(op => op.kind === "registration" && op.state !== "reverted"),
          "hosted_status_context_changed", 409);
        await acceptPrimary(status, primaryApproval);
      } catch (error) { reportPrimaryFault?.(error); }
    }
    return status;
  }
  return {
    async recheck(request: PrimaryRecheckRequest) {
      insist(acceptPrimary, "hns_primary_trust_unavailable", 503);
      const { response, value } = await exchange("/primary-recheck", request);
      const { status } = response, answer = object(value);
      if (status === 200) {
        exact(answer, ["schema", "enrollmentId", "primaryApproval"]);
        insist(answer.schema === "pirate.hns-primary-recheck-result/1" &&
          answer.enrollmentId === request.message.enrollmentId, "hosted_status_context_changed", 409);
        return { kind: "approval" as const, approval: answer.primaryApproval };
      }
      if (status === 409) {
        if (answer.error === "hns_primary_recheck_expired") return { kind: "expired" as const };
        if (answer.error === "hns_primary_recheck_unauthorized") return { kind: "unauthorized" as const };
        if (answer.error === "hns_primary_recheck_outdated")
          return { kind: "outdated" as const, newest: integer(answer.newestSequence, 1, Number.MAX_SAFE_INTEGER) };
      }
      return { kind: status === 503 && answer.error === "hns_primary_check_refused"
        ? "refused" as const : "unavailable" as const, retryAfter: response.headers.get("Retry-After") };
    },
    async prepare(planInput: Web2RegistrationPlan, inviteToken?: string) {
      const plan = parsePlan(planDocument(planInput));
      assertDeployment(policy, plan);
      if (inviteToken !== undefined)
        insist(
          typeof inviteToken === "string" && /^[a-f0-9]{64}$/.test(inviteToken),
          "invalid_invite",
        );
      const value = await post("/prepare", {
        ...(acceptPrimary ? { hostnameMode: "hns-primary" } : {}),
        ...(inviteToken === undefined ? {} : { inviteToken }),
        profile: web2ProfileDocument(plan.profile),
        config: plan.config,
        uri: plan.uri,
        noticeSha256: policy.noticeSha256,
      });
      return checkedHostedPreparation(value, plan, policy, clock());
    },
    /** Whether the registrar can register now. Read-only and unsigned. A
     * service that lacks this check, or answers it in another form, fails with
     * hosted_readiness_unsupported. */
    async readiness(prepared: PreparedHostedEnrollment): Promise<"open" | "closed"> {
      const value = await post("/readiness", { enrollmentId: prepared.enrollmentId });
      for (const registration of ["open", "closed"] as const)
        if (canonical(value) === canonical({ schema: "pirate.hosted-enrollment-readiness/1",
          enrollmentId: prepared.enrollmentId, registration })) return registration;
      throw new CommunityError("hosted_readiness_unsupported", 503);
    },
    redeem: (
      prepared: PreparedHostedEnrollment,
      proof: unknown,
      installationCommitment: unknown,
    ) => action("/redeem", prepared, proof, undefined, installationCommitment),
    status: (prepared: PreparedHostedEnrollment, proof: unknown) =>
      action("/status", prepared, proof),
    topup: (
      prepared: PreparedHostedEnrollment,
      proof: unknown,
      proofs: unknown,
    ) => action("/initial-topup", prepared, proof, proofs),
  };
}
