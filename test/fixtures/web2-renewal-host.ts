import { renewalPractice } from "./web2-renewal-practice.ts";
// Disposable signed metadata only. No installed runtime or providers.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  createWeb2Journal,
  web2Wire,
} from "../../apps/community-wizard/server/web2-journal.ts";
import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import { bytes32, hashJson } from "../../packages/community/common.ts";
import {
  enrollmentTypedData,
  parsePlan,
  parsePolicyDocument,
  planDocument,
  policyHash,
} from "../../packages/community/hosted-enrollment.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import { installationPlanCommitmentTypedData } from "../../packages/community/web2-installation-commitment.ts";
import { web2ApplicationReleaseBody } from "../../packages/community/web2-native-business-binding.ts";
import { checkedHostedPreparation } from "../../packages/community-setup/hosted-enrollment-client.ts";
import { selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import { canonicalDigest } from "../../deploy/linux/installed-records.ts";
import type {
  FullRelease,
  Web2BootstrapRelease,
} from "../../deploy/linux/installed-release.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import type { Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";
import { installFirstRegistration } from "./web2-renewal-installed.ts";
import { h } from "./web2-directory.ts";

export async function populatedHost(
  t: TestContext,
  options?: {
    publisher?: `0x${string}`;
    safeBlock?: string;
    installed?: boolean;
    beforeExpiry?: boolean;
    foreground?: boolean;
    /** "learning" is Study and Karaoke without Dance. */
    practice?: boolean | "learning";
    prebound?: boolean;
    wrongSigner?: boolean;
  },
) {
  const root = await mkdtemp(join(tmpdir(), "renewal-host-"));
  const dir = join(root, "plan"),
    wizardDirectory = join(root, "wizard"),
    controlDirectory = join(root, "control");
  for (const path of [dir, wizardDirectory, controlDirectory])
    await mkdir(path, { mode: 0o700 });
  const installed = options?.installed;
  const fixture = await renewalFixture(
    options?.beforeExpiry ? "fixture".repeat(6) : undefined,
    options?.publisher ? { publisher: options.publisher } : undefined,
  );
  const f = installed
    ? await installFirstRegistration(fixture, options?.wrongSigner)
    : fixture;
  const { host, controller, draft, clock, transactionHash } = f;
  const { custodyBindingDigest } = f;
  const installationId = f.scope.hostInstallationId;
  let control = await acquireWeb2ServiceControl(
    controlDirectory,
    installationId,
  );
  t.after(async () => {
    try {
      await control.closeControl();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const A = f.config(
    "first",
    clock.now - 120,
    clock.now + (options?.beforeExpiry ? 5 : -1),
  );
  const previous = f.installed(A);
  const publisherPolicy = parsePolicyDocument(previous.body.publisherPolicy);
  const registration = previous.body.registration.body;
  const plan = parsePlan(registration.registrationOriginal.plan);
  const { enrollmentId, communityId } = draft.enrollment;
  const enrollment = {
    schema: "pirate.hosted-enrollment/1" as const,
    id: enrollmentId,
    plan,
    inviteId: null,
    allowanceId: null,
    expiresAt: clock.now - 60,
    policyHash: policyHash(publisherPolicy),
    noticeSha256: publisherPolicy.noticeSha256,
  };
  const typed = enrollmentTypedData(enrollment);
  const prepared = checkedHostedPreparation(
    {
      schema: enrollment.schema,
      enrollmentId,
      expiresAt: enrollment.expiresAt,
      typedData: web2Wire(typed),
    },
    plan,
    publisherPolicy,
    enrollment.expiresAt - 1,
  );
  const controllerSignature = await controller.signTypedData(typed);
  draft.authorization = {
    enrollment: prepared.enrollment,
    controllerSignature,
  };
  draft.enrollment.operations[0].receipt = {
    transactionHash,
    blockNumber: "51",
    blockHash: h("a"),
  };
  const installDraft = structuredClone(draft);
  if (installed) installDraft.enrollment.operations = [];
  const selection = selectionFor(registration);
  const { ownerWallet, validFrom, expiresAt } = selection.grant;
  const authorization = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId,
    ownerWallet,
    policy: selection.grant.policy,
    validFrom,
    expiresAt,
  };
  const accepted = {
    authorization,
    signature: await controller.signTypedData(
      ownerAuthorizationTypedData(authorization, draft.configuration),
    ),
  };
  const body = {
    schema: "pirate.web2-publishing-attachment/1" as const,
    selection,
    authorization: accepted,
    custodyBindingDigest,
  };
  const attachment = { ...body, digest: hashJson(body) };
  const sidecar = {
    schema: "pirate.web2-signing-sidecar/1" as const,
    selection,
    authorization,
    accepted,
    custodyBindingDigest,
    attachmentPending: false,
    attachment,
  };
  await (await createWeb2SigningJournal(wizardDirectory)).save(sidecar);

  const { origin, name, deployment, configuration } = draft;
  const { publisher, controller: account } = configuration;
  const currentAdmissionFile = join(root, "web2-host-admission.json");
  const activation = join(root, "web2-publishing-activation.json");
  const foreground = options?.foreground
    ? await (
        await import("./web2-renewal-foreground.ts")
      ).foregroundFixture(t, root, installationId)
    : undefined;
  const bootstrap = host.sign(
    foreground?.bootstrap ??
      ({
        schema: "pirate.linux-web2-bootstrap-release/1",
        root,
        artifactDigest: h("1"),
        sourceDigest: h("2"),
      } as Web2BootstrapRelease),
  );
  const now = clock.now * 1000,
    durableScope = "3".repeat(64),
    hostFingerprint = foreground?.hostFingerprint ?? "offline";
  const policy = host.sign({
    ...(options?.practice
      ? {
          privatePracticeTemplate: renewalPractice(
            draft,
            root,
            options.practice !== "learning",
          ),
          preassignedCommunityKey: configuration.communityKey,
        }
      : {}),
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    origin,
    hostFingerprint,
    generation: 1,
    issuedAt: now - 120000,
    expiresAt: now + (options?.beforeExpiry ? 3600000 : 60000),
    bootstrapArtifactDigest: bootstrap.body.artifactDigest,
    bootstrapSourceDigest: bootstrap.body.sourceDigest,
    bindingDirectory: dir,
    currentAdmissionFile,
    nativeRuntimeDirectory: root,
    publisherCustody: {
      keyReference: registration.custody.keyReference,
      generation: 1,
      publisher,
    },
    graph: {
      installationId,
      durableScope,
      releaseRoot: bootstrap.body.root,
      stateRoots: { configuration: dir },
      applicationBindings: options?.prebound
        ? [{ name: "OWNER_GRANT_JSON", text: "{}" }]
        : [],
      secretBindings: [],
      actors: [],
      requiredRoles: [],
      ...(foreground ? { ...foreground.graph, allowedOrigins: [origin] } : {}),
    },
    target: {
      installationId,
      maintenanceDirectory: root,
      ...(installed
        ? {
            containers: [
              { key: "app", name: "app" },
              { key: "jobs", name: "jobs" },
            ],
          }
        : {}),
      ...foreground?.target,
    },
    ingress: {
      schema: "pirate.linux-public-ingress/1",
      origin,
      upstream: "https://127.0.0.1:8443",
      upstreamServerName: "app.local",
      upstreamCaFile: join(root, "ca"),
      upstreamCaSha256: "1".repeat(64),
      executable: join(root, "ingress"),
      executableSha256: "1".repeat(64),
      configurationFile: join(root, "config"),
      dataDirectory: root,
      httpPort: 80,
      httpsPort: 443,
      tls: { kind: "local-fixture-ca" },
    },
  } as unknown as Web2RuntimeBindingPolicy);
  const { target, ingress, graph } = policy.body;
  const targetDigest = web2TargetDigest(target, ingress, root);
  const release = host.sign<FullRelease>({
    ...bootstrap.body,
    schema: "pirate.complete-linux-web2-release/1",
    requiredRoles: graph.requiredRoles,
    graph: {
      ...graph,
      directoryRuntimeBinding: JSON.stringify(deployment),
      applicationBindings: [
        ...graph.applicationBindings,
        { name: "COMMUNITY_NAME", text: name },
        { name: "PLAN_ID", text: deployment.planId },
        { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activation },
        ...(installed
          ? []
          : [
              {
                name: "OWNER_GRANT_JSON",
                text: JSON.stringify(selection.grant),
              },
              {
                name: "OWNER_AUTHORIZATION_JSON",
                text: JSON.stringify(accepted),
              },
              {
                name: "WEB2_PUBLISHING_ATTACHMENT_SHA256",
                text: attachment.digest,
              },
              {
                name: "WEB2_PUBLISHING_ATTACHMENT_JSON",
                text: JSON.stringify(attachment),
              },
              {
                name: "WEB2_PUBLISHING_SELECTION_SHA256",
                text: selection.selectionDigest,
              },
              {
                name: "OWNER_GRANT_ADMISSION_REFERENCE",
                text: selection.admissionReference,
              },
            ]),
      ],
    },
  });
  const applicationRelease = host.sign(
    web2ApplicationReleaseBody(release.body),
  );
  const planId = "web2-" + enrollmentId.slice(2);
  const binding = {
    planId,
    hostFingerprint,
    targetDigest,
    generation: 1,
    durableScope,
    releaseArtifactDigest: bytes32(bootstrap.body.artifactDigest),
    releaseSourceDigest: bytes32(bootstrap.body.sourceDigest),
  };
  const original = host.sign<Web2InstallPlan>({
    schema: "pirate.linux-web2-install-plan/1",
    installationId,
    ...binding,
    draft: installDraft,
    ...(installed ? {} : { publishingAttachmentDigest: attachment.digest }),
    registrationAuthority: {
      registrar: plan.registrar,
      registrarRevision: "1",
      maxSafeBlockAgeSeconds: "120",
    },
    enrollment: installed
      ? {
          schema: "pirate.linux-web2-installation-authorization/1",
          enrollmentId,
          controller: account,
          enrollmentSha256: canonicalDigest(prepared.enrollment),
          expiresAt: String(enrollment.expiresAt),
          safeBlock: options?.safeBlock ?? "50",
          safeBlockHash: h("c"),
          observedAt: String(clock.now - 65),
          configurationRevision: 1,
          configurationSha256: canonicalDigest(configuration),
        }
      : {
          schema: "pirate.linux-web2-enrollment-evidence/1",
          transactionHash,
          registrationBlock: "51",
          registrationBlockHash: h("a"),
          safeBlock: options?.safeBlock ?? "61",
          safeBlockHash: h("a"),
          observedAt: String(clock.now - 30),
          configurationRevision: 1,
          configurationSha256: canonicalDigest(configuration),
        },
  });
  const planDigest = canonicalDigest(original.body);
  const identity = { planId, installationId, planDigest };
  const commitment = {
    ...binding,
    communityId,
    enrollmentId,
    installationId: configuration.installationId,
  };
  const store = await createWeb2Journal(
    wizardDirectory,
    publisherPolicy,
    installationId,
    () => clock.now,
  );
  const wizard = {
    ...store.journal,
    phase: "running" as const,
    revision: 9,
    request: { name, origin, controller: account, publisher },
    plan: planDocument(plan),
    deployment,
    prepared,
    controllerSignature,
    enrollment: draft.enrollment,
    installDraft,
    installPlan: {
      ...identity,
      binding,
      summary: {
        name,
        origin,
        controller: account,
        publisher,
        communityId,
        registrationTransaction: installed ? null : transactionHash,
        verifiedListing: false as const,
        namesEnabled: false as const,
        learningEnabled: false as const,
        danceEnabled: false as const,
      },
    },
    installationCommitment: {
      schema: "pirate.web2-installation-plan-commitment/1",
      ...commitment,
      controllerSignature: await controller.signTypedData(
        installationPlanCommitmentTypedData(plan.profile, commitment),
      ),
    },
    observation: { ...identity, state: "running" as const },
  };
  await store.save(wizard);
  const reopened = await createWeb2Journal(
    wizardDirectory,
    publisherPolicy,
    installationId,
    () => clock.now,
  );
  const admission = host.sign({
    schema: "pirate.linux-web2-host-admission/1",
    installationId,
    directoryInstallationId: configuration.installationId,
    communityId,
    generation: 1,
    issuedAt: now - 30000,
    expiresAt: policy.body.expiresAt,
    hostFingerprint,
    releaseArtifactDigest: bytes32(bootstrap.body.artifactDigest),
    targetDigest,
    draftDigest: canonicalDigest(installDraft),
    revokedPlanIds: [],
  });
  const intent = {
    schema: "pirate.web2-runtime-binding-intent/1",
    bootstrapDigest: canonicalDigest(bootstrap),
    policyDigest: canonicalDigest(policy),
    draft: installDraft,
    ...(installed ? {} : { publishingAttachment: attachment }),
    release: release.body,
    admission: admission.body,
  };
  const launch = {
    schema: "pirate.linux-web2-launch/1",
    release,
    applicationRelease,
    trust: host.trust,
    currentAdmissionFile,
    minimumGeneration: 1,
    privateRuntimeDirectory: root,
    maintenanceDirectory: root,
  };
  const put = (path: string, value: unknown) =>
    writeFile(path, JSON.stringify(value) + "\n", { mode: 0o600 });
  await writeFile(activation, "", { mode: 0o600 });
  await put(currentAdmissionFile, admission);
  await put(join(dir, "web2-original.json"), original);
  await put(join(dir, "web2-start-intent.json"), { ...identity, targetDigest });
  await put(join(dir, "web2-binding-intent.json"), intent);
  await put(join(dir, "web2-bound-runtime.json"), {
    schema: "pirate.web2-bound-runtime/1",
    intent,
    release,
    applicationRelease,
    admission,
  });
  await put(join(dir, "web2-launch.json"), launch);
  const inputs = {
    policy,
    bootstrap,
    trust: host.trust,
    lease: control.lease,
    now: () => clock.now * 1000,
    wizardDirectory,
    previous,
    managedInputsTrust: host.trust,
    publisherPolicy,
    runningRelease: release,
  };
  return {
    A,
    foreground,
    root,
    dir,
    inputs,
    clock,
    draft: reopened.enrollmentDraft(),
    wizard,
    sidecar,
    attachment,
    identity,
    original,
    activation,
    admission,
    launch,
    put,
    control,
    closeControl: () => control.closeControl(),
    async reopenControl() {
      await control.closeControl();
      control = await acquireWeb2ServiceControl(
        controlDirectory,
        installationId,
      );
      inputs.lease = control.lease;
    },
    f,
  };
}
