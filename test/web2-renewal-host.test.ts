import { renameSync } from "node:fs";
import assert from "node:assert/strict";
import { chmod, chown, lstat, readFile, readdir, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createWeb2PublishingSetup } from "../apps/community-wizard/server/web2-publishing-setup.ts";
import {
  inspectWeb2RenewalHost,
  inspectInstalledWeb2RenewalHost,
} from "../deploy/linux/web2-renewal-host.ts";
import { removeUnfinishedUpgradeRecords } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { hashJson } from "../packages/community/common.ts";
import { selectionFor } from "../packages/release/managed-publishing-admission.ts";
import { activatedHost } from "./fixtures/web2-renewal-observation.ts";
import { populatedHost } from "./fixtures/web2-renewal-host.ts";

test("signed embedded A reaches review after expiry without changes to host, lease or Wizard", (t) =>
  review(t, false));
test("install-first activation reaches read-only review with the consumed draft", (t) =>
  review(t, true));
async function review(t: TestContext, installed: boolean) {
  const active = installed ? await activatedHost(t) : null;
  const { inputs, draft, root, identity, attachment, f, clock } =
    active ?? (await populatedHost(t));
  const snapshot = async () =>
    Promise.all(
      (await readdir(root, { recursive: true })).sort().map(async (path) => {
        const file = join(root, path),
          stat = await lstat(file, { bigint: true });
        return [
          path,
          stat.ino,
          stat.ctimeNs,
          stat.isFile() ? await readFile(file) : null,
        ];
      }),
    );
  const before = await snapshot();
  const inspect = (value = draft) =>
    active
      ? inspectInstalledWeb2RenewalHost(inputs, value, active.controller)
      : inspectWeb2RenewalHost(inputs, value);
  const { planId, installationId, planDigest } = identity;
  assert.deepEqual(await inspect(), {
    state: "settled",
    installationId,
    planId,
    originalPlanDigest: planDigest,
    activePlanDigest: planDigest,
    upgradeDigest: null,
    activationDigest: active?.activationDigest ?? null,
    attachmentDigest: attachment.digest,
    draftDigest: hashJson(draft),
    registrationTransaction: f.transactionHash,
  });
  const B = f.config("next", clock.now, clock.now + 60);
  const successor = f.installed(B),
    selection = selectionFor(successor.body.registration.body);
  const forbidden = async (): Promise<never> =>
    assert.fail("unexpected effect");
  const { selectionDigest, admissionReference, grant } = attachment.selection;
  // Script controller and remote observations. The Wizard checks the signed
  // records, configuration and historical controller signature on the real path.
  const view = await createWeb2PublishingSetup(inputs.wizardDirectory, {
    hostInstallationId: installationId,
    now: () => clock.now,
    publisher: {
      selected: async () => ({
        address: f.scope.publisher,
        custodyBindingDigest: f.custodyBindingDigest,
      }),
      signEnrollment: forbidden,
    },
    publishing: {
      chain: f.chain,
      authenticateEnrollment: async (value) => assert.deepEqual(value, draft),
      grants: { prepare: forbidden, attach: forbidden, reconcile: forbidden },
      renewal: {
        managedInputsTrust: inputs.managedInputsTrust,
        inspect: async (value) => ({
          host: await inspect(value),
          previous: inputs.previous,
          successor,
          journal: B.journal,
          previousAdmission: {
            selectionDigest,
            admissionReference,
            grantDigest: grant.sha256,
            state: "attached",
          },
          currentSelectionDigest: selection.selectionDigest,
          successorAdmission: null,
          prepare: forbidden,
        }),
      },
    },
  });
  await view.act(
    "publishing-renewal-review",
    { ownerWallet: f.scope.ownerWallet, rolesReviewed: true },
    draft,
  );
  assert.equal(view.snapshot()?.renewal?.state, "review");
  assert.equal(
    view.snapshot()?.renewal?.selection.selectionDigest,
    selection.selectionDigest,
  );
  assert.equal(view.snapshot()?.selection.selectionDigest, selectionDigest);
  assert.deepEqual(await snapshot(), before);
}

test("every inspection checks signed authority, policy, current admission and the live lease", async (t) => {
  const {
    inputs,
    draft,
    put,
    original,
    dir,
    admission,
    identity,
    control,
    f,
    launch,
    clock,
  } = await populatedHost(t);
  const inspect = () => inspectWeb2RenewalHost(inputs, draft);
  await inspect();
  const path = join(dir, "web2-original.json");
  await put(path, { ...original, body: { ...original.body, generation: 2 } });
  await assert.rejects(inspect());
  await put(path, original);
  await put(join(dir, "web2-launch.json"), {
    ...launch,
    upgradeDigest: "a".repeat(64),
  });
  await assert.rejects(inspect());
  await put(join(dir, "web2-launch.json"), launch);
  for (const patch of [
    { revokedPlanIds: [identity.planId] },
    { generation: 2 },
    { expiresAt: clock.now * 1000 },
  ]) {
    await put(
      launch.currentAdmissionFile,
      f.host.sign({ ...admission.body, ...patch }),
    );
    await assert.rejects(inspect());
  }
  await put(launch.currentAdmissionFile, admission);
  await assert.rejects(
    inspectWeb2RenewalHost(
      { ...inputs, managedInputsTrust: f.service.trust },
      draft,
    ),
  );
  await assert.rejects(
    inspectWeb2RenewalHost(
      {
        ...inputs,
        publisherPolicy: { ...inputs.publisherPolicy, challengeSeconds: 9 },
      },
      draft,
    ),
  );
  await assert.rejects(
    inspectWeb2RenewalHost(
      {
        ...inputs,
        previous: f.installed(f.config("other", clock.now - 99, clock.now - 1)),
      },
      draft,
    ),
  );
  await assert.rejects(
    inspectWeb2RenewalHost(
      {
        ...inputs,
        runningRelease: f.host.sign({
          ...inputs.runningRelease.body,
          imageId: "other",
        }),
      },
      draft,
    ),
  );
  await inspect();
  const owner = join(
    launch.maintenanceDirectory,
    "control",
    "active-web2-service.json",
  );
  let moved = false;
  try {
    await assert.rejects(
      inspectWeb2RenewalHost(
        {
          ...inputs,
          now() {
            if (!moved) {
              renameSync(owner, owner + ".lost");
              moved = true;
            }
            return clock.now * 1000;
          },
        },
        draft,
      ),
      { code: "ENOENT" },
    );
    assert.equal(moved, true);
  } finally {
    if (moved) renameSync(owner + ".lost", owner);
  }
  await control.closeControl();
  await assert.rejects(inspect(), /web2_service_control_closed/);
});

test("no ambiguous Wizard, changed approval, stale observation, receipt or partial signing originals", async (t) => {
  const { inputs, draft, wizard, put, sidecar } = await populatedHost(t);
  const inspect = () => inspectWeb2RenewalHost(inputs, draft);
  const file = join(inputs.wizardDirectory, "web2-wizard-original.json");
  const changed = structuredClone(draft);
  changed.enrollment.operations[0].receipt = {
    transactionHash: draft.enrollment.operations[0].transactionHash,
    blockNumber: "52",
  };
  await assert.rejects(inspectWeb2RenewalHost(inputs, changed));
  for (const patch of [
    { pending: "redeem" },
    { pendingActivation: true },
    { phase: "unknown" },
    { installationReselection: {} },
    { observation: { ...wizard.observation, state: "starting" } },
    {
      installationCommitment: {
        ...wizard.installationCommitment,
        generation: 2,
      },
    },
    { installPlan: { ...wizard.installPlan, planDigest: "4".repeat(64) } },
    { enrollment: changed.enrollment },
    { controllerSignature: "0x03" },
  ]) {
    await put(file, { ...wizard, ...patch });
    await assert.rejects(inspect());
  }
  await put(file, wizard);
  const current = join(inputs.wizardDirectory, "web2-signing-sidecar.json");
  await put(current, { ...sidecar, attachmentPending: true });
  await assert.rejects(inspect());
  await put(current, sidecar);
  await inspect();
  await unlink(join(inputs.wizardDirectory, "web2-signing-accepted.json"));
  await assert.rejects(inspect());
});

test("even null journals, dangling links, orphan restarts or activation evidence prevent settlement", async (t) => {
  const { inputs, draft, dir, root, put, activation } = await populatedHost(t);
  const inspect = () => inspectWeb2RenewalHost(inputs, draft);
  for (const file of [
    ...[
      "upgrade-journal",
      "restore-journal",
      "upgrade-staged",
      "upgrade-completed",
      "upgrade",
      "original-native",
      "publishing-activation-restart",
      "publishing-activation-applied",
      "private-practice-activation-restart",
    ].map((n) => join(dir, "web2-" + n + ".json")),
    join(inputs.wizardDirectory, "web2-activation-sidecar.json"),
    join(root, "maintenance-guard.json"),
    join(root, "web2-private-practice-activation.json"),
  ]) {
    await put(file, null);
    await assert.rejects(inspect(), { code: "web2_renewal_host_unsettled" });
    await unlink(file);
  }
  const restart = join(dir, "web2-publishing-activation-restart.json");
  await symlink("missing", restart);
  await assert.rejects(inspect(), { code: "web2_renewal_host_unsettled" });
  await unlink(restart);
  await inspect();
  await put(activation, null);
  await assert.rejects(inspect());
  await unlink(activation);
  await assert.rejects(inspect());
});

test("the half of a record that a power cut left is removed, and nothing that only looks like it", async (t) => {
  const { inputs, draft, dir, root, put } = await populatedHost(t);
  const inspect = () => inspectWeb2RenewalHost(inputs, draft);
  const unsettled = { code: "web2_renewal_host_unsettled" };
  const tail = ".tmp-" + "a1".repeat(12);
  const own = [
    join(dir, "web2-restore-journal.json" + tail), join(dir, "web2-restore-completed.json" + tail),
    join(dir, "web2-upgrade-journal.json" + tail), join(root, "maintenance-guard.json" + tail),
  ];
  for (const path of own) {
    await put(path, null);
    await assert.rejects(inspect(), unsettled);
    await removeUnfinishedUpgradeRecords(dir, root);
    await inspect();
  }
  const [path] = own as [string];
  const foreign: [string, () => Promise<unknown>][] = [
    [path, () => symlink("missing", path)],
    [path, async () => { await put(path, null); await chmod(path, 0o644); }],
    [join(dir, "web2-restore-journal.json"), () => put(join(dir, "web2-restore-journal.json"), null)],
    [join(dir, "web2-restore-journal.json.tmp-mine"), () => put(join(dir, "web2-restore-journal.json.tmp-mine"), null)],
  ];
  // Only root can give a file away, as in the root shards.
  if (process.getuid!() === 0) foreign.push([path, async () => { await put(path, null); await chown(path, 1, 1); }]);
  for (const [path, make] of foreign) {
    await make();
    await removeUnfinishedUpgradeRecords(dir, root);
    await lstat(path);
    await assert.rejects(inspect(), unsettled);
    await unlink(path);
  }
  await inspect();
});

test("reject signed contradictory blocks and incomplete runtime records", async (t) => {
  const { inputs, draft, put } = await populatedHost(t, { safeBlock: "50" });
  await assert.rejects(inspectWeb2RenewalHost(inputs, draft));
  const valid = await populatedHost(t);
  for (const name of ["start-intent", "binding-intent", "bound-runtime"]) {
    const path = join(valid.dir, "web2-" + name + ".json");
    const saved = JSON.parse(await readFile(path, "utf8"));
    await put(path, null);
    await assert.rejects(inspectWeb2RenewalHost(valid.inputs, valid.draft));
    await put(path, saved);
  }
  await inspectWeb2RenewalHost(valid.inputs, valid.draft);
});

test("a later admission can extend this same running plan without changing the original policy", async (t) => {
  const { inputs, draft, admission, f, clock, identity, launch, put } =
    await populatedHost(t);
  const inspect = () => inspectWeb2RenewalHost(inputs, draft);
  const original = await inspect();
  const updated = {
    ...admission.body,
    issuedAt: clock.now * 1000,
    expiresAt: admission.body.expiresAt + 60000,
  };
  const set = (
    body: Omit<typeof updated, "revokedPlanIds"> & { revokedPlanIds: string[] },
  ) => put(launch.currentAdmissionFile, f.host.sign(body));
  await set(updated);
  assert.deepEqual(await inspect(), original);
  for (const override of [
    { generation: 2 },
    { issuedAt: admission.body.issuedAt - 1 },
    { expiresAt: admission.body.expiresAt - 1 },
    { issuedAt: updated.issuedAt + 1 },
    { hostFingerprint: "9".repeat(64) },
    { targetDigest: "8".repeat(64) },
    { revokedPlanIds: [identity.planId] },
  ]) {
    await set({ ...updated, ...override });
    await assert.rejects(inspect());
  }
  await set(updated);
  assert.deepEqual(await inspect(), original);
  clock.now = admission.body.expiresAt / 1000;
  await assert.rejects(inspect(), { code: "web2_renewal_host_unsettled" });
});
