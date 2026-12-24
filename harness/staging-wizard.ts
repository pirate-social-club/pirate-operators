// Operator-side only. The paired Wizard receives exactly the ordinary public
// address, signatures and transaction hash. No browser or host receives a key.
import { type Address, type Hex, type TypedDataDefinition } from "viem";
import type { Web2ActionView, Web2SetupInputs, Web2WizardView } from "../apps/community-wizard/server/web2-setup.ts";
import { web2ActivationProposal } from "../apps/community-wizard/server/web2-activation-setup.ts";
import { prepareWeb2WizardRegistration } from "../apps/community-wizard/server/web2-publishing-setup.ts";
import { checkedCommunityActivationBatch, mossSigningPurpose, signingWire } from "../apps/community-wizard/src/web2-moss-window.ts";
import { canonical, hashJson, hashText, object } from "../packages/community/common.ts";
import { enrollmentTypedData, policyHash, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import { address } from "../packages/community/manifest-core.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { directoryInstanceId, sharedBytes32 } from "../packages/community/shared-identity.ts";
import { installationPlanCommitmentTypedData } from "../packages/community/web2-installation-commitment.ts";
import type { Web2InstallationReadbackBinding } from "../packages/community/web2-installation-readback.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "../packages/community/web2-private-practice-activation.ts";
import { assertPublicReadOwner, stagingControllerAccount, type StagingControllerKey } from "./staging-controller.ts";
import { stagingEnrollment } from "./staging-enrollment.ts";
import { validateLoopbackOrigin } from "./wizard-driver-protocol.ts";

function check(value: unknown, code = "staging_wizard_scope_mismatch"): asserts value {
  if (!value) throw Error(code);
}

type Action = "speech-save" | "storage-save" | "prepare" | "authorize" | "installation-prepare" | "install" |
  "installation-observe" | "registration-status" | "reconcile" | "publishing-prepare" |
  "publishing-authorize" | "publishing-attach" | "publishing-reconcile" |
  "activation-prepare" | "activation-confirm" | "activation-reconcile";

// Single paired operator. Never follow a redirect, log a response body or
// automatically repeat a POST. The server owns recovery of recorded effects.
export async function pairStagingWizard(url: string, code: string) {
  const origin = validateLoopbackOrigin(url);
  check(/^[a-zA-Z0-9_-]{43}$/.test(code), "staging_pairing_code_invalid");
  const pair = await fetch(origin + "/pair", {
    method: "POST", redirect: "manual", headers: { origin },
    body: new URLSearchParams({ code }), signal: AbortSignal.timeout(15_000),
  });
  const cookies = pair.headers.getSetCookie();
  const cookie = cookies.length === 1 ? cookies[0]!.split(";")[0]! : "";
  check(pair.status === 303 && pair.headers.get("location") === "/?setup=linux-web2" &&
    /^pirate_operator_session=[a-f0-9]{64}$/.test(cookie), "staging_pairing_refused");
  async function request(action: Action | "state", payload?: Record<string, unknown>, csrf?: string) {
    check(/^[a-z-]+$/.test(action), "staging_action_invalid");
    const response = await fetch(origin + "/api/web2/" + action, {
      redirect: "error",
      method: payload ? "POST" : "GET",
      headers: { cookie, origin, ...(csrf ? { "x-wizard-token": csrf, "content-type": "application/json" } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(payload ? 3_600_000 : 30_000),
    });
    const reply = await response.json().catch(() => null) as
      { available?: boolean; csrf: string; view: Web2ActionView; code?: string } | null;
    if (!response.ok) throw Error(reply?.code && /^[a-z][a-z0-9_]{2,80}$/.test(reply.code)
      ? reply.code : "staging_wizard_http_" + response.status);
    check(reply?.available === true && /^[0-9a-f]{64}$/.test(reply.csrf) &&
      (!csrf || csrf === reply.csrf) && reply.view?.schema === "pirate.web2-wizard-view/1" &&
      Number.isSafeInteger(reply.view.revision), "staging_wizard_reply_invalid");
    return reply;
  }
  return {
    async state() { return (await request("state")).view; },
    async send(action: Action, body: Record<string, unknown> = {}, reviewed?: Web2WizardView) {
      const { view, csrf } = await request("state");
      check(!view.busy && (!reviewed || canonical(reviewed) === canonical(view)), "staging_wizard_state_changed");
      return (await request(action, { ...body, revision: view.revision }, csrf)).view;
    },
  };
}

// These pins come from the staging deployment and host binding, independently
// of the Wizard's response. The Wizard creates its own random installation ID
// for the enrollment. That ID is distinct from the Linux host installation ID.
export interface StagingWizardScope extends Pick<Web2SetupInputs, "configuration" | "deployment"> {
  policy: HostedPolicy;
  controller: Address;
  publisher: Address;
  name: string;
  origin: string;
  communityKey: Hex;
  inviteId?: Hex;
  installationId: string;
  host: Omit<Web2InstallationReadbackBinding, "planId">;
  learning: Address;
  dance: Address;
  maxGrantSeconds: number;
}

export function stagingRequests(input: StagingWizardScope, key: StagingControllerKey) {
  const scope = structuredClone(input);
  const { controller, publisher, policy, communityKey, origin, name, configuration, deployment } = scope;
  const { directory, chainId } = policy.deployment;
  const communityId = directoryInstanceId(chainId, communityKey);
  check(chainId === 6343 && /^pirate-stage-[a-z0-9-]+$/.test(policy.pilotId) &&
    Object.entries(stagingEnrollment).every(([k, v]) => policy[k as keyof HostedPolicy] === v) &&
    address(controller) !== address(publisher) && controller !== key.address.toLowerCase() &&
    address(scope.learning) !== address(scope.dance) &&
    scope.host.generation === 1 && Number.isSafeInteger(scope.maxGrantSeconds) && scope.maxGrantSeconds > 0);
  check(deployment.freshness?.maxSafeBlockAgeSeconds === String(policy.maxSafeBlockAgeSeconds),
    "staging_wizard_freshness_mismatch");
  assertPublicReadOwner(policy.serviceOrigin, key.address);
  const account = stagingControllerAccount(key, controller, chainId);
  const selected = { name, origin, controller, publisher };

  function ready(view: Web2WizardView) {
    check(!view.busy && !view.registrationRetryRequired && !view.installationUnconfirmed &&
      view.policy.chainId === chainId && view.policy.serviceOrigin === policy.serviceOrigin &&
      view.policy.controllerInitialWei === "0" && view.policy.publisherInitialWei === "0" &&
      !view.fundingAvailable && !view.fundingAuthorized && view.recipients.length === 0 &&
      view.serverPublisher?.address === publisher && hashText(view.notice) === policy.noticeSha256 &&
      canonical(view.policy.admissionPolicy) === canonical(configuration.policies.admission));
  }

  async function original(view: Web2WizardView) {
    ready(view);
    const s = view.selection;
    check(s && s.controller === controller && s.publisher === publisher && s.origin === origin &&
      s.name === name && s.communityId === communityId);
    const { plan, deployment: profile } = await prepareWeb2WizardRegistration(
      policy, configuration, deployment, selected, communityKey, sharedBytes32(s.installationId),
    );
    const message = object(object(view.challenge).message);
    const enrollmentId = hashText("hosted-enrollment:" + (scope.inviteId ?? plan.commitment));
    check(message.enrollmentId === enrollmentId && (!view.enrollment ||
      (view.enrollment.enrollmentId === enrollmentId && view.enrollment.communityId === communityId &&
       view.enrollment.installationId === s.installationId && view.enrollment.configurationUri === plan.uri)));
    const expiresAt = Number(message.expiresAt);
    check(s.configurationUri === plan.uri && Number.isSafeInteger(expiresAt));
    const challenge = enrollmentTypedData({
      schema: "pirate.hosted-enrollment/1", id: enrollmentId, plan, expiresAt,
      inviteId: scope.inviteId ?? null, allowanceId: null,
      policyHash: policyHash(policy), noticeSha256: policy.noticeSha256,
    });
    check(canonical(signingWire(challenge)) === canonical(view.challenge));
    return { plan, profile, enrollmentId, expiresAt };
  }

  async function sign(view: Web2WizardView, purpose: "enrollment" | "installation-plan" | "owner-authorization") {
    const { plan, enrollmentId, expiresAt } = await original(view);
    const now = Math.floor(Date.now() / 1000);
    let data: unknown;
    if (purpose === "enrollment") {
      check(!view.controllerAuthorized && !view.approvalExpired && now < expiresAt &&
        expiresAt <= now + policy.challengeSeconds);
      data = view.challenge;
    } else if (purpose === "installation-plan") {
      const p = view.installPlan;
      check(view.controllerAuthorized && !view.installationApproved && p && p.installationId === scope.installationId &&
        p.summary.communityId === communityId && p.summary.controller === controller && p.summary.publisher === publisher &&
        p.summary.origin === origin && p.summary.name === name &&
        canonical({ ...scope.host, planId: p.planId }) === canonical(p.binding), "staging_wizard_plan_mismatch");
      const expected = installationPlanCommitmentTypedData(plan.profile, {
        ...p.binding, enrollmentId, communityId, installationId: plan.profile.installationId,
      });
      data = view.installationChallenge;
      check(canonical(signingWire(expected)) === canonical(data), "staging_wizard_plan_mismatch");
    } else {
      const p = view.publishing;
      check(view.enrollment?.operations.some(op => op.kind === "registration" && op.state === "consumed") &&
        p?.live && !p.authorized && !p.pending && p.requestDigest === hashJson(p.typedData));
      const { validFrom, expiresAt } = p.selection.grant;
      check(validFrom <= now && expiresAt > now && expiresAt - validFrom <= scope.maxGrantSeconds);
      const expected = ownerAuthorizationTypedData({
        schema: "pirate.owner-publishing-authorization/2", communityId, ownerWallet: controller,
        policy: configuration.policies.admission, validFrom, expiresAt,
      }, plan.config);
      data = p.typedData;
      check(canonical(signingWire(expected)) === canonical(data), "staging_wizard_publishing_mismatch");
    }
    check(mossSigningPurpose(data, controller) === purpose);
    return account.signTypedData(data as TypedDataDefinition);
  }

  async function activation(view: Web2WizardView) {
    const a = view.activation;
    check(a && !a.transactionHash && !a.confirmedOnChain && !a.pending && !a.live, "staging_wizard_already_submitted");
    check(a.prepared && a.batch && a.requestDigest && a.expiresAtSeconds &&
      view.enrollment && view.enrollment.operations.some(op => op.kind === "registration" && op.state === "consumed") &&
      view.publishing?.attached && view.publishing.live);
    const now = Math.floor(Date.now() / 1000);
    const validFrom = a.expiresAtSeconds - TEN_YEAR_OWNER_WINDOW_SECONDS;
    check(Number.isSafeInteger(a.expiresAtSeconds) && validFrom <= now + 30 && now < a.expiresAtSeconds);
    const { plan, profile } = await original(view);
    const batch = checkedCommunityActivationBatch(a.batch, controller);
    check(batch.communityId === communityId && batch.calls[0]?.address === directory &&
      batch.calls[1]?.address === scope.dance, "staging_wizard_batch_mismatch");
    const { sidecar } = await web2ActivationProposal({
      schema: "pirate.linux-web2-draft/1", name, origin, deployment: profile,
      configuration: plan.config, enrollment: view.enrollment,
    }, {
      communityId, directoryAddress: directory, learningRecords: scope.learning, danceVerdicts: scope.dance,
    }, validFrom);
    check(a.requestDigest === sidecar.requestDigest && canonical(batch) === canonical(sidecar.batch),
      "staging_wizard_batch_mismatch");
    return { requestDigest: a.requestDigest, calls: batch.calls.map(c => ({ target: c.address, data: c.data })) };
  }
  return { ready, sign, activation };
}

export function stagingApprovals(session: Awaited<ReturnType<typeof pairStagingWizard>>,
  scope: StagingWizardScope, key: StagingControllerKey) {
  const { ready, sign, activation } = stagingRequests(scope, key);
  const { controller, publisher, origin } = scope;
  return {
    async prepare() {
      const view = await session.state();
      ready(view);
      check(!view.enrollment && !view.selection && !view.controllerAuthorized && view.dns?.verifiedHostname === new URL(origin).hostname);
      return session.send("prepare", { controller, publisher, noticeAccepted: true }, view);
    },
    async authorize() {
      const view = await session.state();
      return session.send("authorize", { signature: await sign(view, "enrollment") }, view);
    },
    async install() {
      const view = await session.state();
      const installationSignature = await sign(view, "installation-plan");
      const { planId, planDigest } = view.installPlan!;
      return session.send("install", { planId, planDigest, approved: true, installationSignature }, view);
    },
    async preparePublishing() {
      const view = await session.state();
      ready(view);
      check(view.selection?.controller === controller && view.observation?.state === "running" && view.publishing === null);
      return session.send("publishing-prepare", { ownerWallet: controller, rolesReviewed: true }, view);
    },
    async authorizePublishing() {
      const view = await session.state();
      const signature = await sign(view, "owner-authorization");
      return session.send("publishing-authorize", { signature, requestDigest: view.publishing!.requestDigest, reviewed: true }, view);
    },
    async activation() { return activation(await session.state()); },
  };
}
