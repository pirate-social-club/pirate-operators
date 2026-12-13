// The installer and its activation receipts are real. Docker, the publisher,
// the registrar and the Directory are the local restart-test fixtures.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import type { createInstallationHarness } from "../web2-publishing-activation-restart.test.ts";
import { renewalInstallation } from "./web2-renewal-installation.ts";
import {
  createWeb2Journal,
  web2Wire,
} from "../../apps/community-wizard/server/web2-journal.ts";
import { checkedHostedPreparation } from "../../packages/community-setup/hosted-enrollment-client.ts";
import {
  enrollmentTypedData,
  planDocument,
} from "../../packages/community/hosted-enrollment.ts";
import { installationPlanCommitmentTypedData } from "../../packages/community/web2-installation-commitment.ts";
import { canonical, hashText } from "../../packages/community/common.ts";
import {
  canonicalDigest,
  readPrivateJSON,
} from "../../deploy/linux/installed-records.ts";
import {
  inspectInstalledWeb2RenewalHost,
  type Web2RenewalHostInputs,
} from "../../deploy/linux/web2-renewal-host.ts";

import { offlineService } from "./web2-renewal-service.ts";
import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import { createWeb2PublishingSetup } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import { createLinuxPublishingRenewal } from "../../deploy/linux/web2-publishing-renewal.ts";
import { reviewInstalledRenewal } from "../../deploy/linux/web2-renewal-activation.ts";
import { completeStoppedRenewal } from "../../deploy/linux/web2-renewal-stopped.ts";
import { renewalCutoverPin } from "../../deploy/linux/web2-renewal-cutover.ts";
import { resumePublishingBeforeBinding } from "../../deploy/linux/web2-renewal-boot.ts";
import { openSqliteD1 } from "../../deploy/linux/d1-sqlite.ts";
import {
  ManagedPublishingJournal,
  provisionManagedPublishingInputs,
} from "../../packages/release/managed-publishing-admission.ts";
import { signRenewal } from "./web2-renewal-signer.ts";
type Harness = Awaited<ReturnType<typeof createInstallationHarness>>;
type Offline = Awaited<ReturnType<typeof renewalInstallation>>;

async function consumedRegistration(
  h: Harness,
  offline: Offline,
  directory: string,
) {
  const { f, enrollment, publisherPolicy, consumed, draft } = offline;
  const { name, origin, configuration, deployment } = draft;
  const { controller, publisher, communityId } = configuration;
  const enrollmentId = enrollment.id;
  const prepared = checkedHostedPreparation(
    {
      schema: enrollment.schema,
      enrollmentId,
      expiresAt: enrollment.expiresAt,
      typedData: web2Wire(enrollmentTypedData(enrollment)),
    },
    enrollment.plan,
    publisherPolicy,
    enrollment.expiresAt - 1,
  );
  consumed[0].receipt = {
    transactionHash: f.transactionHash,
    blockNumber: "51",
    blockHash: f.directoryState.hash,
  };
  const commitment = {
    ...h.prepared.binding,
    communityId,
    enrollmentId,
    installationId: configuration.installationId,
  };
  const open = () =>
    createWeb2Journal(
      directory,
      publisherPolicy,
      h.installationId,
      () => f.clock.now,
    );
  const store = await open();
  await store.save({
    ...store.journal,
    phase: "running",
    revision: 9,
    request: { name, origin, controller, publisher },
    plan: planDocument(enrollment.plan),
    deployment,
    prepared,
    controllerSignature: draft.authorization!.controllerSignature,
    enrollment: { ...draft.enrollment, operations: consumed },
    installDraft: draft,
    installPlan: h.prepared,
    installationCommitment: {
      schema: "pirate.web2-installation-plan-commitment/1",
      ...commitment,
      controllerSignature: await f.controller.signTypedData(
        installationPlanCommitmentTypedData(
          enrollment.plan.profile,
          commitment,
        ),
      ),
    },
    observation: {
      ...h.selection,
      installationId: h.installationId,
      state: "running",
    },
  });
  return (await open()).enrollmentDraft();
}

export async function joinedRenewal(
  t: TestContext,
  create: typeof createInstallationHarness,
) {
  const offline = await renewalInstallation(true);
  const { f, A, B } = offline;
  const admission = await offlineService();
  const { service: issuer, scope } = f;
  const attachment = offline.first;
  const db = openSqliteD1(":memory:");
  t.after(() => db.close());
  for (const path of [
    "apps/managed-moderation/migrations/0001_managed",
    "apps/managed-moderation/migrations/0004_owner_budget_windows",
    "packages/release/schema/managed-publishing-admission",
    "packages/release/schema/managed-publishing-admission-window-rotation",
  ])
    await db.exec(
      await readFile(
        new URL("../../" + path + ".sql", import.meta.url),
        "utf8",
      ),
    );

  const store = db as unknown as D1Database;
  const first = new ManagedPublishingJournal(store, A);
  await provisionManagedPublishingInputs(store, A, issuer.trust, f.clock.now);
  const a = A.registrations[0].body,
    r = B.registrations[0].body;
  assert.deepEqual(await first.prepare(a), attachment.selection);
  await first.beginAttach(a, attachment.selection.selectionDigest);
  await first.finishAttach(
    a,
    attachment.selection.selectionDigest,
    f.clock.now,
  );

  const h = await create(t, { offline });
  const { firstService: service, root, planDir: dir, docker } = h;
  t.after(() => service.shutdownService());
  offline.register();
  assert.equal((await service.apply(h.selection)).state, "running");
  const wizardDirectory = join(dir, "wizard");
  const draft = await consumedRegistration(h, offline, wizardDirectory);
  await offline.retainFirst(wizardDirectory);
  const digestA = await h.writeSignedActivation(1, offline.first);
  assert.equal(
    (await service.activatePublishing!(h.selection, digestA)).state,
    "running",
  );
  const cut = offline.second.selection.grant.validFrom;
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, 1000 * cut + 200 - Date.now())),
  );
  const now = Math.floor(Date.now() / 1000);
  assert(now >= cut);
  await provisionManagedPublishingInputs(store, B, issuer.trust, now);
  offline.setNow(BigInt(now));
  h.setNow(now * 1000);
  const { trust, bootstrap, policy } = offline.binding;
  const controller = {
    async inspect() {
      const s = await docker.readState();
      return {
        fingerprint: policy.body.hostFingerprint,
        resources: policy.body.target.containers.map((spec) => ({
          spec,
          actual: {
            Id: s.containerId,
            State: {
              Running: s.running,
              Dead: false,
              Paused: false,
              Restarting: false,
              Status: s.running ? "running" : "exited",
              StartedAt: s.startedAt,
            },
          },
        })),
      };
    },
  };
  const managed = (config: typeof A, generation: number) =>
    f.host.sign({
      ...f.installed(config).body,
      managedProfileHash: hashText("managed-profile-gen-" + generation),
      managedProfileGeneration: generation,
    });
  const previous = managed(A, 1),
    successor = managed(B, 2);
  const { release } = await readPrivateJSON<{
    release: Web2RenewalHostInputs["runningRelease"];
  }>(join(dir, "web2-bound-runtime.json"));
  const inputs = {
    trust,
    bootstrap,
    policy,
    lease: h.firstLease,
    wizardDirectory,
    now: h.getNow,
    runningRelease: release,
    managedInputsTrust: f.host.trust,
    previous,
    publisherPolicy: offline.publisherPolicy,
  } satisfies Web2RenewalHostInputs;
  const before = await inspectInstalledWeb2RenewalHost(
    inputs,
    draft,
    controller,
  );
  assert.equal(before.activationDigest, digestA);
  const previousPath = join(root, "managed.json"),
    successorPath = previousPath + ".renewal";
  await writeFile(previousPath, canonical(previous), {
    flag: "wx",
    mode: 0o600,
  });
  await writeFile(successorPath, canonical(successor), {
    flag: "wx",
    mode: 0o600,
  });
  const denied = async (): Promise<never> => assert.fail("unexpected effect");
  let calls = 0,
    prepares = 0,
    attaches = 0;
  const open = (
    phase: "original" | "staged" | "applied" = "original",
    proposalDigest = "",
    cutoverDigest?: string,
  ) =>
    createWeb2PublishingSetup(wizardDirectory, {
      hostInstallationId: h.installationId,
      now: () => f.clock.now,
      publisher: {
        selected: async () => ({
          address: scope.publisher,
          custodyBindingDigest: f.custodyBindingDigest,
        }),
        signEnrollment: denied,
      },
      activateRuntime: denied,
      publishing: {
        chain: f.chain,
        authenticateEnrollment: async (value) => assert.deepEqual(value, draft),
        grants: { prepare: denied, attach: denied, reconcile: denied },
        activate: denied,
        renewal: createLinuxPublishingRenewal({
          host: inputs,
          previousPath,
          successorPath,
          source:
            phase === "original"
              ? { kind: "installed", controller }
              : { kind: phase, controller, proposalDigest, cutoverDigest },
          key: {
            async withSecret<T>(
              ref: string,
              generation: number,
              use: (b: Uint8Array) => Promise<T>,
            ) {
              assert.equal(ref, r.credential.keyReference);
              assert.equal(generation, r.credential.generation);
              return use(new TextEncoder().encode("fixture".repeat(6)));
            },
          },
          async transport(req) {
            calls++;
            if (req.url.endsWith("/prepare")) prepares++;
            else if (req.url.endsWith("/renewal-attach")) attaches++;
            else
              assert(
                req.url.endsWith("/renewal") ||
                  req.url.endsWith("/renewal-attachment"),
              );
            const response = await admission({
              DB: store,
              MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(B),
              SERVICE_CONFIGURATION_TRUST_JSON: canonical(issuer.trust),
            }).fetch(req);
            assert.equal(response.status, 200);
            return response;
          },
        }),
      },
    });
  const view = await open();
  const roles = { ownerWallet: scope.ownerWallet, rolesReviewed: true };
  await view.act("publishing-renewal-review", roles, draft);
  const review = view.snapshot()!.renewal!;
  const { reviewDigest } = review;
  await view.act(
    "publishing-renewal-prepare",
    { ...roles, reviewDigest, reviewed: true },
    draft,
  );
  const ask = {
    ...roles,
    reviewDigest,
    selectionDigest: review.selection.selectionDigest,
  };
  const response = await view.act("publishing-renewal-request", ask, draft);
  assert(response && "typedData" in response && !response.authorized);
  const consent = {
    ...ask,
    reviewed: true,
    requestDigest: response.requestDigest,
  };
  await view.act(
    "publishing-renewal-authorize",
    {
      ...consent,
      signature: await f.controller.signTypedData(response.typedData),
    },
    draft,
  );
  await view.act("publishing-renewal-attach", consent, draft);
  const proposal = await reviewInstalledRenewal(inputs, await open(), draft);
  const proposalDigest = canonicalDigest(proposal);
  const liveA = await docker.readState();
  const activeJournal = async () =>
    (await createWeb2SigningJournal(wizardDirectory)).settled();
  const original = await activeJournal();
  assert.deepEqual(original.attachment, offline.first);
  const beforeRestart = await readFile(
    join(dir, "web2-publishing-activation-applied.json"),
  );
  const originalBytes = await readFile(join(dir, "web2-original.json"));
  const budgets = async () =>
    db.prepare("SELECT * FROM spending_budgets ORDER BY rowid").all();
  const originalBudgets = await budgets();
  await docker.writeState({ ...liveA, loseStopReply: true });
  let signatures = 0,
    attempts = 0;
  const lease = {
    installationId: h.installationId,
    async assertHeld() {
      await h.firstLease.assertHeld();
      if (
        (await readFile(previousPath, "utf8")).trim() === canonical(successor)
      )
        throw new Error("interrupted after managed swap");
    },
  };
  const invoke = () =>
    completeStoppedRenewal(
      {
        host: { ...inputs, lease },
        controller,
        draft,
        previousPath,
        successorPath,
        proposalDigest,
      },
      { reviewed: true, proposalDigest },
      {
        sign: async (body) => {
          signatures++;
          return signRenewal({ root, inputs, dir, f }, body);
        },
        reader: (phase, pin) => open(phase, proposalDigest, pin),
        async activatePublishing(selection, digest) {
          attempts++;
          assert.equal(digest, canonicalDigest(proposal.body));
          assert.deepEqual(selection, h.selection);
          const result = await service.activatePublishing!(selection, digest);
          assert.equal(result.state, "running");
          await service.shutdownService();
          return result;
        },
      },
    );
  await assert.rejects(invoke(), /backend_command_failed_or_custody_uncertain/);
  assert.equal((await docker.readState()).running, false);
  assert.deepEqual(await activeJournal(), original);
  assert.deepEqual(
    await readFile(join(dir, "web2-publishing-activation-applied.json")),
    beforeRestart,
  );
  await assert.rejects(invoke(), /interrupted after managed swap/);
  assert.deepEqual(await activeJournal(), original);
  assert.deepEqual(await readPrivateJSON(previousPath), successor);
  const pin = await renewalCutoverPin(dir);
  assert(pin);
  const atCommit = calls;
  const { previous: _old, runningRelease: _release, ...start } = inputs;
  await resumePublishingBeforeBinding(
    { ...start, lease: h.firstLease },
    previousPath,
    pin,
  );
  assert.equal(calls, atCommit);
  assert.equal(await renewalCutoverPin(dir), null);
  const after = await inspectInstalledWeb2RenewalHost(
    { ...inputs, previous: successor },
    draft,
    controller,
  );
  assert.equal(after.activationDigest, canonicalDigest(proposal.body));
  assert.deepEqual((await activeJournal()).attachment, offline.second);
  assert.equal((await open()).snapshot()?.renewal, undefined);
  assert.deepEqual(
    await readFile(join(dir, "web2-original.json")),
    originalBytes,
  );
  assert.deepEqual(await budgets(), originalBudgets);
  const liveB = await docker.readState();
  assert(liveB.running);
  assert.notEqual(liveA.startedAt, liveB.startedAt);
  assert.deepEqual(
    [liveB.stopCount - liveA.stopCount, liveB.startCount - liveA.startCount],
    [1, 1],
  );
  assert.deepEqual([prepares, attaches, signatures, attempts], [1, 1, 1, 2]);
  assert.equal(offline.providerCalls, 0);
  const cold = await h.openService();
  try {
    await cold.service.resumeOriginal();
    assert.equal((await cold.service.status(h.selection)).state, "running");
    assert.deepEqual(await docker.readState(), liveB);
  } finally {
    await cold.service.shutdownService();
  }
  t.diagnostic(
    JSON.stringify({
      prepares,
      attaches,
      signatures,
      attempts,
      bootReads: calls - atCommit,
      starts: liveB.startCount - liveA.startCount,
    }),
  );
}
