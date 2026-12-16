import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hexToBytes, type Hex } from "viem";
import { createWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
// Fail closed on a pending host operation, a changed container, stale owner
// consent and a lost reply. The external registry and controller are fixtures.
import { createLinuxPublishingRenewal } from "../deploy/linux/web2-publishing-renewal.ts";
import {
  canonicalDigest,
  verifyRecord,
} from "../deploy/linux/installed-records.ts";
import {
  stageRenewalActivation,
  replaceRenewalActivation,
} from "../deploy/linux/web2-renewal-promotion.ts";
import { reviewInstalledRenewal } from "../deploy/linux/web2-renewal-activation.ts";
import { web2PublishingActivationBody } from "../packages/community/web2-publishing-activation.ts";
import { verifyOwnerTypedAuthorization } from "../packages/community/owner-authorization-verifier.ts";
import { offlineService } from "./fixtures/web2-renewal-service.ts";
import { canonical } from "../packages/community/common.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile, rm, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { createWeb2PublishingSetup } from "../apps/community-wizard/server/web2-publishing-setup.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import {
  ManagedPublishingJournal,
  provisionManagedPublishingInputs,
  selectionFor,
} from "../packages/release/managed-publishing-admission.ts";
import {
  inspectInstalledWeb2RenewalHost,
  inspectWeb2RenewalHost,
} from "../deploy/linux/web2-renewal-host.ts";
import { populatedHost } from "./fixtures/web2-renewal-host.ts";
import {
  activatedHost,
  activatedPractice,
} from "./fixtures/web2-renewal-observation.ts";

function syncSafeClock(
  clock: { now: number },
  directoryState: { safeTimestamp: bigint },
  current: number,
) {
  clock.now = current;
  directoryState.safeTimestamp = BigInt(current);
  return current;
}

for (const variant of ["installed", "embedded", "practice", "stopped"] as const)
  test(
    variant +
      " retained signed host, expired A, active B, service reply loss and durable recovery",
    async (t) => {
      const admission = await offlineService();
      const disposable = generatePrivateKey();
      const installed =
        variant !== "embedded"
          ? await activatedHost(t, {
              practice: variant === "practice" || variant === "stopped",
              foreground:
                variant === "practice" &&
                !!process.env.PAIRED_TEST_MACHINE_ID_FILE,
              beforeExpiry: true,
              publisher: privateKeyToAccount(
                disposable,
              ).address.toLowerCase() as Hex,
            })
          : undefined;
      const setup =
        installed ?? (await populatedHost(t, { beforeExpiry: true }));
      const { inputs, draft, f, root, attachment, clock, A } = setup;
      const practice =
        installed && (variant === "practice" || variant === "stopped")
          ? await activatedPractice(installed)
          : null;
      if (practice && installed) {
        await installed.put(practice.ppFile, practice.signed);
        await installed.put(practice.approval, practice.confirmed);
        await installed.put(practice.receipt, practice.practice);
      }
      let change: "missing" | "wrong" | "config" | "drift" | undefined;
      let resolutions = 0;
      const revision = practice
        ? {
            resolvePrivatePracticeRevision: async () => ({
              learningContract: practice.pp.learningRecords,
              configurationRevision: 2,
              ...(change === "missing"
                ? {}
                : {
                    activation: {
                      digest:
                        change === "wrong" ||
                        (change === "drift" && ++resolutions > 1)
                          ? "9".repeat(64)
                          : practice.ppDigest,
                      configurationSha256:
                        change === "config"
                          ? (("0x" + "a".repeat(64)) as Hex)
                          : practice.pp.configurationSha256,
                    },
                  }),
            }),
          }
        : {};
      const readHost = (value: typeof inputs) =>
        installed
          ? inspectInstalledWeb2RenewalHost(value, draft, installed.controller)
          : inspectWeb2RenewalHost(value, draft);

      const { service, scope } = f;
      const cut = attachment.selection.grant.expiresAt;
      const B = f.config("second", cut, cut + 3600);
      const now = () => Math.floor(Date.now() / 1000);
      const syncClock = () => syncSafeClock(clock, f.directoryState, now());
      syncClock();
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
            new URL("../" + path + ".sql", import.meta.url),
            "utf8",
          ),
        );

      const store = db as unknown as D1Database;
      const first = new ManagedPublishingJournal(store, A);
      await provisionManagedPublishingInputs(store, A, service.trust, now());
      const a = A.registrations[0].body,
        r = B.registrations[0].body;
      assert.deepEqual(await first.prepare(a), attachment.selection);
      await first.beginAttach(a, attachment.selection.selectionDigest);
      await first.finishAttach(a, attachment.selection.selectionDigest, now());
      const successor = f.installed(B);
      const files = {
        previous: inputs.previous,
        successor: installed
          ? f.host.sign({
              ...successor.body,
              managedProfileHash: "0x" + "c".repeat(64),
              managedProfileGeneration: 2,
            })
          : successor,
      };
      const prev = join(root, "installed-A.json"),
        next =
          setup.foreground || variant === "stopped"
            ? prev + ".renewal"
            : join(root, "proposed-B.json");
      await writeFile(prev, canonical(files.previous), {
        mode: 0o600,
        flag: "wx",
      });
      await writeFile(next, canonical(files.successor), {
        mode: 0o600,
        flag: "wx",
      });
      const names = await readdir(inputs.wizardDirectory);
      const original = () =>
        Promise.all(
          names.map((x) => readFile(join(inputs.wizardDirectory, x))),
        );
      const snapshot = await original();
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, 1000 * cut + 180 - Date.now())),
      );
      syncClock();
      assert(clock.now >= cut);
      await provisionManagedPublishingInputs(store, B, service.trust, now());
      const budgets = () =>
        db.prepare("SELECT * FROM spending_budgets ORDER BY rowid").all();
      const before = await budgets();
      const firstHost = await readHost(inputs);
      let prepares = 0,
        attempts = 0,
        committed = 0,
        reads = 0;
      const denied = async (): Promise<never> =>
        assert.fail("unexpected activation or delegation");
      const open = (
        appliedDigest?: string,
        cutoverDigest?: string,
        staged = false,
      ) => {
        syncClock();
        return createWeb2PublishingSetup(inputs.wizardDirectory, {
          hostInstallationId: inputs.lease.installationId,
          now,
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
            ...revision,
            authenticateEnrollment: async (value) =>
              assert.deepEqual(value, draft),
            grants: { prepare: denied, attach: denied, reconcile: denied },
            activate: denied,
            renewal: createLinuxPublishingRenewal({
              host: { ...inputs, now: () => Date.now() },
              source: installed
                ? appliedDigest
                  ? {
                      kind: staged ? "staged" : "applied",
                      controller: installed.controller,
                      proposalDigest: appliedDigest,
                      cutoverDigest,
                    }
                  : { kind: "installed", controller: installed.controller }
                : { kind: "embedded" },
              previousPath: prev,
              successorPath: next,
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
                const write = req.url.endsWith("/prepare");
                const attaching = req.url.endsWith("/renewal-attach");
                assert(
                  write ||
                    attaching ||
                    req.url.endsWith("/renewal") ||
                    req.url.endsWith("/renewal-attachment"),
                );
                if (attaching) {
                  attempts++;
                  if (!installed && attempts === 1)
                    throw Error("interruption before dispatch");
                }
                const response = await admission({
                  DB: store,
                  MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(B),
                  SERVICE_CONFIGURATION_TRUST_JSON: canonical(service.trust),
                }).fetch(req);
                assert.equal(response.status, 200);
                if (attaching) {
                  committed++;
                  if (installed) throw Error("lost confirmation after commit");
                  return response;
                }
                if (write) {
                  prepares++;
                  throw Error("reply lost");
                }
                reads++;
                return response;
              },
            }),
          },
        });
      };
      const roles = { ownerWallet: scope.ownerWallet, rolesReviewed: true };
      const view = await open();
      await writeFile(next, canonical(files.previous));
      await assert.rejects(view.act("publishing-renewal-review", roles, draft));
      assert.equal(reads, 0);
      await writeFile(next, canonical(files.successor));
      if (practice) {
        for (const kind of ["missing", "wrong", "config", "drift"] as const) {
          change = kind;
          await assert.rejects(
            view.act("publishing-renewal-review", roles, draft),
            { code: "web2_renewal_practice_changed" },
          );
          assert.equal(prepares, 0);
        }
        change = undefined;
      }
      await view.act("publishing-renewal-review", roles, draft);
      const review = view.snapshot()!.renewal!;
      assert.equal(review.state, "review");
      assert.equal(
        review.selection.selectionDigest,
        selectionFor(r).selectionDigest,
      );
      const confirm = {
        ...roles,
        reviewDigest: review.reviewDigest,
        reviewed: true,
      };
      const prepare = "publishing-renewal-prepare";
      const stop = join(root, "web2-upgrade.json");
      await writeFile(stop, "null", { flag: "wx", mode: 0o600 });
      await assert.rejects(view.act(prepare, confirm, draft));
      assert.equal(prepares, 0);
      await rm(stop);
      await assert.rejects(
        view.act(prepare, confirm, draft),
        /managed_service_transport_unknown/,
      );
      assert.equal(prepares, 1);
      const nextView = await open();
      assert.equal(nextView.snapshot()?.renewal?.state, "preparing");
      await nextView.act(prepare, confirm, draft);
      const reopened = await open();
      assert.equal(reopened.snapshot()?.renewal?.state, "pending");
      await reopened.act(prepare, confirm, draft);
      const ask = {
        ...roles,
        reviewDigest: review.reviewDigest,
        selectionDigest: review.selection.selectionDigest,
      };
      const request = "publishing-renewal-request",
        authorize = "publishing-renewal-authorize";
      const offered = await reopened.act(request, ask, draft);
      assert(offered && "typedData" in offered && !offered.authorized);
      const body = {
        ...ask,
        reviewed: true,
        requestDigest: offered.requestDigest,
      };
      await assert.rejects(
        reopened.act(
          authorize,
          { ...body, signature: attachment.authorization.signature },
          draft,
        ),
      );
      const approval = {
        ...body,
        signature: await f.controller.signTypedData(offered.typedData),
      };
      if (installed) {
        const tracking = installed.observation.resources[0].actual.State;
        const start = tracking.StartedAt;
        tracking.StartedAt = "2026-12-10T12:00:00Z";
        await assert.rejects(reopened.act(authorize, approval, draft));
        tracking.StartedAt = start;
      }
      const originalAck = await reopened.act(authorize, approval, draft);
      assert(
        originalAck && "authorized" in originalAck && originalAck.authorized,
      );
      const cold = await open();
      assert.equal(cold.snapshot()?.renewal?.authorized, true);
      assert.deepEqual(await cold.act(authorize, approval, draft), originalAck);
      const persisted = await cold.act(request, ask, draft);
      assert(
        persisted &&
          "authorized" in persisted &&
          persisted.authorized &&
          !("typedData" in persisted),
      );
      assert.equal(
        cold.snapshot()?.selection.selectionDigest,
        attachment.selection.selectionDigest,
      );
      assert.deepEqual(firstHost, await readHost(inputs));
      assert.equal(prepares, 1);
      assert.deepEqual(await original(), snapshot);
      assert.deepEqual(await budgets(), before);
      assert.equal(
        (await db.prepare("SELECT * FROM spending_reservations").all()).results
          .length,
        0,
      );
      assert.equal(
        (await first.observation(a, attachment.selection.selectionDigest))
          .state,
        "attached",
      );
      assert.equal(
        (
          await new ManagedPublishingJournal(store, B).observation(
            r,
            selectionFor(r).selectionDigest,
          )
        ).state,
        "absent",
      );
      const reviewHost = (reader: typeof cold, time = Date.now()) => {
        syncClock();
        return reviewInstalledRenewal(
          { ...inputs, now: () => time },
          reader,
          draft,
        );
      };
      await assert.rejects(reviewHost(cold));
      const attach = "publishing-renewal-attach",
        reconcile = "publishing-renewal-reconcile";
      const binding = { ...ask, requestDigest: persisted.requestDigest };
      await assert.rejects(
        cold.act(attach, { ...body, reviewed: false }, draft),
      );
      assert.equal(attempts, 0);
      await assert.rejects(
        cold.act(attach, body, draft),
        /managed_service_transport_unknown/,
      );
      assert.equal(attempts, 1);
      const resumed = await open();
      const fence = resumed.snapshot()?.renewal;
      assert.equal(fence?.state, "attaching");
      assert.equal(fence?.requestDigest, body.requestDigest);
      await assert.rejects(resumed.act(attach, body, draft));
      const recovered = await resumed.act(reconcile, binding, draft);
      assert.equal(attempts, 1);
      if (!installed) {
        assert.equal(committed, 0);
        assert(recovered && "retryDigest" in recovered);
        await resumed.act(
          attach,
          { ...body, retryDigest: recovered.retryDigest },
          draft,
        );
      }
      assert.equal(resumed.snapshot()?.renewal?.state, "attached");
      const last = await open();
      await last.act(reconcile, binding, draft);
      await assert.rejects(last.act(attach, body, draft));
      assert.equal(last.snapshot()?.renewal?.state, "attached");
      assert.equal(
        last.snapshot()?.selection.selectionDigest,
        attachment.selection.selectionDigest,
      );
      assert.equal(attempts, installed ? 1 : 2);
      assert.equal(committed, 1);
      assert.equal(prepares, 1);
      assert.equal(
        (await first.observation(a, attachment.selection.selectionDigest))
          .state,
        "attached",
      );
      assert.equal(
        (
          await new ManagedPublishingJournal(store, B).observation(
            r,
            selectionFor(r).selectionDigest,
          )
        ).state,
        "attached",
      );
      assert.deepEqual(firstHost, await readHost(inputs));
      assert.deepEqual(await original(), snapshot);
      assert.deepEqual(await budgets(), before);
      assert.equal(
        (await db.prepare("SELECT * FROM spending_reservations").all()).results
          .length,
        0,
      );
      if (installed) {
        const before = await readFile(installed.activation);
        const selected = await reviewHost(last);
        assert.equal(
          selected.previousActivationDigest,
          installed.activationDigest,
        );
        assert.equal(selected.reviewDigest, review.reviewDigest);
        assert.equal(
          selected.privatePracticeActivationDigest,
          practice?.ppDigest,
        );
        assert.equal(
          selected.body.attachment.selection.selectionDigest,
          binding.selectionDigest,
        );
        assert.equal(
          selected.body.attachment.authorization.signature,
          approval.signature,
        );
        assert.deepEqual(
          web2PublishingActivationBody(selected.body, installed.original.body),
          selected.body,
        );
        assert.notDeepEqual(selected.body.attachment, attachment);
        await assert.rejects(
          reviewHost(last, inputs.policy.body.expiresAt - 1000),
          /web2_host_admission_buffer_insufficient/,
        );
        await writeFile(next, canonical(files.previous));
        await assert.rejects(reviewHost(last));
        await writeFile(next, canonical(files.successor));
        const held = join(root, "web2-upgrade.json");
        await writeFile(held, "null", { mode: 0o600, flag: "wx" });
        await assert.rejects(reviewHost(last));
        await rm(held);
        assert.deepEqual(await reviewHost(await open()), selected);
        assert.deepEqual(await readFile(installed.activation), before);
        // Preparing the file does not replace a live activation. The same
        // signed bytes must survive an interrupted promotion and a cold open.
        const approvalDigest = canonicalDigest(selected);
        const proposal = { reviewed: true, proposalDigest: approvalDigest };
        const fence = join(installed.dir, "web2-renewal-promotion.json");
        let signatures = 0;
        const sign = async (b: typeof selected.body) => {
          signatures++;
          return f.host.sign(b);
        };
        if (variant === "stopped") {
          assert(practice);
          const { completeStoppedRenewal } = await import(
            "../deploy/linux/web2-renewal-stopped.ts"
          );
          const lock = join(installed.dir, "web2-renewal-cutover.json");
          const counts = async () => canonical(await budgets());
          const initial = await counts();
          let blocked = false,
            restarts = 0,
            attempts = 0;
          let failure = async () => false;
          const lease = {
            installationId: inputs.lease.installationId,
            async assertHeld() {
              await inputs.lease.assertHeld();
              if (await failure()) throw Error("interrupted");
            },
          };
          const invoke = async (approval = proposal) => {
            const previous =
              await readPrivateJSON<typeof inputs.previous>(prev);
            return completeStoppedRenewal(
              {
                host: { ...inputs, lease, previous, now: () => Date.now() },
                controller: installed.controller,
                draft,
                previousPath: prev,
                successorPath: next,
                proposalDigest: approvalDigest,
              },
              approval,
              {
                async sign(body) {
                  const { signRenewal } = await import(
                    "./fixtures/web2-renewal-signer.ts"
                  );
                  signatures++;
                  return signRenewal(installed, body);
                },
                async reader(phase, cutover) {
                  if (blocked) throw Error("offline");
                  return open(
                    phase !== "original" ? approvalDigest : undefined,
                    cutover,
                    phase === "staged",
                  );
                },
                async activatePublishing(selection, digest) {
                  attempts++;
                  assert.equal(digest, canonicalDigest(selected.body));
                  assert.deepEqual(selection, {
                    planId: installed.identity.planId,
                    planDigest: installed.identity.planDigest,
                  });
                  const active = JSON.parse(
                    await readFile(installed.activation, "utf8"),
                  );
                  assert.deepEqual(
                    verifyRecord(active, inputs.trust),
                    selected.body,
                  );
                  if (!restarts) {
                    restarts++;
                    const containers = installed.observation.resources.map(
                      ({ spec, actual }) => {
                        actual.State.StartedAt =
                          "2026-12-13T01:00:00.000000000Z";
                        return {
                          key: spec.key,
                          id: actual.Id,
                          startedAt: actual.State.StartedAt,
                        };
                      },
                    );
                    await installed.put(installed.file, {
                      ...installed.applied,
                      activationDigest: digest,
                      privatePracticeActivationDigest: practice.ppDigest,
                      containers,
                    });
                    throw Error("restart acknowledgement lost");
                  }
                  return {
                    ...selection,
                    installationId: lease.installationId,
                    state: "running",
                  };
                },
              },
            );
          };
          await assert.rejects(invoke({ ...proposal, reviewed: false }));
          await assert.rejects(
            invoke({ ...proposal, proposalDigest: "0".repeat(64) }),
          );
          assert.equal(signatures, 0);
          assert.deepEqual(await readFile(installed.activation), before);
          // Simulate process loss between the activation rename and installer
          // entry. The old containers must not be stopped for a revoked grant.
          failure = async () =>
            !(await readFile(installed.activation)).equals(before);
          await assert.rejects(invoke(), /interrupted/);
          failure = async () => false;
          await installed.reopenControl();
          assert.equal(attempts, 0);
          const registrationState = (state: string) =>
            db
              .prepare(
                "UPDATE managed_publishing_registrations SET state=? WHERE admission_reference=?",
              )
              .bind(state, r.admissionReference)
              .run();
          await registrationState("revoked");
          await assert.rejects(invoke());
          assert.equal(attempts, 0);
          await registrationState("active");
          blocked = true;
          await assert.rejects(invoke(), /offline/);
          blocked = false;
          assert.equal(attempts, 0);
          await assert.rejects(invoke(), /restart acknowledgement lost/);
          assert.equal(signatures, 1);
          assert.deepEqual(await original(), snapshot);
          await writeFile(next, canonical(files.previous));
          await assert.rejects(invoke());
          assert.equal(attempts, 1);
          await writeFile(next, canonical(files.successor));
          failure = async () => !!(await stat(lock).catch(() => null));
          await assert.rejects(invoke(), /interrupted/);
          failure = async () => false;
          const marker = await readFile(lock);
          assert.equal(attempts, 2);
          blocked = true;
          await assert.rejects(invoke(), /offline/);
          assert.deepEqual(await readFile(lock), marker);
          assert.equal(await readFile(prev, "utf8"), canonical(files.previous));
          blocked = false;
          failure = async () =>
            (await readFile(prev, "utf8")) === canonical(files.successor);
          await assert.rejects(invoke(), /interrupted/);
          await installed.reopenControl();
          blocked = true;
          failure = async () => false;
          const checks = reads;
          const result = await invoke();
          assert.equal(result.activationDigest, canonicalDigest(selected.body));
          assert.equal(reads, checks);
          assert.equal(signatures, 1);
          assert.equal(restarts, 1);
          assert.equal(attempts, 2);
          assert.equal(await counts(), initial);
          assert.equal(committed, 1);
          await assert.rejects(stat(lock), { code: "ENOENT" });
          assert.equal(
            (await readHost({ ...inputs, previous: files.successor }))
              .activationDigest,
            result.activationDigest,
          );
          t.diagnostic(
            JSON.stringify({
              signatures,
              attempts,
              restarts,
              committed,
              readsAfterCommit: reads - checks,
            }),
          );
          return;
        }
        const stage = (client: typeof last, approve = proposal, issue = sign) =>
          stageRenewalActivation(inputs, client, draft, approve, issue);
        const swap = (client: typeof last, digest = approvalDigest) =>
          replaceRenewalActivation(inputs, client, draft, digest);
        await assert.rejects(stage(last, { ...proposal, reviewed: false }));
        await assert.rejects(
          stage(last, { ...proposal, proposalDigest: "0".repeat(64) }),
        );
        assert.equal(signatures, 0);
        await assert.rejects(
          stage(last, proposal, async () =>
            f.host.sign(
              web2PublishingActivationBody(
                installed.body,
                installed.original.body,
              ),
            ),
          ),
        );
        await assert.rejects(
          stage(last, proposal, async (b) => {
            await writeFile(held, "null", { mode: 0o600, flag: "wx" });
            return f.host.sign(b);
          }),
        );
        await rm(held);
        await assert.rejects(readFile(fence), { code: "ENOENT" });
        assert.deepEqual(await readFile(installed.activation), before);

        const retained = await stage(await open());
        assert.equal(retained, canonicalDigest(selected.body));
        const stagedBytes = await readFile(fence);
        const oldReceipt = await readFile(installed.file);
        assert.equal((await stat(fence)).mode & 0o777, 0o600);
        assert.equal(await stage(await open()), retained);
        assert.equal(signatures, 1);
        assert.deepEqual(await readFile(installed.activation), before);
        await assert.rejects(swap(await open(), "0".repeat(64)));
        await writeFile(fence, "null");
        await assert.rejects(swap(await open()));
        await writeFile(fence, stagedBytes);
        await writeFile(next, canonical(files.previous));
        await assert.rejects(swap(await open()));
        await writeFile(next, canonical(files.successor));
        assert.deepEqual(await readFile(installed.activation), before);

        assert.equal(selected.body.managedProfileGeneration, 2);
        assert.equal(
          selected.body.managedProfileHash,
          files.successor.body.managedProfileHash,
        );
        // A crash left an empty rename buffer. The durable approval and
        // activation are intact. Recovery must not consume the partial file.
        const interrupted = join(
          dirname(installed.activation),
          "web2-renewal-next-" + approvalDigest + ".json",
        );
        await writeFile(interrupted, "", { flag: "wx", mode: 0o600 });
        const replaced = await swap(await open());
        assert.equal((await stat(interrupted)).size, 0);
        assert.deepEqual(replaced, {
          activationDigest: retained,
          replaced: true,
        });
        const observed = await readFile(installed.activation);
        assert.deepEqual(
          verifyRecord(JSON.parse(observed.toString()), inputs.trust),
          selected.body,
        );
        assert.deepEqual(await swap(await open()), {
          activationDigest: retained,
          replaced: false,
        });
        assert.deepEqual(await readFile(installed.activation), observed);
        assert.deepEqual(await readFile(installed.file), oldReceipt);
        assert.deepEqual(await readFile(fence), stagedBytes);
        assert.equal(signatures, 1);
        // The applied receipt and the signing journal still describe A.
        await assert.rejects(readHost(inputs));
        // Observing the promoted file alone is insufficient. Compare the
        // applied receipt to the running containers before accepting B.
        const readCutover = async (digest = approvalDigest) =>
          (await open(digest)).confirmedRenewal(draft);
        await assert.rejects(readCutover());
        const stagedReview = async () =>
          (await open(approvalDigest, undefined, true)).confirmedRenewal(draft);
        await stagedReview();
        const state = installed.observation.resources[0].actual.State;
        const originalStart = state.StartedAt;
        state.StartedAt = "2026-12-12T12:00:00.000000001Z";
        await assert.rejects(stagedReview, { code: "web2_renewal_host_unsettled" });
        state.StartedAt = originalStart;
        const restarted = structuredClone(installed.applied);
        restarted.activationDigest = retained;
        for (const c of restarted.containers)
          c.startedAt = "2026-12-13T00:00:00.000000000Z";
        await installed.put(installed.file, restarted);
        await assert.rejects(readCutover());
        for (const r of installed.observation.resources)
          r.actual.State.StartedAt = restarted.containers[0].startedAt;
        if (practice) {
          await assert.rejects(readCutover());
          await installed.put(installed.file, {
            ...restarted,
            privatePracticeActivationDigest: practice.ppDigest,
          });
        }
        const restartIntent = join(
          installed.dir,
          "web2-publishing-activation-restart.json",
        );
        await installed.put(restartIntent, null);
        await assert.rejects(readCutover());
        await rm(restartIntent);
        await assert.rejects(readCutover("a".repeat(64)));
        await writeFile(next, canonical(files.previous));
        await assert.rejects(readCutover());
        await writeFile(next, canonical(files.successor));
        const accepted = await readCutover();
        assert.deepEqual(accepted.attachment, selected.body.attachment);
        assert.deepEqual(accepted.successor, files.successor);
        assert.equal(accepted.reviewDigest, selected.reviewDigest);
        assert.equal(await readFile(fence, "utf8"), stagedBytes.toString());
        await assert.rejects(readHost(inputs));
        const {
          reviewRenewalArchive,
          stageRenewalArchive,
          readRenewalArchive,
        } = await import("../deploy/linux/web2-renewal-archive.ts");
        const options = {
          host: inputs,
          controller: installed.controller,
          draft,
          proposalDigest: approvalDigest,
          previousPath: prev,
          successorPath: next,
        };
        const reader = await open(approvalDigest);
        const pin = await reviewRenewalArchive(options, reader);
        const archives = join(installed.dir, "renewal-archives");
        await assert.rejects(stat(archives), { code: "ENOENT" });
        await assert.rejects(
          stageRenewalArchive(options, reader, "a".repeat(64)),
        );
        await assert.rejects(stat(archives), { code: "ENOENT" });
        await stageRenewalArchive(options, reader, pin);
        await stageRenewalArchive(options, reader, pin);
        const archived = await readRenewalArchive(options, pin);
        const location = join(archives, pin);
        assert.equal((await stat(location)).mode & 0o777, 0o700);
        assert.equal(
          archived.previous["managed.json"],
          canonical(files.previous),
        );
        assert.equal(
          archived.successor["managed.json"],
          canonical(files.successor),
        );
        const oldNames = (await readdir(inputs.wizardDirectory)).filter((n) =>
          /^web2-(signing|renewal)-/.test(n),
        );
        for (const name of oldNames)
          assert.equal(
            archived.previous[name],
            await readFile(join(inputs.wizardDirectory, name), "utf8"),
          );
        assert.equal(Object.keys(archived.successor).length, 5);
        const archivedFile = join(
          location,
          "previous",
          "web2-signing-selection.json",
        );
        const initial = await readFile(archivedFile);
        await writeFile(archivedFile, "{}");
        await assert.rejects(readRenewalArchive(options, pin));
        await assert.rejects(stageRenewalArchive(options, reader, pin));
        await writeFile(archivedFile, initial);
        await assert.rejects(
          readRenewalArchive({ ...options, previousPath: next }, pin),
        );
        await assert.rejects(readRenewalArchive(options, "../"));
        assert.deepEqual(await readRenewalArchive(options, pin), archived);
        assert.equal(await readFile(prev, "utf8"), canonical(files.previous));
        assert.deepEqual(await readFile(fence), stagedBytes);
        await assert.rejects(
          readRenewalArchive(
            {
              ...options,
              host: {
                ...inputs,
                lease: {
                  installationId: "other-installation",
                  assertHeld: inputs.lease.assertHeld.bind(inputs.lease),
                },
              },
            },
            pin,
          ),
        );
        assert.deepEqual(await original(), snapshot);
        const { finishRenewalCutover } = await import(
          "../deploy/linux/web2-renewal-cutover.ts"
        );
        const lock = join(installed.dir, "web2-renewal-cutover.json");
        const exists = async (path: string) =>
          !!(await stat(path).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return null;
          }));
        const sidecar = join(
          inputs.wizardDirectory,
          "web2-signing-sidecar.json",
        );
        let failure: () => Promise<boolean> = async () => false;
        const lease = {
          installationId: inputs.lease.installationId,
          async assertHeld() {
            await inputs.lease.assertHeld();
            if (await failure()) throw Error("interrupted");
          },
        };
        const readActive = () => readPrivateJSON<typeof inputs.previous>(prev);
        let restartedOwner = false;
        const apply = async (fresh = false) => {
          const proof = fresh
            ? await open(approvalDigest, pin)
            : { confirmedRenewal: denied };
          return finishRenewalCutover(
            {
              ...options,
              host: {
                ...inputs,
                lease,
                previous: restartedOwner ? await readActive() : inputs.previous,
              },
            },
            proof,
            pin,
          );
        };
        // A foreground boot can discover only the exact durable fence.
        // It has no live reader, previous process or retained approval arguments.
        const { resumeCommittedRenewal } = await import(
          "../deploy/linux/web2-renewal-cutover.ts"
        );
        const boot = (candidate = next) => {
          const { previous: _old, ...host } = inputs;
          return resumeCommittedRenewal({
            host: { ...host, lease },
            controller: installed.controller,
            previousPath: prev,
            successorPath: candidate,
          });
        };
        assert.equal(await boot(), null);
        await assert.rejects(apply(), /unexpected activation/);
        assert.equal(await exists(lock), false);
        failure = () => exists(lock);
        await assert.rejects(apply(true), /interrupted/);
        assert.equal(await exists(lock), true);
        failure = async () => false;
        await assert.rejects(readCutover());
        const preCommitReads = reads;
        await assert.rejects(boot(), /web2_renewal_review_required/);
        assert.equal(reads, preCommitReads);
        await assert.rejects(apply(), /unexpected activation/);
        assert.deepEqual(await original(), snapshot);
        failure = async () =>
          (await readFile(prev, "utf8")) === archived.successor["managed.json"];
        await assert.rejects(apply(true), /interrupted/);
        assert.deepEqual(await original(), snapshot);
        const oldOwner = inputs.lease;
        await installed.reopenControl();
        restartedOwner = true;
        await assert.rejects(oldOwner.assertHeld());
        assert.deepEqual(await readActive(), files.successor);
        const oldBytes = await readFile(sidecar);
        failure = async () => false;
        const savedLock = await readFile(lock);
        await writeFile(lock, "null");
        await assert.rejects(boot());
        await writeFile(lock, Buffer.concat([savedLock, Buffer.from(" ")]));
        await assert.rejects(boot());
        await writeFile(lock, savedLock);
        await assert.rejects(boot(next + ".other"));
        assert.deepEqual(await readFile(sidecar), oldBytes);
        await writeFile(sidecar, "{}");
        await assert.rejects(boot());
        assert.equal(await readFile(sidecar, "utf8"), "{}");
        await writeFile(sidecar, oldBytes);
        const observedAt =
          installed.observation.resources[0].actual.State.StartedAt;
        installed.observation.resources[0].actual.State.StartedAt = "changed";
        await assert.rejects(boot());
        assert.deepEqual(await original(), snapshot);
        installed.observation.resources[0].actual.State.StartedAt = observedAt;
        const readCount = reads;
        if (setup.foreground) {
          const { resumePublishingBeforeBinding } = await import(
            "../deploy/linux/web2-renewal-boot.ts"
          );
          const {
            previous: _previous,
            runningRelease: _release,
            ...host
          } = inputs;
          const start = () => resumePublishingBeforeBinding(host, prev, pin);
          const actual = installed.observation.resources[0].actual.State;
          const startedAt = actual.StartedAt;
          actual.StartedAt = "drift";
          await setup.foreground.observe(installed.observation.resources);
          await assert.rejects(start(), {
            code: "web2_renewal_host_unsettled",
          });
          assert.deepEqual(await readFile(lock), savedLock);
          assert.deepEqual(await readFile(sidecar), oldBytes);
          actual.StartedAt = startedAt;
          await setup.foreground.observe(installed.observation.resources);
          const { openForegroundInstallation } = await import(
            "../deploy/linux/web2-service.ts"
          );
          const opened = await openForegroundInstallation(
            {
              binding: {
                policy: inputs.policy,
                bootstrap: inputs.bootstrap,
                trust: inputs.trust,
                lease: inputs.lease,
                chain: f.chain,
                now: inputs.now,
                publishing: {
                  directory: inputs.wizardDirectory,
                  grants: {
                    prepare: denied,
                    attach: denied,
                    reconcile: denied,
                  },
                  publisher: { selected: denied, signEnrollment: denied },
                },
                signRelease: denied,
                signApplicationRelease: denied,
                signAdmission: denied,
                signProfile: denied,
              },
              createWizard: denied,
              closeControl: () => installed.closeControl(),
              async resumeRenewalCutover(directory) {
                assert.equal(directory, inputs.wizardDirectory);
                await start();
              },
            },
            inputs.wizardDirectory,
          );
          await opened.shutdownService();
          t.diagnostic(
            JSON.stringify({
              foreground: true,
              inspections: await setup.foreground.verify(),
              managedReads: reads - readCount,
            }),
          );
        } else {
          for (const key of [
            "selection",
            "initialized",
            "accepted",
            "sidecar",
          ]) {
            const name = "web2-signing-" + key + ".json";
            failure = async () =>
              (await readFile(join(inputs.wizardDirectory, name), "utf8")) ===
              archived.successor[name];
            await assert.rejects(boot(), /interrupted/);
            assert.equal(await exists(lock), true);
            await assert.rejects(
              readHost({ ...inputs, previous: files.successor }),
            );
          }
          failure = async () =>
            !(await exists(
              join(inputs.wizardDirectory, "web2-renewal-intent.json"),
            ));
          await assert.rejects(boot(), /interrupted/);
          failure = async () => !(await exists(fence));
          await assert.rejects(boot(), /interrupted/);
          assert.equal(await exists(lock), true);
          failure = async () => false;
          assert.equal((await boot())?.completed, true);
        }
        assert.equal(await exists(lock), false);
        assert.equal(await boot(), null);
        assert.equal((await apply()).completed, true);
        assert.equal(reads, readCount);
        assert.equal(
          (await readHost({ ...inputs, previous: files.successor }))
            .activationDigest,
          retained,
        );
        assert.deepEqual(await readRenewalArchive(options, pin), archived);
        assert.equal((await open()).snapshot()?.renewal, undefined);
        assert.equal(
          (await readdir(inputs.wizardDirectory)).some((x) =>
            x.startsWith("web2-renewal-"),
          ),
          false,
        );
        for (const [name, bytes] of Object.entries(archived.successor))
          assert.equal(
            await readFile(
              name === "managed.json"
                ? prev
                : join(inputs.wizardDirectory, name),
              "utf8",
            ),
            bytes,
          );
        assert.equal(signatures, 1);
        // Cold normal publishing read, with no renewal port. A fresh owner
        // must use only the promoted inputs and reconcile the settled grant.
        await installed.reopenControl();
        let reconciles = 0;
        const active = await createWeb2ManagedServiceInputs({
          record: await readActive(),
          trust: inputs.managedInputsTrust,
          lease: inputs.lease,
          now,
          currentInstalled: readActive,
          key: {
            async withKey(ref, generation, use) {
              assert.equal(ref, r.custody.keyReference);
              assert.equal(generation, r.custody.generation);
              return use(hexToBytes(disposable));
            },
            async withSecret(ref, generation, use) {
              assert.equal(ref, r.credential.keyReference);
              assert.equal(generation, r.credential.generation);
              return use(new TextEncoder().encode("fixture".repeat(6)));
            },
          },
          async transport(req) {
            assert.equal(
              new URL(req.url).pathname,
              "/v1/managed-publishing/reconcile",
            );
            assert.equal(
              req.headers.get("x-pirate-admission"),
              r.admissionReference,
            );
            reconciles++;
            return admission({
              DB: store,
              MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(B),
              SERVICE_CONFIGURATION_TRUST_JSON: canonical(service.trust),
            }).fetch(req);
          },
        });
        syncClock();
        const normal = await createWeb2PublishingSetup(inputs.wizardDirectory, {
          hostInstallationId: inputs.lease.installationId,
          now,
          publisher: active.publisher,
          activateRuntime: denied,
          publishing: {
            chain: f.chain,
            ...revision,
            authenticateEnrollment: async (v) => assert.deepEqual(v, draft),
            grants: active.managedGrant,
            activate: denied,
          },
        });
        assert.deepEqual(
          await normal.attachment(draft),
          selected.body.attachment,
        );
        assert.equal(reconciles, 1);
        if (practice) {
          assert.deepEqual(
            JSON.parse(await readFile(practice.approval, "utf8")),
            practice.confirmed,
          );
          assert.equal(
            (await readHost({ ...inputs, previous: files.successor }))
              .privatePracticeActivationDigest,
            practice.ppDigest,
          );
        }
        {
          const { checkRenewedWorker } = await import(
            "./fixtures/web2-renewal-worker.ts"
          );
          syncClock();
          t.diagnostic(
            JSON.stringify(
              await checkRenewedWorker(
                installed,
                disposable,
                canonical(JSON.parse(archived.record).previous),
              ),
            ),
          );
        }
        assert.equal(normal.snapshot()?.renewal, undefined);
        assert.equal(
          normal.snapshot()?.selection.selectionDigest,
          binding.selectionDigest,
        );
      } else
        await assert.rejects(
          reviewHost(last),
          /web2_renewal_install_first_required/,
        );
      if (!installed) assert.deepEqual(await original(), snapshot);
      assert.deepEqual(await budgets(), before);
      assert.equal(committed, 1);
      t.diagnostic(
        JSON.stringify({
          variant,
          prepares,
          reads,
          authorized: true,
          state: "attached",
          attempts,
          committed,
          oldGrant: "attached",
          newGrant: "attached",
          hostChanged: Boolean(installed),
          realLease: true,
        }),
      );
    },
  );

test("renewal tolerates >120 s wall-clock drift when safe clock stays synced and still refuses a genuinely stale safe block", async (t) => {
  const admission = await offlineService();
  const { inputs, draft, f, root, attachment, clock, A } = await populatedHost(
    t,
    { beforeExpiry: true },
  );
  assert.equal(f.chain.maxSafeBlockAgeSeconds, 120n);
  const { service, scope } = f;
  const cut = attachment.selection.grant.expiresAt;
  const B = f.config("second", cut, cut + 3600);
  let driftSeconds = 0;
  const now = () => Math.floor(Date.now() / 1000) + driftSeconds;
  const syncClock = () => syncSafeClock(clock, f.directoryState, now());
  syncClock();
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
        new URL("../" + path + ".sql", import.meta.url),
        "utf8",
      ),
    );
  const store = db as unknown as D1Database;
  const first = new ManagedPublishingJournal(store, A);
  await provisionManagedPublishingInputs(store, A, service.trust, now());
  const a = A.registrations[0].body,
    r = B.registrations[0].body;
  assert.deepEqual(await first.prepare(a), attachment.selection);
  await first.beginAttach(a, attachment.selection.selectionDigest);
  await first.finishAttach(a, attachment.selection.selectionDigest, now());
  const successor = f.installed(B);
  const prev = join(root, "installed-A.json"),
    next = join(root, "proposed-B.json");
  await writeFile(prev, canonical(inputs.previous), {
    mode: 0o600,
    flag: "wx",
  });
  await writeFile(next, canonical(successor), {
    mode: 0o600,
    flag: "wx",
  });
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, 1000 * cut + 180 - Date.now())),
  );
  syncClock();
  assert(clock.now >= cut);
  await provisionManagedPublishingInputs(store, B, service.trust, now());
  const denied = async (): Promise<never> =>
    assert.fail("unexpected activation or delegation");
  const open = () =>
    createWeb2PublishingSetup(inputs.wizardDirectory, {
      hostInstallationId: inputs.lease.installationId,
      now,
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
          host: { ...inputs, now: () => now() * 1000 },
          source: { kind: "embedded" },
          previousPath: prev,
          successorPath: next,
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
          transport: (req) =>
            admission({
              DB: store,
              MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(B),
              SERVICE_CONFIGURATION_TRUST_JSON: canonical(service.trust),
            }).fetch(req),
        }),
      },
    });
  const roles = { ownerWallet: scope.ownerWallet, rolesReviewed: true };
  // Simulate >120 s wall-clock drift after test start while safe block stays fresh.
  driftSeconds = 125;
  syncClock();
  const view = await open();
  await view.act("publishing-renewal-review", roles, draft);
  assert.equal(view.snapshot()?.renewal?.state, "review");
  assert.equal(
    view.snapshot()?.renewal?.selection.selectionDigest,
    selectionFor(r).selectionDigest,
  );
  // A genuinely stale safe block (>120 s behind) must still be refused as
  // transient 503 web2_safe_block_stale (not 409 configuration drift).
  syncClock();
  f.directoryState.safeTimestamp = BigInt(now() - 121);
  await assert.rejects(
    (await open()).act("publishing-renewal-review", roles, draft),
    (error: unknown) => {
      assert(error && typeof error === "object");
      const err = error as { code?: unknown; status?: unknown; cause?: unknown };
      assert.equal(err.code, "web2_safe_block_stale");
      assert.equal(err.status, 503);
      assert.equal((err.cause as { reason?: unknown } | undefined)?.reason, "safe_block_stale");
      assert.notEqual(err.code, "web2_first_song_configuration_changed");
      assert.notEqual(err.status, 409);
      return true;
    },
  );
  await assert.rejects(
    verifyOwnerTypedAuthorization(attachment.authorization, draft.configuration, {
      client: f.chain.client,
      currentConfiguration: async () => draft.configuration,
      now,
      maxSafeBlockAgeSeconds: f.chain.maxSafeBlockAgeSeconds,
    }),
    { code: "owner_authorization_safe_view_unavailable" },
  );
});
