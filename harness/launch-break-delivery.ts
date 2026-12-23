import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { bytes32, exact, hashJson, object } from "../packages/community/common.ts";
import { hash, createJSON } from "../deploy/linux/backend-state.ts";
import { check, evidence, fresh, read, remember, type Context } from "./launch-break-inputs.ts";
import { ensureApprovals, type Policy } from "./launch-break-approvals.ts";
import { comparisons, windowOpen } from "./launch-break-rules.ts";
import { dispatch, type Records } from "./launch-break-dispatch.ts";

export async function deliver(ctx: Context, records: Records) {
  const { plan: p, path, dir, source, step, io } = ctx;
  const { site: installationId, prefix, accountId, projectId, automationProject, bootstrapTokenId, cloudTokenId } = p;
  const { proof, install, reference, tx, hostTrust } = records;
  const stateDir = join(dir, "state"), state = (name: string) => join(stateDir, name + ".json");

  const { profileHash, bundles } = await read(path("profile"));
  const inputsTrust = await source("inputsTrust"), cfg = path("config");
  const { commitment, planDigest, capture, recovering } = await dispatch(ctx, records);
  const packageDir = join(dir, "package", "deployment");
  const target = { accountId, prefix, profileHash: bytes32(profileHash), packageDir, bindingDigest: proof.binding };
  const approvals = (group: "initial" | "recover" | "finish") => ensureApprovals({
    dir, step, group, recovered: recovering && group === "initial", policy: p.rules.machine as Policy, access: ctx.look,
    target, projectId: automationProject, cloudTokenId, commitment,
    store: () => io.approvals(p), wait: ms => io.wait(ms),
    paste: (values, digest) => io.paste(p, values, digest),
  });
  const machine = async (operation: string) => {
    const result = await io.command("launch-managed-login", ["--installation", installationId, operation,
      "--login-project", projectId, "--config", cfg, "--commitment", commitment, "--project", automationProject,
      "--client-id-sha256", hash(String(object(p.rules.accounts).clientId)),
      "--tested-tools-list-sha256", String((await source("testedTools")).listSha256),
      ...(operation === "seal" ? records.custody : [])]);
    if (operation === "seal") {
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
    for (const [i, kind] of ["publishing", "recognition"].entries()) {
      const worker = object(receipt[kind + "Worker"]);
      audit.compare(kind, "seal+checked-package", { name: i ? prefix + "-recognition" : prefix,
        bindings: object(p.rules.bindings)[kind], bundleSha256: bundles[i] }, "deployment-readback",
        { name: worker.name, bindings: worker.bindings, bundleSha256: worker.bundleSha256 });
    }
    await remember(dir, "deployed-comparisons", { rows: audit.rows });
  }, evidence(state("deployment-verified"), path("deployed-comparisons")));
  io.notice("Deployment verified. See Deploy once and revoke the creation token.");
  const guard = await approvals("initial");
  await step("databases", "repeat", async () => {
    const id = fresh(), args = ["--config", cfg, "--publishing", path(id + "-publishing"),
      "--recognition", path(id + "-recognition")];
    await capture(["databases", ...args]);
    const result = await io.command("launch-journal-values", ["journal", ...args]);
    check(result.ok === true);
    const expected = await source("values");
    for (const key of ["publishing", "recognition"]) {
      const actual = object(result[key]), signed = object(expected[key]);
      check(actual.epoch === signed.epoch && actual.restoreAnchorSha256 === signed.restoreAnchorSha256);
    }
    // Fresh captures have new timestamps and file digests. Keep every
    // successful proof, and bind the step to the stable signed anchors.
    await createJSON(dir, id + "-journal", result);
    await remember(dir, "journal-check", { publishing: expected.publishing, recognition: expected.recognition });
    io.notice("Initialize and seal. The journal verified both empty databases.");
  }, evidence(path("journal-check")));

  await step("init", "repeat", async () => machine("init"), evidence(state("initialized")), () => guard("init"));
  await step("seal", "recover", async uncertain => {
    windowOpen(await source("terms"));
    if (!uncertain || !await lstat(path("sent-seal")).catch(e => { if (e.code !== "ENOENT") throw e; })) {
      await createJSON(dir, "sent-seal", { commitment });
      await machine("seal");
    }
    else io.notice("Do not seal again. Check issuer key cleanup and verify the saved packet.");
    const sealed = await read(state("sealed"));
    exact(sealed, ["commitment", "initialized", "record"]);
    check(sealed.commitment === commitment && sealed.initialized === hashJson(await read(state("initialized"))));
    const record = object(sealed.record), verified = io.packet(record, inputsTrust, p.site);
    check(hashJson(verified) === hashJson({ profileHash, generation: 1, credential: reference, transaction: tx }));
    const fixed = object(p.rules.fixed);
    check(hashJson(record.body) === hashJson({ schema: "pirate.linux-web2-managed-service-inputs/1", installationId,
      serviceTrust: fixed.serviceTrust, publisherPolicy: fixed.publisherPolicy, registration: await read(path("signed-registration")),
      managedProfileHash: profileHash, managedProfileGeneration: 1 }));
  }, evidence(state("sealed")), () => guard("seal"));
  const packet = await read(state("sealed")), sealDigest = hashJson(packet);
  check(packet.commitment === commitment);
  const receiver = { schema: "pirate.attended-managed-import/1", installationId,
    managedInputsFile: p.state + "/service/service-secrets/managed-inputs.json",
    inputsTrust: { keyId: inputsTrust.keyId, spki: inputsTrust.spki }, planDigest: install.planDigest,
    registrationHash: tx, credential: reference, sealDigest };
  const handback = hashJson(receiver);

  await step("receiver", "repeat", async () => {
    await remember(dir, "receiver", receiver);
    const log = comparisons(dir);
    log.compare("receiver", "seal+host+inclusion+packet", { ...object(p.rules.receiver), planDigest: install.planDigest,
      registrationHash: object((await read(path("records"))).observation).transactionHash, sealDigest: hashJson(await read(state("sealed"))) },
      "receiver-file", await read(path("receiver")));
    await remember(dir, "receiver-comparisons", { rows: log.rows });
  }, evidence(path("receiver"), path("receiver-comparisons")));
  await step("stage", "repeat", async () => {
    const result = await io.host(p, "stage", { receiver, packet });
    check(result.sealDigest === sealDigest && result.admitted === false);
  });
  await step("receipt", "repeat", async () => {
    io.notice("Owner may select Review limits. Wait for the saved receipt before approval 3 in Turn on publishing.");
    for (;;) {
      const receipt = await io.host(p, "receipt", { receiver, packet });
      if (receipt.error === "install_receipt_unavailable") {
        await io.wait(3000);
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
  const active = "web2-publishing-activation";
  await step("activation", "repeat", async () => {
    io.notice("Receipt saved. Compare limits with the accepted terms before owner approval 3. Hold approval 4.");
    for (;;) {
      const records = await io.host(p, "activation");
      if (records.waiting === true) {
        await io.wait(3000);
        continue;
      }
      await remember(stateDir, active, object(records.activation));
      await remember(stateDir, active + "-applied", object(records.applied));
      await io.activation(await read(cfg), packet, sealDigest);
      return;
    }
  }, evidence(state(active), state(active + "-applied")));

  const finish = await approvals("finish");
  await step("attach", "repeat", async () => machine("attach"), evidence(path("attach-1")), () => finish("attach"));
  await step("health", "repeat", async () => machine("health"), evidence(path("health-1")), () => finish("health"));
  io.notice("Publishing health confirmed. Revoke the creation token. Continue at Approval 4, Turn on Study, Karaoke, and Dance.");
}
