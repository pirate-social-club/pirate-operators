import assert from "node:assert/strict";
import { unlink, symlink, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { recordedLifetime } from "../deploy/linux/container-lifetime.ts";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import {
  inspectInstalledWeb2RenewalHost,
  inspectWeb2RenewalHost,
} from "../deploy/linux/web2-renewal-host.ts";
import { activatedHost } from "./fixtures/web2-renewal-observation.ts";
import { populatedHost } from "./fixtures/web2-renewal-host.ts";
import { h } from "./fixtures/web2-directory.ts";

test("applied receipt never replaces live instance identity for every signed resource", async (t) => {
  const { inputs, draft, observation, controller, applied, put, file } =
    await activatedHost(t);
  const inspect = (view: unknown) =>
    inspectInstalledWeb2RenewalHost(inputs, draft, {
      inspect: async () => view as typeof observation,
    });
  const { resources } = observation;
  const [app, jobs] = resources;
  const changed = (state: object) => ({
    ...jobs,
    actual: { ...jobs.actual, State: { ...jobs.actual.State, ...state } },
  });
  const settled = await inspect(observation);
  const later = { ...observation, resources: [app, changed({
    StartedAt: "2026-12-10T12:00:01.000000002Z",
  })] };
  assert.deepEqual(await inspect(later), settled);
  await put(file, { ...applied, privatePracticeActivationDigest: "a".repeat(64) });
  await assert.rejects(inspect(later));
  for (const broken of ["not-json\n", "null\n", "[]\n"]) {
    await writeFile(file, broken, { mode: 0o600 });
    await assert.rejects(inspect(later), { code: "web2_renewal_host_unsettled" });
  }
  await put(file, applied);
  assert.equal(recordedLifetime([], []), null);
  const c = (startedAt: string) => [{ key: "app", id: "a".repeat(64), startedAt }];
  assert.equal(recordedLifetime(c("2026-12-10T12:00:00.099999999Z"), c("2026-12-10T12:00:00.1Z")), "earlier");
  assert.equal(recordedLifetime(c("2026-12-10T12:00:00.1Z"), c("2026-12-10T12:00:00.100000001Z")), "earlier");
  assert.equal(recordedLifetime(c("2026-12-10T14:00:00+02:00"), c("2026-12-10T12:00:00Z")), "same");
  for (const bad of ["2026-02-29T12:00:00Z", "2026-12-10T24:00:00Z", "2026-12-10T12:00:00+24:00", "2026-12-10T12:00:00Z\n"]) {
    assert.equal(recordedLifetime(c(bad), c("2026-12-10T12:00:01Z")), null);
  }
  for (const rows of [
    [],
    [app],
    [app, app],
    [app, jobs, jobs],
    [app, { ...jobs, spec: { ...jobs.spec, name: "other" } }],
    [app, { ...jobs, actual: null }],
    [app, { ...jobs, actual: { ...jobs.actual, Id: "c".repeat(64) } }],
    ...[
      { Running: false },
      { Dead: true },
      { Restarting: true },
      { Paused: true },
      { Status: "exited" },
      { StartedAt: "" },
      { StartedAt: "2026-12-10T12:00:01Z" },
      { StartedAt: "unreadable" },
    ].map((state) => [app, changed(state)]),
  ]) {
    await assert.rejects(inspect({ ...observation, resources: rows }));
  }
  await assert.rejects(inspect({ ...observation, fingerprint: "foreign" }));
  await assert.rejects(
    inspectInstalledWeb2RenewalHost(inputs, draft, {
      inspect: async () => {
        throw Error("inspection unavailable");
      },
    }),
    /inspection unavailable/,
  );
  await assert.rejects(inspectWeb2RenewalHost(inputs, draft));
  const embedded = await populatedHost(t);
  await assert.rejects(
    inspectInstalledWeb2RenewalHost(
      embedded.inputs,
      embedded.draft,
      controller,
    ),
  );
});

test("the activation is signed for the original draft and exact installed profile", async (t) => {
  const {
    inputs,
    draft,
    controller,
    body,
    f,
    activation,
    file,
    applied,
    put,
    dir,
  } = await activatedHost(t);
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(inputs, draft, controller);
  assert.notEqual(body.draftDigest, hashJson(draft));
  for (const patch of [
    { draftDigest: hashJson(draft) },
    { managedProfileHash: h("c") },
    { managedProfileGeneration: 2 },
    { generation: 2 },
    { attachmentDigest: h("d") },
  ]) {
    const changed = { ...body, ...patch };
    await put(activation, f.host.sign(changed));
    await put(file, { ...applied, activationDigest: canonicalDigest(changed) });
    await assert.rejects(inspect());
  }
  await put(file, applied);
  await put(activation, f.service.sign(body));
  await assert.rejects(inspect());
  await put(activation, f.host.sign(body));
  await inspect();
  for (const patch of [
    { planDigest: "f".repeat(64) },
    { planId: "other" },
    { activationDigest: "a".repeat(64) },
    { containers: [] },
    { containers: [applied.containers[0], applied.containers[0]] },
    { extra: true },
  ]) {
    await put(file, { ...applied, ...patch });
    await assert.rejects(inspect());
  }
  await unlink(file);
  await assert.rejects(inspect());
  await put(file, applied);
  const restart = join(dir, "web2-publishing-activation-restart.json");
  await symlink("missing", restart);
  await assert.rejects(inspect());
  await unlink(restart);
  await inspect();
  await unlink(join(dir, "web2-start-intent.json"));
  await assert.rejects(inspect());
});

test("the Wizard keeps both drafts, original null summary and authenticated registrar bytes", async (t) => {
  const { inputs, draft, controller, put, wizard, original } =
    await activatedHost(t);
  const path = join(inputs.wizardDirectory, "web2-wizard-original.json");
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(inputs, draft, controller);
  await inspect();
  await assert.rejects(
    inspectInstalledWeb2RenewalHost(inputs, original.body.draft, controller),
  );
  const transactionHash = draft.enrollment.operations[0].transactionHash;
  for (const patch of [
    { installDraft: draft },
    { enrollment: original.body.draft.enrollment },
    { pending: "install" },
    {
      installPlan: {
        ...wizard.installPlan,
        summary: {
          ...wizard.installPlan.summary,
          registrationTransaction: transactionHash,
        },
      },
    },
  ]) {
    await put(path, { ...wizard, ...patch });
    await assert.rejects(inspect());
  }
  await put(path, wizard);
  const wrong = structuredClone(draft);
  wrong.enrollment.operations[0].transactionHash = h("9");
  wrong.enrollment.operations[0].receipt = {
    ...(wrong.enrollment.operations[0].receipt as object),
    transactionHash: h("9"),
  };
  await put(path, { ...wizard, enrollment: wrong.enrollment });
  await assert.rejects(
    inspectInstalledWeb2RenewalHost(inputs, wrong, controller),
  );
  for (const options of [{ wrongSigner: true }, { safeBlock: "52" }]) {
    const other = await activatedHost(t, options);
    await assert.rejects(
      inspectInstalledWeb2RenewalHost(
        other.inputs,
        other.draft,
        other.controller,
      ),
    );
  }
});

test("lease loss, a restart or record drift during runtime inspection prevents settlement", async (t) => {
  const {
    inputs,
    draft,
    controller,
    control,
    file,
    activation,
    dir,
    put,
    applied,
    body,
    f,
    clock,
  } = await activatedHost(t);
  const inspect = (effect: () => Promise<unknown>) =>
    inspectInstalledWeb2RenewalHost(inputs, draft, {
      inspect: async (signal) => {
        const view = await controller.inspect(signal);
        await effect();
        return view;
      },
    });
  await assert.rejects(inspect(() => put(file, null)));
  await put(file, applied);
  await assert.rejects(inspect(() => put(activation, null)));
  await put(activation, f.host.sign(body));
  const restart = join(dir, "web2-publishing-activation-restart.json");
  await assert.rejects(inspect(() => put(restart, null)));
  await unlink(restart);
  await assert.rejects(
    inspect(async () => {
      clock.now += 100;
    }),
  );
  clock.now -= 100;
  await inspect(async () => {});
  await assert.rejects(
    inspect(() => control.closeControl()),
    /web2_service_control_closed/,
  );
});

test("refuse staging files, extra bindings and ambiguous activation or receipt bytes", async (t) => {
  const { inputs, draft, controller, activation, file, dir } =
    await activatedHost(t);
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(inputs, draft, controller);
  for (const path of [
    activation + ".tmp-1",
    file + ".tmp-2",
    join(dir, "web2-publishing-activation.json"),
    join(dir, ".web2-staged.tmp"),
  ]) {
    await symlink("missing", path);
    await assert.rejects(inspect());
    await unlink(path);
  }
  await inspect();
  for (const path of [file, activation]) {
    const saved = await readFile(path, "utf8");
    await writeFile(path, '{"schema":"contradiction",' + saved.slice(1));
    await assert.rejects(inspect());
    await writeFile(path, saved);
  }
  const ambiguous = await activatedHost(t, { prebound: true });
  await assert.rejects(
    inspectInstalledWeb2RenewalHost(
      ambiguous.inputs,
      ambiguous.draft,
      ambiguous.controller,
    ),
  );
});

test("rotation of the managed profile retains eligibility only with matching signed activation and application", async (t) => {
  const {
    inputs,
    draft,
    activation,
    body,
    applied,
    file,
    controller,
    put,
    f,
    admission,
    launch,
    clock,
  } = await activatedHost(t);
  const inspect = () =>
    inspectInstalledWeb2RenewalHost(inputs, draft, controller);
  const original = await inspect();
  await put(
    launch.currentAdmissionFile,
    f.host.sign({
      ...admission.body,
      issuedAt: clock.now * 1000,
      expiresAt: admission.body.expiresAt + 30000,
    }),
  );
  assert.deepEqual(await inspect(), original);
  const rotation = { managedProfileHash: h("c"), managedProfileGeneration: 2 };
  const current = { ...body, ...rotation };
  const digest = canonicalDigest(current);
  const previous = inputs.previous;
  inputs.previous = f.host.sign({ ...previous.body, ...rotation });
  await assert.rejects(inspect());
  await put(activation, f.host.sign(current));
  await assert.rejects(inspect());
  await put(file, { ...applied, activationDigest: digest });
  assert.deepEqual(await inspect(), { ...original, activationDigest: digest });
  inputs.previous = f.host.sign({
    ...previous.body,
    ...rotation,
    managedProfileGeneration: 3,
  });
  await assert.rejects(inspect());
});
