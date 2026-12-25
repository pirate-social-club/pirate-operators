// Exercise the actual Wizard dispatcher. Only the external reads are simulated.
import assert from "node:assert/strict";
import { readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Web2PublishingRenewal } from "../../apps/community-wizard/server/web2-publishing-renewal.ts";
import type { Web2ActionView } from "../../apps/community-wizard/server/web2-setup.ts";
import type { Web2PublishingAttachment } from "../../deploy/linux/web2-operator-inputs.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import type { renewalFixture } from "./web2-publishing-renewal.ts";
import { runningWizardFixture } from "./web2-renewal-reselection.ts";

type Proof = Awaited<ReturnType<Web2PublishingRenewal["inspect"]>>;
export async function exerciseRenewalConsent(
  dir: string,
  fixture: Awaited<ReturnType<typeof renewalFixture>>,
  port: Web2PublishingRenewal,
  proof: Pick<Proof, "host" | "previous">,
  prior: Web2PublishingAttachment,
  successor: ManagedPublishingRegistration,
) {
  const {
    clock,
    chain,
    controller,
    draft,
    scope,
    custodyBindingDigest,
    directoryState,
  } = fixture;
  const { open, enrolled } = await runningWizardFixture(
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
  const start = () =>
    open({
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
        authenticateEnrollment: async (d) => assert.deepEqual(d, enrolled),
        grants: {
          prepare: unexpected,
          attach: unexpected,
          reconcile: unexpected,
        },
      },
    });
  let wizard = await start();
  const send = async (action: string, body: object): Promise<Web2ActionView> =>
    wizard.send(action, { revision: wizard.snapshot().revision, ...body });
  const roles = { rolesReviewed: true, ownerWallet: scope.ownerWallet };
  const review = await send("publishing-renewal-review", roles);
  const {
    reviewDigest,
    selection: { selectionDigest },
  } = review.publishing!.renewal!;
  const request = "publishing-renewal-request",
    authorize = "publishing-renewal-authorize";
  const ask = { ...roles, reviewDigest, selectionDigest };
  assert.equal(review.renewalConsent, undefined);
  await assert.rejects(send(request, ask), {
    code: "web2_renewal_pending_required",
  });
  const pending = await send("publishing-renewal-prepare", {
    ...roles,
    reviewed: true,
    reviewDigest,
  });
  assert.equal(pending.renewalConsent, undefined);
  const path = (name: string) => join(dir, "web2-renewal-" + name + ".json");
  const read = (name: string) => readFile(path(name), "utf8");
  const originals = await Promise.all([read("intent"), read("pending")]);
  const receiptNames = async () =>
    (await readdir(dir)).filter((n) => n.startsWith("web2-renewal-consent-"));
  const stale = hashText("stale");
  const changed = [
    { selectionDigest: prior.selection.selectionDigest },
    { reviewDigest: stale },
    { rolesReviewed: false },
    { ownerWallet: scope.controller },
    { revision: review.revision },
    { grant: successor.grant },
  ];
  for (const fault of changed)
    await assert.rejects(send(request, { ...ask, ...fault }));
  const { inspect } = port;
  for (const fault of [
    { successorAdmission: null },
    { currentSelectionDigest: stale },
    { previousAdmission: null },
  ]) {
    port.inspect = async (d) => ({ ...(await inspect(d)), ...fault }) as Proof;
    await assert.rejects(send(request, ask));
  }
  port.inspect = inspect;
  // Lose local confirmation while the remote row is still prepared.
  await rename(path("pending"), path("pending") + ".missing");
  await assert.rejects(send(request, ask));
  await rename(path("pending") + ".missing", path("pending"));
  const reply = await send(request, ask);
  const offer = reply.renewalConsent!;
  assert.equal(offer.authorized, false);
  assert.equal(offer.reviewDigest, reviewDigest);
  assert.equal(offer.selectionDigest, selectionDigest);
  assert(!JSON.stringify(reply).includes("admissionReference"));
  assert(!("renewalConsent" in wizard.snapshot()));
  const { typedData, requestDigest } = offer;
  assert.equal(
    requestDigest,
    hashJson({ reviewDigest, selectionDigest, typedData }),
  );
  assert.deepEqual(typedData.domain, pending.publishing!.typedData.domain);
  assert.deepEqual(typedData.message, {
    ...pending.publishing!.typedData.message,
    validFrom: String(successor.grant.validFrom),
    expiresAt: String(successor.grant.expiresAt),
  });
  const signature = await controller.signTypedData(typedData);
  const accept = { ...ask, reviewed: true, requestDigest, signature };
  for (const fault of [
    ...changed,
    { reviewed: false },
    { requestDigest: pending.publishing!.requestDigest },
    { requestDigest: reviewDigest },
    { signature: prior.authorization.signature },
    { signature: undefined },
    {
      signature: await controller.signTypedData({
        ...typedData,
        message: {
          ...typedData.message,
          expiresAt: BigInt(successor.grant.expiresAt + 1),
        },
      }),
    },
  ])
    await assert.rejects(send(authorize, { ...accept, ...fault }));
  await assert.rejects(
    send(authorize, { ...ask, reviewed: true, requestDigest }),
    { code: "invalid_fields" },
  );
  await assert.rejects(send(authorize, { ...ask, signature, requestDigest }), {
    code: "invalid_fields",
  });
  const refuseBoth = async () => {
    await assert.rejects(send(request, ask));
    await assert.rejects(send(authorize, accept));
    assert(!("renewalConsent" in wizard.snapshot()));
  };
  directoryState.web2VerifiedAtBlock = false;
  const safe = directoryState.safeTimestamp;
  directoryState.safeTimestamp =
    BigInt(clock.now) - chain.maxSafeBlockAgeSeconds - 1n;
  await refuseBoth();
  directoryState.web2VerifiedAtBlock = true;
  directoryState.safeTimestamp = safe;
  proof.host.activePlanDigest = "9".repeat(64);
  await refuseBoth();
  proof.host.activePlanDigest = "2".repeat(64);
  port.inspect = async (d) => ({
    ...(await inspect(d)),
    successorAdmission: null,
  });
  await refuseBoth();
  port.inspect = inspect;
  const live = clock.now;
  clock.now = successor.grant.expiresAt;
  await refuseBoth();
  clock.now = live;
  const call = chain.client.call;
  // During the historical controller check the independent managed proof
  // can change even when the installed selection and chain remain identical.
  let revoked = false;
  port.inspect = async (d) => {
    const result = await inspect(d);
    return revoked ? { ...result, currentSelectionDigest: stale } : result;
  };
  chain.client.call = async (input) => {
    const result = await call(input);
    revoked = true;
    return result;
  };
  await assert.rejects(send(request, ask), { code: "web2_renewal_unsettled" });
  chain.client.call = call;
  port.inspect = inspect;

  for (const disturb of [
    () => {
      custody = stale;
    },
    () => {
      clock.now = successor.grant.expiresAt;
    },
    () => {
      proof.host.activationDigest = "9".repeat(64);
    },
  ]) {
    chain.client.call = async (input) => {
      const result = await call(input);
      if (input.data?.includes(signature.slice(2))) disturb();
      return result;
    };
    await assert.rejects(send(authorize, accept));
    chain.client.call = call;
    custody = custodyBindingDigest;
    clock.now = live;
    proof.host.activationDigest = "4".repeat(64);
  }
  assert.deepEqual(await receiptNames(), []);
  assert.deepEqual((await send(request, ask)).renewalConsent, offer);
  // Lose the successful reply and reopen without the original server instance.
  await send(authorize, accept);
  const names = await receiptNames();
  assert.equal(names.length, 1);
  const file = join(dir, names[0]);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const bytes = await readFile(file, "utf8");
  const receipt = JSON.parse(bytes);
  assert.equal(receipt.accepted.signature, signature);
  assert.equal(receipt.reviewDigest, reviewDigest);
  assert.equal(
    receipt.predecessorDigest,
    JSON.parse(originals[0]).intent.predecessorDigest,
  );
  assert.equal(receipt.selectionDigest, selectionDigest);
  assert.equal(receipt.requestDigest, requestDigest);
  wizard = await start();
  assert.equal(wizard.snapshot().publishing!.renewal!.authorized, true);
  assert.equal(wizard.snapshot().installationReselectionAvailable, false);
  assert(!("renewalConsent" in wizard.snapshot()));
  proof.host.activationDigest = "9".repeat(64);
  await refuseBoth();
  proof.host.activationDigest = "4".repeat(64);
  const recovered = await send(request, ask);
  assert.equal(recovered.renewalConsent!.authorized, true);
  assert(!("typedData" in recovered.renewalConsent!));
  assert(!JSON.stringify(recovered).includes(signature));
  assert.deepEqual(
    recovered.publishing!.typedData,
    pending.publishing!.typedData,
  );
  assert.equal(recovered.publishing!.live, false);
  assert.deepEqual(
    (await send(authorize, accept)).renewalConsent,
    recovered.renewalConsent,
  );
  await assert.rejects(
    send(authorize, {
      ...accept,
      signature: "0x" + signature.slice(2).toUpperCase(),
    }),
  );
  assert.equal(await readFile(file, "utf8"), bytes);
  assert.deepEqual(
    await Promise.all([read("intent"), read("pending")]),
    originals,
  );
  clock.now = successor.grant.expiresAt;
  await refuseBoth();
  clock.now = live;
  await rename(file, file + ".other-cycle");
  await assert.rejects(start(), { code: "web2_renewal_conflict" });
  await rename(file + ".other-cycle", file);
  for (const key of ["pending", "intent"]) {
    await rename(path(key), path(key) + ".missing");
    await assert.rejects(start());
    await rename(path(key) + ".missing", path(key));
  }
  for (const fault of [
    { selectionDigest: stale },
    { predecessorDigest: stale },
    { reviewDigest: stale },
    { requestDigest: stale },
    { accepted: prior.authorization },
    { unexpected: true },
  ]) {
    const { digest, ...body } = receipt;
    const changed = { ...body, ...fault };
    await writeFile(
      file,
      JSON.stringify({ ...changed, digest: hashJson(changed) }),
    );
    await assert.rejects(start());
  }
  await writeFile(file, bytes);
}
