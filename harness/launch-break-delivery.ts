import { join } from "node:path";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { SECRET_ROLES, parseBootstrapPlan } from "./launch-deploy.ts";
import { check, evidence, fresh, read, remember, type Context } from "./launch-break-inputs.ts";

type Row = Record<string, unknown>;
type Records = { proof: { trust: string; registration: string; binding: string; body: string };
  custody: string[]; reference: Row; install: Row; tx: string; hostTrust: Row };

export async function deliver(ctx: Context, records: Records) {
  const { plan: p, path, dir, source, step, io } = ctx;
  const { site: installationId, prefix, accountId, projectId, automationProject, bootstrapTokenId, cloudTokenId } = p;
  const { proof, install, reference, tx, hostTrust } = records;
  const stateDir = join(dir, "state"), state = (name: string) => join(stateDir, name + ".json");
  const { profileHash } = await read(path("profile")), { draftDigest } = await read(path("draft"));
  const binding = await source("binding"), inputsTrust = await source("inputsTrust");
  const packageDir = join(dir, "package", "deployment"), writer = prefix + "-recognition";
  const base = { packageDir, stateDir, profileHash, accountId, cloudTokenId, bootstrapTokenId, installationId,
    registrationDigest: proof.registration, serviceTrust: await source("serviceTrust"), hostTrust, inputsTrust,
    publisherPolicy: await source("policy"), planId: install.planId, planDigest: install.planDigest, draftDigest,
    confirmation: "included" };
  const config = (inventoryDigest: string) => ({ ...base,
    custody: { bindingDigest: proof.binding, writers: [writer], inventoryDigest } });
  const custody = { schema: "pirate.managed-catalog-custody/1", accountId, installationId, profileHash, binding,
    writer, httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [] };
  const inventory = path("inventory"), catalog = state("catalog-custody"), cfg = path("config");
  const capture = async (args: string[]) => {
    const result = await io.command("launch-evidence-capture", args, p);
    check(result.ok === true);
    return result;
  };
  async function verifyCustody(file: string, target: string) {
    const report = await io.command("launch-journal-values", ["custody", "--config", target, "--custody", file,
      "--readback", p.pins.catalog.path, "--inventory", inventory]);
    check(report.ok === true && report.phase === "before_deploy");
    return bytes32(report.evidenceDigest);
  }
  await step("inventory", "once", async () => {
    await createJSON(dir, "initial", config("0x" + "0".repeat(64)));
    await createJSON(dir, "candidate", custody);
    // Re-probe the empty catalog. The signed binding still requires its original readback.
    await capture(["catalog", "--binding", p.pins.binding.path, "--output", path("empty")]);
    const report = await capture(["inventory", "--config", path("initial"), "--custody", path("candidate"),
      "--others", p.pins.others.path, "--output", inventory]);
    check(report.phase === "before_deploy");
    const evidenceDigest = await verifyCustody(path("candidate"), path("initial"));
    const final = { ...custody, evidenceDigest };
    await createJSON(stateDir, "catalog-custody", final);
    check(await verifyCustody(catalog, path("initial")) === evidenceDigest);
    await createJSON(dir, "config", config(hashJson(final)));
    const result = await io.command("managed-install-cli", ["--action", "intent", "--config", cfg]);
    const intent = await read(state("installation"));
    check(result.action === "intent" && result.commitment === hashJson(await read(cfg)) &&
      result.commitment === intent.commitment && result.planDigest === intent.planDigest);
    await createJSON(dir, "capture-time", { at: Date.now() });
  }, evidence(path("empty"), inventory, catalog, cfg, state("installation"), path("capture-time")));

  const intent = await read(state("installation")), resources = object(intent.plan).resources;
  const commitment = bytes32(intent.commitment), planDigest = bytes32(intent.planDigest);
  check(object(intent.plan).stack === prefix && Array.isArray(resources) && resources.length === 9 &&
    resources.every(item => object(item).action === "create"));
  const machine = async (operation: string) => {
    const result = await io.command("launch-managed-login", ["--installation", installationId, operation,
      "--login-project", projectId, "--config", cfg, "--commitment", commitment, "--project", automationProject,
      ...(operation === "seal" ? records.custody : [])]);
    if (operation === "seal") {
      check(result.ok === true && result.command === operation && result.keyRemoved === true &&
        result.commandProcesses === "stopped" && result.digest === hashJson(await read(state("sealed"))));
    } else {
      check(result.action === operation && result.commitment === commitment);
      await remember(dir, operation + "-1", { action: operation, commitment, targetDigest: bytes32(result.targetDigest) });
    }
  };
  const stamp = Number((await read(path("capture-time"))).at), validUntilMs = stamp + 30 * 86400_000;
  const folder = "/services/" + prefix, secretPath = folder + "/automation";
  const locations = Object.fromEntries(SECRET_ROLES.map(role => [role, {
    secretPath: ["PIRATE_WIZARD_STATE_PASSWORD", "ACRCLOUD_CATALOG_TOKEN"].includes(role) ? secretPath : folder + "/bootstrap",
    secretName: role === "CLOUDFLARE_API_TOKEN" ? "CLOUDFLARE_CREATE_TOKEN" : role,
  }]));
  const bootstrap = parseBootstrapPlan({
    schema: "pirate.managed-bootstrap-plan/1", operation: "deploy", config: cfg, commitment, planDigest,
    target: { accountId, bootstrapTokenId, prefix, profileHash, packageDir, stateDir, bindingDigest: proof.binding },
    validUntilMs, secrets: { siteUrl: "https://app.infisical.com", projectId, automationProjectId: automationProject,
      environment: "staging", locations },
  });
  const approval = hashJson(bootstrap);
  const actions = ["recover", "init", "seal", "attach", "health"];
  const grants = actions.map(operation => ({
    at: { secretName: "MANAGED_ACCESS_APPROVAL_" + operation.toUpperCase(), secretPath },
    value: { scope: "existing-only", commitment, projectId: automationProject, cloudTokenId, validUntilMs,
      targetDigest: hashJson({ accountId, prefix, profileHash, packageDir, bindingDigest: proof.binding, operation }) },
  }));
  const review = { review: p.review, installationId, community: ctx.community, proof, project: binding.projectId, bucket: binding.bucketId,
    emptyCatalogReadback: hashJson(await read(path("empty"))), otherCatalogs: (await source("others")).otherCatalogs,
    catalogDigest: hashJson(await read(catalog)), evidenceDigest: (await read(catalog)).evidenceDigest,
    resources, commitment, planDigest, bootstrap, approval, grants };
  await step("plan", "once", async () => {
    await createJSON(dir, "bootstrap", bootstrap);
    await createJSON(dir, "review", review);
  }, evidence(path("bootstrap"), path("review")));
  await step("review", "repeat", async () => {
    const digest = hashJson(review);
    io.notice("Compare digests, the dedicated empty catalog, other writers, all nine resources, bootstrap plan and grants.");
    check(await io.approve("deployment-review", digest, review) === digest);
    check(await verifyCustody(catalog, cfg) === review.evidenceDigest);
  });
  await step("deploy", "recover", async recovering => {
    if (recovering) {
      const claim = await read(state("bootstrap-dispatch"));
      check(claim.commitment === commitment && claim.approval === approval && claim.planDigest === planDigest);
    } else {
      check(Date.now() >= stamp && Date.now() - stamp <= 15 * 60_000);
      const result = await io.command("launch-deploy", ["--plan", path("bootstrap"), "--approval", approval,
        "--commitment", commitment]);
      check(result.action === "deploy" && result.commitment === commitment && result.planDigest === planDigest &&
        result.approval === approval);
    }
    await createJSON(dir, "dispatch-result", { recovering });
  }, evidence(path("dispatch-result")));
  io.notice("After deployment verification revoke the creation token (guide 1402).");

  // Only the existing signed-in profile can create these exact values.
  // A held write, an existing name or incomplete readback needs administrator review.
  for (const [i, grant] of grants.entries()) {
    await step("approval-" + actions[i], "once", async () => {
      const store = await io.approvals(p);
      check(!await store.has(grant.at));
      const value = JSON.stringify(grant.value);
      await store.create(grant.at, value);
      const saved = await store.read(grant.at);
      check(saved.version === 1 && saved.value === value);
    });
  }
  if ((await read(path("dispatch-result"))).recovering)
    await step("recover", "repeat", async () => machine("recover"));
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
    await remember(dir, "journal-check", { publishing: result.publishing, recognition: result.recognition });
    io.notice("The journal verified both empty databases (guide 1451).");
  }, evidence(path("journal-check")));
  await step("init", "repeat", async () => machine("init"));
  await step("seal", "once", async () => machine("seal"), evidence(state("sealed")));
  const packet = await read(state("sealed")), sealDigest = hashJson(packet);
  check(packet.commitment === commitment);
  const receiver = { schema: "pirate.attended-managed-import/1", installationId,
    managedInputsFile: p.state + "/service/service-secrets/managed-inputs.json",
    inputsTrust: { keyId: inputsTrust.keyId, spki: inputsTrust.spki }, planDigest: install.planDigest,
    registrationHash: tx, credential: reference, sealDigest };
  const handback = hashJson(receiver);
  await step("receiver", "once", async () => {
    await createJSON(dir, "receiver", receiver);
  }, evidence(path("receiver")));
  await step("receiver-review", "repeat", async () => {
    io.notice("Compare every receiver field with the independent host records.");
    check(await io.approve("receiver-review", handback, receiver) === handback);
  });
  await step("stage", "once", async () => {
    const result = await io.host(p, "stage", { receiver, packet });
    check(result.sealDigest === sealDigest && result.admitted === false);
  });
  await step("receipt", "repeat", async () => {
    io.notice("Owner may select Review limits. Wait for the saved receipt before approval 3 (guide 1496).");
    for (let n = 0; n <= 5; n++) {
      const receipt = await io.host(p, "receipt", { receiver, packet });
      if (receipt.error === "install_receipt_unavailable" && n < 5) {
        await io.wait(60_000);
        continue;
      }
      check(receipt.commitment === commitment && receipt.handbackDigest === handback && receipt.sealDigest === sealDigest &&
        receipt.recordDigest === hashJson(packet.record) && receipt.credentialDigest === hashJson(reference));
      await remember(stateDir, "delivery", receipt);
      const pending = await io.host(p, "before-approval");
      check(pending.pending === true);
      return;
    }
  }, evidence(state("delivery")));
  const active = "web2-publishing-activation";
  await step("activation", "repeat", async () => {
    io.notice("Receipt saved. Compare limits with the accepted terms before owner approval 3. Hold approval 4.");
    for (let n = 0; n <= 300; n++) {
      const records = await io.host(p, "activation");
      if (records.waiting === true && n < 300) {
        await io.wait(3000);
        continue;
      }
      await remember(stateDir, active, object(records.activation));
      await remember(stateDir, active + "-applied", object(records.applied));
      return;
    }
  }, evidence(state(active), state(active + "-applied")));
  await step("attach", "once", async () => machine("attach"), evidence(path("attach-1")));
  await step("health", "repeat", async () => machine("health"), evidence(path("health-1")));
  io.notice("Publishing health confirmed. Revoke the creation token. Continue at guide 1529 before approval 4.");
}
