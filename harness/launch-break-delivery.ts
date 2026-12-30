import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { bytes32, exact, hashJson, object } from "../packages/community/common.ts";
import type { CollectorRevisions } from "../packages/recognition/collector-selection.ts";
import { authenticateInstalledWeb2ManagedServiceInputs as authenticate } from "../deploy/linux/web2-managed-service-inputs.ts";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { check, evidence, looks, read, remember, type Context } from "./launch-break-inputs.ts";
import { ensureApprovals, machinePolicy } from "./launch-break-approvals.ts";
import { bindings, comparisons, windowOpen, type reviewedCollector } from "./launch-break-rules.ts";
import { dispatch, type Records } from "./launch-break-dispatch.ts";

export async function deliver(ctx: Context, records: Records, route: ReturnType<typeof reviewedCollector>,
  collector: CollectorRevisions | undefined) {
  check(route.selected === (collector !== undefined));
  const { plan: p, path, dir, source, step, io } = ctx;
  const { site: installationId, prefix, accountId, projectId, automationProject, cloudTokenId } = p;
  const { proof, install, reference, tx } = records;
  const stateDir = join(dir, "state"), state = (name: string) => join(stateDir, name + ".json");

  const { profileHash, bundles } = await read(path("profile"));
  const inputsTrust = await source("inputsTrust"), cfg = path("config");
  // The program logs in to the approvals beside the deployment. The answer is not
  // used: whether one is there is asked again afterwards. A failure is named at once,
  // and stops the setup there if it is still so. The deployment is never cut off.
  const { secretPath, names } = machinePolicy(prefix);
  const login = io.approvals(p).then(store => store.has({ secretPath, secretName: names[0]! }))
    .catch(() => io.notice("The early login to the approvals in Infisical failed. It is tried again after the deployment, and the setup stops there if it fails again."));
  const { commitment, planDigest, recovering } = await dispatch(ctx, records).finally(() => login);
  const packageDir = join(dir, "package", "deployment");
  const target = { accountId, prefix, profileHash: bytes32(profileHash), packageDir, bindingDigest: proof.binding };
  const approvals = (group: "initial" | "recover" | "finish") => ensureApprovals({
    dir, step, group, recovered: recovering && group === "initial", access: ctx.look,
    target, projectId: automationProject, cloudTokenId, commitment,
    store: () => io.approvals(p), wait: ms => io.wait(ms),
    paste: (values, digest) => io.paste(p, values, digest),
  });
  /** `ready` checks the approvals again before each repeat. */
  const machine = async (operation: string, ready?: () => Promise<void>) => {
    const send = () => io.command("launch-managed-login", ["--installation", installationId, operation,
      "--login-project", projectId, "--config", cfg, "--commitment", commitment, "--project", automationProject,
      ...(operation === "init-seal" ? records.custody : [])]);
    let result = await send();
    // A block is enough for the registration and approval 4. This waits only if
    // the chain replaced the block, or has confirmed nothing for ten minutes.
    for (let n = 0; ready && ["managed_registration_not_safe", "managed_canonical_unavailable"].includes(String(result.error)); n++) {
      if (n % 20 === 0) io.notice("The network has not yet confirmed its newest blocks. The program waits and goes on by itself. Nobody has to do anything.");
      await io.wait(15_000);
      await ready();
      result = await send();
    }
    if (operation === "init-seal") {
      check(result.ok === true && result.command === operation && result.keyRemoved === true &&
        result.commandProcesses === "stopped" && result.digest === hashJson(await read(state("sealed"))));
    } else {
      check(result.action === operation && result.commitment === commitment && result.targetDigest === hashJson({ ...target, operation }));
      await remember(dir, operation + "-1", { action: operation, commitment, targetDigest: bytes32(result.targetDigest) });
    }
  };

  if (recovering) {
    const guard = await approvals("recover");
    await step("recover", "repeat", async () => machine("recover"), evidence(path("recover-1")), () => guard("recover"));
  }
  await step("deployment", "repeat", async () => {
    const receipt = await read(state("deployment-verified")), audit = comparisons(dir);
    check(receipt.profileHash === profileHash && receipt.planDigest === planDigest && Array.isArray(bundles));
    for (const [i, kind] of (["publishing", "recognition"] as const).entries()) {
      const worker = object(receipt[kind + "Worker"]);
      audit.compare(kind, "release-contract+checked-package", { name: i ? prefix + "-recognition" : prefix,
        bindings: kind === "recognition" && route.selected ? [...bindings[kind], "RECOGNITION_MAILBOX"].sort() : bindings[kind],
        bundleSha256: bundles[i] }, "deployment-readback",
        { name: worker.name, bindings: worker.bindings, bundleSha256: worker.bundleSha256 });
    }
    await remember(dir, "deployed-comparisons", { rows: audit.rows });
  }, evidence(state("deployment-verified"), path("deployed-comparisons")));
  io.notice("Deployment verified. See Deploy once and revoke the creation token.");
  const guard = await approvals("initial");
  const exists = (file: string) => lstat(file).then(() => true, e => { if (e.code !== "ENOENT") throw e; return false; });
  const sealedAlready = () => exists(state("sealed"));
  let verifiedSeal: string | undefined;
  await step("seal", "recover", async () => {
    windowOpen(await source("terms"));
    // Everything before the seal continues where it stopped. The seal is saved
    // whole or not at all, and signing the same record again gives the same bytes.
    if (!await sealedAlready()) {
      if (!await exists(path("sent-seal"))) await createJSON(dir, "sent-seal", { commitment });
      io.notice("Proving that both databases are empty, preparing them and sealing.");
      await machine("init-seal");
    }
    else io.notice("Already sealed. Verifying the saved packet.");
  }, async () => {
    const sealed = await read(state("sealed"));
    exact(sealed, ["commitment", "initialized", "record"]);
    check(sealed.commitment === commitment && sealed.initialized === hashJson(await read(state("initialized"))));
    const record = object(sealed.record), verified = io.packet(record, inputsTrust, p.site);
    authenticate(record as unknown as Parameters<typeof authenticate>[0],
      inputsTrust as unknown as Parameters<typeof authenticate>[1], installationId, route);
    check(hashJson(verified) === hashJson({ profileHash, generation: 1, credential: reference, transaction: tx }));
    check(hashJson(record.body) === hashJson({ schema: "pirate.linux-web2-managed-service-inputs/1", installationId,
      serviceTrust: await source("serviceTrust"), publisherPolicy: await source("policy"), registration: await read(path("signed-registration")),
      managedProfileHash: profileHash, managedProfileGeneration: 1, ...(collector ? { collector } : {}) }));
    verifiedSeal = hashJson(sealed);
    return evidence(state("initialized"), state("sealed"))();
  }, async () => {
    // A finished seal needs no approval any more, however late the program goes on.
    if (await sealedAlready()) return;
    await guard("init", "seal");
  });
  const packet = await read(state("sealed")), sealDigest = hashJson(packet);
  check(packet.commitment === commitment && sealDigest === verifiedSeal);
  const receiver = { schema: "pirate.attended-managed-import/1", installationId,
    managedInputsFile: p.state + "/service/service-secrets/managed-inputs.json",
    inputsTrust: { keyId: inputsTrust.keyId, spki: inputsTrust.spki }, planDigest: install.planDigest,
    registrationHash: tx, credential: reference, sealDigest };
  const handback = hashJson(receiver);

  // Nothing reaches the server before the registration service is closed.
  await step("disarm", "repeat", ctx.close, evidence(path("closed")));
  await step("receiver", "repeat", () => remember(dir, "receiver", receiver), evidence(path("receiver")));
  await step("stage", "repeat", async () => {
    // The owner's one press for approval 3 accepts and signs these terms, so they are compared before they reach the page.
    const { limits, validFrom, expiresAt } = await source("terms");
    const packed = object(object(object(object(object(packet.record).body).registration).body).grant);
    check(hashJson({ limits: packed.limits, validFrom: packed.validFrom, expiresAt: packed.expiresAt }) ===
      hashJson({ limits, validFrom, expiresAt }));
    io.notice("The packet's limits and dates match the accepted terms. " + JSON.stringify({ limits, validFrom, expiresAt }));
    const result = await io.host(p, "stage", { receiver, packet });
    check(result.sealDigest === sealDigest && result.admitted === false);
  });
  await step("receipt", "repeat", async () => {
    io.notice("Packet staged. The owner may press Approve once in Turn on publishing. The receipt follows that press.");
    for (;;) {
      const receipt = await io.host(p, "receipt", { receiver, packet });
      if (receipt.error === "install_receipt_unavailable") {
        // Unlike the others, this look starts a program on the server.
        await io.wait(1000);
        continue;
      }
      check(receipt.commitment === commitment && receipt.handbackDigest === handback && receipt.sealDigest === sealDigest &&
        receipt.recordDigest === hashJson(packet.record) && receipt.credentialDigest === hashJson(reference));
      await remember(stateDir, "delivery", receipt);
      const pending = await io.host(p, "before-approval");
      check(typeof pending.pending === "boolean");
      if (!pending.pending) io.notice("Receipt saved after approval 3.");
      return;
    }
  }, evidence(state("delivery")));
  const active = "web2-publishing-activation", learning = route.expectedLearningRecords !== undefined;
  await step("activation", "repeat", async () => {
    io.notice("Receipt saved. " + (learning
      ? "Do approval 4 as soon as its batch is compared. Its restart also starts publishing, and this program goes on after it."
      : "Waiting for approval 3 and its attachment."));
    for (const next = looks(); ;) {
      const records = await io.host(p, "activation");
      if (records.waiting === true) {
        await io.wait(next());
        continue;
      }
      await remember(stateDir, active, object(records.activation));
      await remember(stateDir, active + "-applied", object(records.applied));
      check(hashJson(packet) === sealDigest);
      await io.activation(await read(cfg), packet, sealDigest);
      return;
    }
  }, evidence(state(active), state(active + "-applied")));

  const finish = await approvals("finish");
  const ready = () => finish("attach", "health");
  await step("attach-health", "repeat", async () => machine("attach-health", ready), evidence(path("attach-health-1")), ready);
  io.notice("Publishing health confirmed. Revoke the creation token. Continue at Hand over to the permanent service.");
}
