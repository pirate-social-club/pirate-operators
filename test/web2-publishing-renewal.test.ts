import { renewalApproval } from "../apps/community-wizard/src/web2-renewal.ts";
// Failure plan: a prepared replacement could bypass A, reuse its signature,
// overwrite its files, spend twice or fork after a lost reply. A stale review,
// unsettled host, untrusted registration or overlapping window must do nothing.
import test from "node:test";
import {
  createWeb2WizardClient,
  type Web2Action,
} from "../apps/community-wizard/src/web2-api.ts";
import {
  checkedMossWindowRequest,
  MOSS_WINDOW_PROTOCOL,
  signingWire,
} from "../apps/community-wizard/src/web2-moss-window.ts";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  rename,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createWeb2PublishingSetup,
  type Web2PublishingInputs,
} from "../apps/community-wizard/server/web2-publishing-setup.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import {
  ManagedPublishingJournal,
  provisionManagedPublishingInputs,
  selectionFor,
} from "../packages/release/managed-publishing-admission.ts";
import type { Web2ActionView } from "../apps/community-wizard/server/web2-setup.ts";
import {
  runningWizardFixture,
  reselectionFixture,
} from "./fixtures/web2-renewal-reselection.ts";
import { exerciseRenewalConsent } from "./fixtures/web2-renewal-consent.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

for (const mode of [
  "owner consent",
  "attached",
  "reply lost",
  "still prepared",
  "uncertain",
  "drift",
  "already prepared",
  "lost reply",
  "expiry during prepare",
] as const)
  test(`populated grant renewal requires explicit review and survives restart (${mode})`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "web2-renewal-"));
    const db = openSqliteD1(":memory:");
    t.after(async () => {
      db.close();
      await rm(dir, { recursive: true });
    });
    for (const path of [
      "apps/managed-moderation/migrations/0001_managed",
      "apps/managed-moderation/migrations/0004_owner_budget_windows",
      "packages/release/schema/managed-publishing-admission",
      "packages/release/schema/managed-publishing-admission-window-rotation",
    ])
      await db.exec(
        await readFile(new URL("../" + path + ".sql", import.meta.url), "utf8"),
      );
    const fixture = await renewalFixture();
    const {
      clock,
      chain,
      draft,
      controller,
      config,
      installed,
      host,
      service,
      scope,
      custodyBindingDigest,
      transactionHash,
    } = fixture;
    const cut = clock.now + 30,
      A = config("first", cut - 90, cut),
      B = config("second", cut, cut + 70);
    const store = db as unknown as D1Database;
    const provision = (c: typeof A) =>
      provisionManagedPublishingInputs(store, c, service.trust, clock.now);
    let attaches = 0,
      activations = 0,
      restarts = 0,
      prepares = 0;
    let ordinaryPrepares = 0;
    let readback: "unknown" | "absent" | "changed" | undefined;
    const open = (c: typeof A, renewal?: Web2PublishingInputs["renewal"]) => {
      const journal = new ManagedPublishingJournal(store, c),
        r = c.registrations[0].body;
      return createWeb2PublishingSetup(dir, {
        hostInstallationId: scope.hostInstallationId,
        now: () => clock.now,
        publisher: {
          selected: async () => ({
            address: scope.publisher,
            custodyBindingDigest,
          }),
          signEnrollment: async () => assert.fail("no enrollment signing"),
        },
        activateRuntime: async () => {
          restarts++;
        },
        publishing: {
          chain,
          renewal,
          authenticateEnrollment: async (value) =>
            assert.deepEqual(value, draft),
          activate: async () => {
            activations++;
          },
          grants: {
            async prepare(value) {
              ordinaryPrepares++;
              assert.deepEqual(value, scope);
              await journal.registration(r);
              return (await journal.retainedSelection(r)) ?? journal.prepare(r);
            },
            async reconcile(digest) {
              const observed = await journal.observation(r, digest);
              if (readback === "changed")
                return { ...observed, admissionReference: "other" };
              return readback ? { ...observed, state: readback } : observed;
            },
            async attach(digest) {
              attaches++;
              await journal.beginAttach(r, digest);
              return journal.finishAttach(r, digest, clock.now);
            },
          },
        },
      });
    };
    const roles = { ownerWallet: scope.ownerWallet, rolesReviewed: true };
    await provision(A);
    const first = await open(A);
    await first.act("publishing-prepare", roles, draft);
    const { typedData, requestDigest } = first.snapshot()!;
    await first.act(
      "publishing-authorize",
      {
        reviewed: true,
        signature: await controller.signTypedData(typedData),
        requestDigest,
      },
      draft,
    );
    await first.act("publishing-attach", {}, draft);
    const prepareCount = ordinaryPrepares;
    const prior = await first.attachment(draft);
    if (mode === "expiry during prepare") {
      await first.act("publishing-prepare", roles, draft);
      for (const fault of ["unknown", "absent", "changed"] as const) {
        readback = fault;
        await assert.rejects(first.act("publishing-prepare", roles, draft), {
          status: fault === "changed" ? 409 : 503,
        });
      }
      readback = undefined;
      assert.deepEqual(await first.attachment(draft), prior);
      assert.equal(ordinaryPrepares, prepareCount);
    }
    const names = (await readdir(dir)).sort();
    assert.equal(names.length, 4);
    const files = () =>
      Promise.all(names.map((name) => readFile(join(dir, name), "utf8")));
    const originals = await files();
    clock.now = cut;
    await provision(B);
    const budgets = () =>
      db.prepare("SELECT * FROM spending_budgets ORDER BY period,asset").all();
    const before = await budgets();
    const journal = new ManagedPublishingJournal(store, B),
      r = B.registrations[0].body;
    const hostProof = {
      state: "settled" as const,
      installationId: scope.hostInstallationId,
      planId: "web2-" + scope.enrollmentId.slice(2),
      originalPlanDigest: "1".repeat(64),
      activePlanDigest: "2".repeat(64),
      upgradeDigest: "3".repeat(64),
      activationDigest: "4".repeat(64),
      attachmentDigest: prior.digest,
      draftDigest: hashJson(draft),
      registrationTransaction: transactionHash,
    };
    let candidate = installed(B),
      lost = mode === "lost reply",
      unknown = false,
      expire = false;
    const proof = {
      host: structuredClone(hostProof),
      previous: installed(A),
      journal: B.journal,
    };
    const port: NonNullable<Web2PublishingInputs["renewal"]> = {
      managedInputsTrust: host.trust,
      async inspect() {
        await journal.registration(r);
        const retained = await journal.retainedSelection(r);
        const observed = retained
          ? await journal.observation(r, retained.selectionDigest)
          : null;
        if (expire) clock.now = cut + 70;
        return {
          ...proof,
          successor: candidate,
          previousAdmission: await journal.observation(
            A.registrations[0].body,
            prior.selection.selectionDigest,
          ),
          currentSelectionDigest: selectionFor(r).selectionDigest,
          successorAdmission:
            unknown && observed ? { ...observed, state: "unknown" } : observed,
          async prepare(value) {
            prepares++;
            assert.deepEqual(value, scope);
            const result = await journal.prepare(r);
            if (lost) {
              lost = false;
              throw Error("lost reply");
            }
            if (mode === "expiry during prepare") clock.now = cut + 70;
            return result;
          },
        };
      },
    };
    const preview = "publishing-renewal-review",
      prepare = "publishing-renewal-prepare";
    if (
      mode === "attached" ||
      mode === "reply lost" ||
      mode === "still prepared" ||
      mode === "uncertain" ||
      mode === "drift"
    ) {
      const { open: start, enrolled } = await runningWizardFixture(
        dir,
        draft,
        proof.previous.body,
        chain,
        () => clock.now,
      );
      proof.host.draftDigest = hashJson(enrolled);
      const unexpected = async (): Promise<never> =>
        assert.fail("unexpected effect");
      let custody = custodyBindingDigest;
      const resumeWizard = () =>
        start({
          publisherProof: {
            selected: async () => ({
              address: scope.publisher,
              custodyBindingDigest: custody,
            }),
            signEnrollment: unexpected,
          },
          speechCredential: {
            status: async () => ({
              generation: 1,
              savedAt: clock.now,
              check: { responseSha256: "a".repeat(64), checkedAt: clock.now },
              observation: { outcome: "ok", checkedAt: clock.now },
              definitiveObservation: { outcome: "ok", checkedAt: clock.now },
            }),
            activeGeneration: unexpected,
            checkAndSave: unexpected,
            reconcile: unexpected,
            useApiKey: unexpected,
            recheckActive: unexpected,
            lastVerifiedAt: () => 0,
            dispose() {},
          },
          publishing: {
            chain,
            renewal: port,
            activate: unexpected,
            authenticateEnrollment: async (value) =>
              assert.deepEqual(value, enrolled),
            grants: {
              prepare: unexpected,
              attach: unexpected,
              reconcile: unexpected,
            },
          },
        });
      let wizard = await resumeWizard();
      const send = async (
        action: string,
        body: object,
      ): Promise<Web2ActionView> =>
        wizard.send(action, { revision: wizard.snapshot().revision, ...body });
      const csrf = "7".repeat(64);
      const browser = createWeb2WizardClient(async (path, init) => {
        assert.equal(init?.method, "POST");
        assert.equal(new Headers(init?.headers).get("X-Wizard-Token"), csrf);
        const view = await wizard.send(
          String(path).split("/").at(-1)!,
          JSON.parse(String(init?.body)),
        );
        return Response.json({ available: true, csrf, view });
      });
      const submit = async (
        action: Web2Action,
        body: Record<string, unknown>,
      ) =>
        (
          await browser.send(action, body, {
            available: true,
            csrf,
            view: wizard.snapshot(),
          })
        ).view;
      const review = (await submit(preview, roles)).publishing!.renewal!;
      const {
        reviewDigest,
        selection: { selectionDigest },
      } = review;
      const ask = { ...roles, reviewDigest, selectionDigest };
      const attach = "publishing-renewal-attach",
        reconcile = "publishing-renewal-reconcile";
      const pending = await submit(prepare, {
        ...roles,
        reviewed: true,
        reviewDigest,
      });
      const request = "publishing-renewal-request";
      const reply = await submit(request, ask);
      const offer = reply.renewalConsent!;
      assert(!offer.authorized);
      const step = renewalApproval(pending, reply, clock.now);
      assert(step.wallet);
      assert.equal(step.wallet.expectedController, scope.controller);
      assert.notEqual(scope.controller, scope.ownerWallet);
      assert.equal(step.binding.requestDigest, offer.requestDigest);
      assert.notEqual(step.wallet.requestDigest, offer.requestDigest);
      const bridge = {
        protocol: MOSS_WINDOW_PROTOCOL,
        kind: "request",
        purpose: "owner-authorization",
        channel: hashText("channel"),
        network: "testnet",
        ...step.wallet,
        data: signingWire(step.wallet.data),
      };
      const check = (message: unknown) =>
        checkedMossWindowRequest(
          message,
          "http://127.0.0.1:5050",
          "https://wallet.example",
        );
      assert.deepEqual(check(bridge), bridge);
      assert.throws(() =>
        check({ ...bridge, requestDigest: offer.requestDigest }),
      );
      for (const bad of [
        { ...reply, revision: pending.revision },
        {
          ...reply,
          selection: { ...reply.selection!, controller: scope.ownerWallet },
        },
        { ...reply, policy: { ...reply.policy, chainId: 1 } },
        {
          ...reply,
          renewalConsent: {
            ...offer,
            requestDigest: step.wallet.requestDigest,
          },
        },
        {
          ...reply,
          renewalConsent: {
            ...offer,
            selectionDigest: prior.selection.selectionDigest,
          },
        },
      ])
        assert.throws(() => renewalApproval(pending, bad, clock.now));
      for (const swap of ["owner", "directory"]) {
        const typedData = structuredClone(offer.typedData);
        if (swap === "owner") typedData.message.ownerWallet = scope.controller;
        else typedData.domain.verifyingContract = scope.ownerWallet;
        const changed = {
          ...offer,
          typedData,
          requestDigest: hashJson({ reviewDigest, selectionDigest, typedData }),
        };
        assert.throws(() =>
          renewalApproval(
            pending,
            { ...reply, renewalConsent: changed },
            clock.now,
          ),
        );
      }
      assert.throws(() =>
        renewalApproval(pending, reply, review.selection.grant.expiresAt),
      );
      const signature = await controller.signTypedData(step.wallet.data);
      const binding = { ...ask, requestDigest: offer.requestDigest };
      const approval = { ...binding, reviewed: true };
      await assert.rejects(send(attach, approval));
      assert.deepEqual(step.binding, binding);
      await submit("publishing-renewal-authorize", {
        ...step.binding,
        reviewed: true,
        signature,
      });
      wizard = await resumeWizard();
      const reopened = wizard.snapshot();
      const retained = await submit(request, ask);
      assert.deepEqual(renewalApproval(reopened, retained, clock.now), {
        binding,
        wallet: null,
      });
      assert.deepEqual(retained.renewalConsent, {
        reviewDigest,
        selectionDigest,
        requestDigest: offer.requestDigest,
        authorized: true,
      });
      await assert.rejects(send(attach, approval), {
        code: "web2_renewal_unavailable",
      });
      let calls = 0;
      const prefix = (kind: string) => "web2-renewal-" + kind + "-";
      const records = async (kind: string) =>
        (await readdir(dir)).filter((n) => n.startsWith(prefix(kind))).sort();
      const get = (name: string) => readFile(join(dir, name), "utf8");
      const path = (kind: string) =>
        join(dir, prefix(kind) + reviewDigest + ".json");
      const consent = await readFile(path("consent"), "utf8");
      const inspectAttachment: NonNullable<
        typeof port.inspectAttachment
      > = async (value) => {
        assert.deepEqual(value, enrolled);
        const {
          prepare: _,
          successorAdmission,
          ...rest
        } = await port.inspect(value);
        assert(successorAdmission);
        return {
          ...rest,
          successorAdmission,
          async attach(digest, value) {
            calls++;
            assert.equal(digest, selectionDigest);
            assert.deepEqual(value, enrolled);
            const fences = await records("attaching");
            assert.equal(fences.length, calls);
            const fence = JSON.parse(await get(fences.at(-1)!));
            assert.equal(fence.reviewDigest, reviewDigest);
            assert.equal(fence.requestDigest, offer.requestDigest);
            assert.equal(fence.consentDigest, JSON.parse(consent).digest);
            assert.equal(
              (await stat(join(dir, fences.at(-1)!))).mode & 0o777,
              0o600,
            );
            assert.deepEqual(await records("attached"), []);
            if (mode === "still prepared" && calls === 1)
              return { ...successorAdmission, state: "attached" };
            await journal.beginAttach(r, digest);
            if (mode === "uncertain") throw Error("interrupted");
            const result = await journal.finishAttach(r, digest, clock.now);
            if (mode === "reply lost") throw Error("lost after commit");
            if (mode === "drift") proof.host.activationDigest = "9".repeat(64);
            return result;
          },
        };
      };
      port.inspectAttachment = inspectAttachment;
      const stale = hashText("stale");
      const changed = [
        { ownerWallet: scope.controller },
        { rolesReviewed: false },
        { reviewDigest: stale },
        { selectionDigest: prior.selection.selectionDigest },
        { requestDigest },
        { requestDigest: undefined },
        { signature },
        { revision: 0 },
      ];
      if (mode === "attached") {
        for (const fault of [
          ...changed,
          { reviewed: false },
          { retryDigest: stale },
        ])
          await assert.rejects(send(attach, { ...approval, ...fault }));
        await assert.rejects(send(attach, binding));
        await assert.rejects(send(reconcile, binding));
        for (const fault of [
          "null",
          "attached",
          "unknown",
          "prepare",
          "A",
          "B",
        ]) {
          port.inspectAttachment = async (value) => {
            const p = await inspectAttachment(value);
            if (fault === "prepare") return { ...p, prepare: unexpected };
            if (fault === "A")
              return {
                ...p,
                previousAdmission: { ...p.previousAdmission, state: "absent" },
              };
            if (fault === "B") return { ...p, currentSelectionDigest: stale };
            return Object.assign(p, {
              successorAdmission:
                fault === "null"
                  ? null
                  : { ...p.successorAdmission, state: fault },
            });
          };
          await assert.rejects(send(attach, approval));
        }
        port.inspectAttachment = inspectAttachment;
        const call = chain.client.call;
        for (const disturb of [
          () => {
            custody = stale;
          },
          () => {
            clock.now = cut + 70;
          },
          () => {
            proof.host.activePlanDigest = "9".repeat(64);
          },
        ]) {
          chain.client.call = async (input) => {
            const result = await call(input);
            if (input.data?.includes(signature.slice(2))) disturb();
            return result;
          };
          await assert.rejects(send(attach, approval));
          chain.client.call = call;
          custody = custodyBindingDigest;
          clock.now = cut;
          proof.host.activePlanDigest = hostProof.activePlanDigest;
        }
        assert.deepEqual(await records("attaching"), []);
        const competing = await resumeWizard();
        const results = await Promise.allSettled([
          send(attach, approval),
          competing.send(attach, {
            revision: competing.snapshot().revision,
            ...approval,
          }),
        ]);
        assert.equal(
          results.filter((result) => result.status === "fulfilled").length,
          1,
        );
      } else {
        await assert.rejects(send(attach, approval));
        assert.equal(calls, 1);
        assert.deepEqual(await records("attached"), []);
        wizard = await resumeWizard();
        const held = wizard.snapshot().publishing!.renewal!;
        assert.equal(held.state, "attaching");
        assert.equal(held.requestDigest, offer.requestDigest);
        await assert.rejects(send(attach, approval));
        for (const fault of [...changed, { reviewed: true }])
          await assert.rejects(send(reconcile, { ...binding, ...fault }));
        if (mode === "drift" || mode === "uncertain") {
          await assert.rejects(send(reconcile, binding));
          proof.host.activationDigest = hostProof.activationDigest;
          assert.deepEqual(await records("attached"), []);
          if (mode === "uncertain")
            await journal.finishAttach(r, selectionDigest, clock.now);
        }
        if (mode === "still prepared") {
          const retry = (await submit(reconcile, binding)).renewalRetry!;
          assert(retry.retryDigest);
          assert.equal(
            wizard.snapshot().publishing!.renewal!.state,
            "attaching",
          );
          assert(!("renewalRetry" in wizard.snapshot()));
          assert.deepEqual(await records("attached"), []);
          await assert.rejects(send(attach, approval));
          await assert.rejects(
            send(attach, { ...approval, retryDigest: stale }),
          );
          await assert.rejects(send(attach, { ...binding, ...retry }));
          assert.equal(calls, 1);
          unknown = true;
          await assert.rejects(send(attach, { ...approval, ...retry }));
          unknown = false;
          const previous = (await send(reconcile, binding)).renewalRetry!;
          wizard = await resumeWizard();
          await assert.rejects(send(attach, { ...approval, ...previous }));
          const fresh = (await send(reconcile, binding)).renewalRetry!;
          await assert.rejects(send(attach, { ...approval, ...retry }));
          await submit(attach, { ...approval, ...fresh });
          await assert.rejects(send(attach, { ...approval, ...fresh }));
        } else {
          assert.equal(
            (await send(reconcile, binding)).renewalRetry,
            undefined,
          );
        }
      }
      const confirmed = await readFile(path("attached"), "utf8");
      const receipt = JSON.parse(confirmed);
      assert.equal(
        receipt.attachment.selection.selectionDigest,
        selectionDigest,
      );
      assert.equal(receipt.attachment.authorization.signature, signature);
      assert.equal((await stat(path("attached"))).mode & 0o777, 0o600);
      wizard = await resumeWizard();
      const recovered = await send(reconcile, binding);
      assert.equal(recovered.publishing!.renewal!.state, "attached");
      assert.equal(recovered.publishing!.renewal!.authorized, true);
      assert.deepEqual(
        recovered.publishing!.selection,
        first.snapshot()!.selection,
      );
      assert.equal(recovered.publishing!.live, false);
      assert(!JSON.stringify(recovered).includes(signature));
      assert(!JSON.stringify(recovered).includes("admissionReference"));
      assert(!("renewalConsent" in recovered));
      await assert.rejects(send(attach, approval));
      unknown = true;
      await assert.rejects(send(reconcile, binding));
      unknown = false;
      assert.equal(calls, mode === "still prepared" ? 2 : 1);
      assert.equal(await readFile(path("attached"), "utf8"), confirmed);
      assert.equal(await readFile(path("consent"), "utf8"), consent);
      assert.deepEqual(await files(), originals);
      assert.deepEqual(await budgets(), before);
      assert.deepEqual(
        [ordinaryPrepares, prepares, attaches, activations, restarts],
        [prepareCount, 1, 1, 1, 1],
      );
      if (mode === "still prepared") {
        for (const name of [
          ...(await records("attaching")),
          ...(await records("consent")),
          "web2-renewal-intent.json",
          "web2-renewal-pending.json",
        ]) {
          const file = join(dir, name),
            moved = join(dir, "missing");
          await rename(file, moved);
          await assert.rejects(resumeWizard());
          await rename(moved, file);
        }
        for (const name of [
          ...(await records("attaching")),
          ...(await records("attached")),
        ]) {
          const bytes = await get(name);
          const { digest, ...original } = JSON.parse(bytes);
          const changed = { ...original, requestDigest: stale };
          await writeFile(
            join(dir, name),
            JSON.stringify({ ...changed, digest: hashJson(changed) }),
          );
          await assert.rejects(resumeWizard());
          await writeFile(join(dir, name), bytes);
        }
      }
      t.diagnostic(
        "B confirmed after readback. A, host and budgets unchanged. Attach calls " +
          calls,
      );
      return;
    }
    if (mode === "owner consent") {
      await exerciseRenewalConsent(dir, fixture, port, proof, prior, r);
      assert.deepEqual(await files(), originals);
      assert.deepEqual(await budgets(), before);
      assert.deepEqual(
        [ordinaryPrepares, prepares, attaches, activations, restarts],
        [prepareCount, 1, 1, 1, 1],
      );
      assert.equal(
        (await journal.observation(r, selectionFor(r).selectionDigest)).state,
        "absent",
      );
      assert.equal(
        (
          await journal.observation(
            A.registrations[0].body,
            prior.selection.selectionDigest,
          )
        ).state,
        "attached",
      );
      t.diagnostic(
        "Fresh B consent recovered. A unchanged, B unattached, no restart or budget change.",
      );
      return;
    }
    const second = await open(B, port);
    if (mode === "already prepared") {
      assert.equal(await journal.retainedSelection(r), null);
      for (const attempt of [
        () => second.act("publishing-prepare", roles, draft),
        () => second.act("publishing-reconcile", {}, draft),
        () => second.act("publishing-attach", {}, draft),
        () => second.attachment(draft),
      ]) {
        await assert.rejects(attempt(), {
          code: "web2_configured_grant_changed",
          status: 409,
        });
        assert.equal(await journal.retainedSelection(r), null);
      }
      assert.equal(ordinaryPrepares, prepareCount);
      await journal.prepare(r);
      await assert.rejects((await open(A)).act(preview, roles, draft), {
        code: "web2_renewal_unavailable",
      });
    }
    if (mode === "lost reply") {
      const { inspect } = port;
      for (const part of ["proof", "host", "journal", "prepare"] as const) {
        port.inspect = async (value) => {
          const result = await inspect(value);
          if (part === "prepare") Object.assign(result, { prepare: false });
          else if (part === "proof") return { ...result, unexpected: true };
          else
            return { ...result, [part]: { ...result[part], unexpected: true } };
          return result;
        };
        await assert.rejects(second.act(preview, roles, draft), {
          code:
            part === "prepare" ? "web2_renewal_unavailable" : "invalid_fields",
        });
      }
      port.inspect = inspect;
      assert.equal(await journal.retainedSelection(r), null);
    }
    // Review must never prepare or change the active selection.
    await second.act(preview, roles, draft);
    const review = second.snapshot()!.renewal!;
    assert.equal(review.state, "review");
    assert.deepEqual(review.selection.grant, r.grant);
    assert.notEqual(review.reviewDigest, requestDigest);
    assert(!JSON.stringify(review).includes("admissionReference"));
    assert.deepEqual((await readdir(dir)).sort(), names);
    const confirm = {
      ...roles,
      reviewed: true,
      reviewDigest: review.reviewDigest,
    };
    for (const body of [
      { ...confirm, ownerWallet: scope.controller },
      { ...confirm, rolesReviewed: false },
      { ...confirm, reviewed: false },
      { ...confirm, reviewDigest: hashText("stale") },
      { ...confirm, selection: review.selection },
    ])
      await assert.rejects(second.act(prepare, body, draft));
    if (mode === "already prepared") {
      unknown = true;
      await assert.rejects(second.act(prepare, confirm, draft));
      unknown = false;
      B.disabledAdmissionReferences.push("second");
      await assert.rejects(second.act(prepare, confirm, draft), {
        code: "managed_admission_revoked",
      });
      B.disabledAdmissionReferences.pop();
      const marker = join(dir, "web2-signing-initialized.json");
      await rename(marker, marker + ".missing");
      await assert.rejects(second.act(prepare, confirm, draft));
      await rename(marker + ".missing", marker);
      const sidecar = join(dir, "web2-signing-sidecar.json");
      const saved = await readFile(sidecar, "utf8");
      await writeFile(
        sidecar,
        JSON.stringify({ ...JSON.parse(saved), attachmentPending: true }),
      );
      await assert.rejects(second.act(prepare, confirm, draft));
      await writeFile(sidecar, saved);
      const unsettled = structuredClone(draft);
      unsettled.enrollment.operations.push({
        kind: "topup",
        state: "dispatched",
        transactionHash,
        receipt: null,
      });
      await assert.rejects(second.act(preview, roles, unsettled), {
        code: "web2_renewal_unsettled",
      });
      candidate = installed(config("second", cut - 1, cut + 70));
      await assert.rejects(second.act(preview, roles, draft), {
        code: "owner_budget_window_overlap",
      });
      candidate = installed(config("second", cut + 1, cut + 70));
      await assert.rejects(second.act(preview, roles, draft), {
        code: "owner_grant_outside_window",
      });
      candidate = installed(A);
      await assert.rejects(second.act(preview, roles, draft));
      const changed = structuredClone(B);
      const original = changed.registrations[0].body;
      changed.registrations[0] = service.sign({
        ...original,
        registrationOriginal: { ...original.registrationOriginal, plan: {} },
      });
      candidate = installed(changed);
      await assert.rejects(second.act(preview, roles, draft), {
        code: "web2_renewal_original_changed",
      });
      proof.host.attachmentDigest = hashText("wrong");
      candidate = installed(B);
      await assert.rejects(second.act(preview, roles, draft), {
        code: "web2_renewal_original_changed",
      });
      proof.host.attachmentDigest = prior.digest;
      candidate = installed(B);
      candidate.body.registration.body.credential.generation++;
      await assert.rejects(second.act(preview, roles, draft));
      candidate = installed(B);
      for (const field of [
        "originalPlanDigest",
        "activePlanDigest",
        "upgradeDigest",
        "activationDigest",
      ] as const) {
        proof.host[field] = "9".repeat(64);
        await assert.rejects(second.act(prepare, confirm, draft));
        proof.host[field] = hostProof[field];
      }
      expire = true;
      await assert.rejects(second.act(prepare, confirm, draft), {
        code: "owner_grant_outside_window",
      });
      expire = false;
      clock.now = cut;
    }
    assert.equal(prepares, 0);
    assert.deepEqual((await readdir(dir)).sort(), names.sort());
    assert.deepEqual(await files(), originals);
    if (mode === "expiry during prepare") {
      await assert.rejects(second.act(prepare, confirm, draft), {
        code: "owner_grant_outside_window",
      });
      assert.equal(
        (await open(A, port)).snapshot()!.renewal!.state,
        "preparing",
      );
      assert.equal(prepares, 1);
      assert.deepEqual(await files(), originals);
      assert.deepEqual([attaches, activations, restarts], [1, 1, 1]);
      return;
    }
    let checkReselection:
      | Awaited<ReturnType<typeof reselectionFixture>>
      | undefined;
    if (mode === "lost reply") {
      checkReselection = await reselectionFixture(
        dir,
        draft,
        proof.previous.body,
        chain,
        () => clock.now,
      );
      assert.equal(await journal.retainedSelection(r), null);
      await assert.rejects(second.act(prepare, confirm, draft), /lost reply/);
      assert.equal(prepares, 1);
      assert.deepEqual(await journal.retainedSelection(r), selectionFor(r));
      const intentPath = join(dir, "web2-renewal-intent.json");
      const saved = await readFile(intentPath, "utf8");
      await writeFile(
        intentPath,
        JSON.stringify({ ...JSON.parse(saved), unexpected: true }),
      );
      await assert.rejects(open(A, port), { code: "invalid_fields" });
      await writeFile(intentPath, "null");
      await assert.rejects(open(A, port), { code: "invalid_object" });
      await writeFile(intentPath, saved);
      await checkReselection();
      const recovered = await open(A, port);
      assert.equal(recovered.snapshot()!.renewal!.state, "preparing");
      assert.equal(
        recovered.snapshot()!.renewal!.reviewDigest,
        confirm.reviewDigest,
      );
      proof.host.activePlanDigest = "8".repeat(64);
      await assert.rejects(recovered.act(preview, roles, draft));
      proof.host.activePlanDigest = hostProof.activePlanDigest;
      // A newly signed input for the same selection is still a conflicting original.
      candidate = host.sign({
        ...candidate.body,
        managedProfileHash: hashText("fork"),
      });
      await assert.rejects(recovered.act(preview, roles, draft));
      candidate = installed(B);
    }
    const resume = await open(A, port);
    await resume.act(prepare, confirm, draft);
    await checkReselection?.();
    const reopened = await open(B, port);
    const view = reopened.snapshot()!;
    assert.deepEqual(view.renewal, { ...review, state: "pending" });
    assert.deepEqual(view.selection, first.snapshot()!.selection);
    assert.equal(view.requestDigest, requestDigest);
    assert.equal(view.live, false);
    assert.equal(view.attached, true);
    assert.equal(view.pending, false);
    assert(!JSON.stringify(view).includes("admissionReference"));
    await reopened.act(prepare, confirm, draft);
    await assert.rejects(reopened.act("publishing-prepare", roles, draft), {
      code: "web2_configured_grant_changed",
    });
    await assert.rejects(reopened.act("publishing-reconcile", {}, draft), {
      code: "web2_configured_grant_changed",
    });
    await assert.rejects(reopened.attachment(draft), {
      code: "web2_configured_grant_changed",
    });
    await assert.rejects(
      reopened.act(
        "publishing-authorize",
        {
          signature: "0x00",
          requestDigest: review.reviewDigest,
          reviewed: true,
        },
        draft,
      ),
      { code: "web2_owner_review_changed" },
    );
    assert.equal(prepares, mode === "lost reply" ? 1 : 0);
    assert.deepEqual(await files(), originals);
    assert.deepEqual(await budgets(), before);
    assert.deepEqual([attaches, activations, restarts], [1, 1, 1]);
    assert.equal(
      (await journal.observation(r, selectionFor(r).selectionDigest)).state,
      "absent",
    );
    assert.equal(
      (
        await journal.observation(
          A.registrations[0].body,
          prior.selection.selectionDigest,
        )
      ).state,
      "attached",
    );
    await journal.beginAttach(r, selectionFor(r).selectionDigest);
    await assert.rejects(reopened.act(prepare, confirm, draft));
    assert.deepEqual(await files(), originals);
    t.diagnostic(
      "A unchanged, B pending, no new authorization, attachment, restart or budget change.",
    );
  });
