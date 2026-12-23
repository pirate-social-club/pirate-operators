import { join } from "node:path";
import { mkdir, readdir, rename } from "node:fs/promises";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import { createJSON, hash } from "../deploy/linux/backend-state.ts";
import { SECRET_ROLES, parseBootstrapPlan } from "./launch-deploy.ts";
import { check, evidence, read, remember, type Context } from "./launch-break-inputs.ts";
import { withBreakJournal } from "./launch-break-journal.ts";
import { comparisons, assertVacant, resourcesFor, windowOpen } from "./launch-break-rules.ts";
import { freshLook } from "./launch-break-approvals.ts";

type Row = Record<string, unknown>;
export type Records = { proof: { trust: string; registration: string; binding: string; body: string };
  custody: string[]; reference: Row; install: Row; tx: string; hostTrust: Row };

export async function dispatch(ctx: Context, records: Records) {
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
    check(hashJson(report.otherCatalogs) === hashJson((await source("others")).otherCatalogs));
    return bytes32(report.evidenceDigest);
  }

  const claim = state("bootstrap-dispatch"), file = path("bootstrap"), result = path("dispatch-result");
  const fixed = object(p.rules.fixed), reviewed = object(p.rules.catalog);
  const folder = "/services/" + prefix, secretPath = folder + "/automation";
  const locations = Object.fromEntries(SECRET_ROLES.map(role => [role, {
    secretPath: ["PIRATE_WIZARD_STATE_PASSWORD", "ACRCLOUD_CATALOG_TOKEN"].includes(role) ? secretPath : folder + "/bootstrap",
    secretName: role === "CLOUDFLARE_API_TOKEN" ? "CLOUDFLARE_CREATE_TOKEN" : role,
  }]));
  const template = { schema: "pirate.managed-bootstrap-plan/1", operation: "deploy", config: cfg,
    target: { accountId, bootstrapTokenId, prefix, packageDir, stateDir, bindingDigest: proof.binding },
    secrets: { siteUrl: "https://app.infisical.com", projectId, automationProjectId: automationProject,
      environment: "staging", locations } };
  const expected = (commitment: string, planDigest: string, validUntilMs: number) => {
    const sealed = object(p.rules.bootstrap);
    return { ...sealed, target: { ...object(sealed.target), profileHash }, commitment, planDigest, validUntilMs };
  };
  const verify = async () => {
    const log = comparisons(dir);
    const intent = await read(state("installation"));
    const planDigest = hashJson(p.rules.cloud), commitment = bytes32(intent.commitment);
    const checked = { ...fixed, profileHash, registrationDigest: proof.registration, planId: install.planId,
      planDigest: install.planDigest, draftDigest, custody: { bindingDigest: reviewed.bindingDigest,
        writers: [reviewed.writer], inventoryDigest: hashJson(await read(catalog)) } };
    log.compare("config", "sealed+verified-records", checked, "config-file", await read(cfg));
    log.compare("intent", "sealed+checked-config", { commitment: hashJson(checked), planDigest, plan: p.rules.cloud },
      "installation", intent);
    log.compare("bootstrap-template", "seal", p.rules.bootstrap, "deployment-contract", template);
    const stamp = Number((await read(path("capture-time"))).at);
    const raw = await read(file);
    log.compare("deployment", "sealed+intent+clock", expected(commitment, planDigest, stamp + 7200000), "bootstrap", raw);
    return { log, stamp, commitment, planDigest, approval: hashJson(parseBootstrapPlan(raw)) };
  };
  await step("inventory-to-dispatch", "recover", async recovering => {
    const files = await readdir(stateDir);
    if (files.includes("bootstrap-dispatch.json")) {
      check(recovering);
      const { commitment, planDigest, approval } = await verify();
      const sent = await read(claim);
      check(sent.commitment === commitment && sent.approval === approval && sent.planDigest === planDigest);
      if (!(await readdir(dir)).includes("dispatch-result.json")) await createJSON(dir, "dispatch-result", { recovering: true });
      return;
    }
    // The stock exclusive dispatch file is never moved or deleted. Preserve
    // unfinished local inputs before a fresh numbered inventory attempt.
    check(files.every(name => ["catalog-custody.json", "installation.json"].includes(name)));
    const existing = await readdir(dir);
    check(!existing.includes("dispatch-result.json"));
    const number = existing.filter(n => /^attempt-[0-9]+$/.test(n)).length + 1;
    const attempt = join(dir, "attempt-" + number);
    await mkdir(attempt, { mode: 0o700 });
    await withBreakJournal(attempt, hash(p.review), async run => {
      await run("inventory", "once", async () => {
        io.notice("Prove that nobody else writes to the catalog. Fresh catalog and inventory attempt " + number);
        for (const name of files) await rename(join(stateDir, name), join(attempt, "previous-" + name));
        for (const name of ["capture-time", "config", "inventory", "candidate", "initial", "empty", "bootstrap"])
          if (existing.includes(name + ".json")) await rename(path(name), join(attempt, "previous-" + name + ".json"));
        await createJSON(dir, "capture-time", { at: Date.now() });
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
        const captured = await read(inventory);
        check(captured.writer === reviewed.writer && hashJson(captured.otherCatalogs) === hashJson(object(reviewed.others).otherCatalogs));
      }, evidence(path("empty"), inventory, catalog, cfg, state("installation"), path("capture-time")));
      await run("plan", "once", async () => {
        io.notice("Deploy once. Compare the exact bootstrap plan.");
        const intent = await read(state("installation"));
        const validUntilMs = Number((await read(path("capture-time"))).at) + 7200000;
        await createJSON(dir, "bootstrap", { ...template, target: { ...template.target, profileHash },
          validUntilMs, commitment: intent.commitment, planDigest: intent.planDigest });
      }, evidence(file));
      const { log, commitment, planDigest, approval, stamp } = await verify();
      await run("review", "once", async () => {
        io.notice("Deploy once. Require fresh custody and absence of all resource names.");
        check(await verifyCustody(catalog, cfg) === (await read(catalog)).evidenceDigest);
        const names = await capture(["names", "--account", accountId]);
        assertVacant(resourcesFor(prefix), object(names.names));
        await createJSON(attempt, "comparisons", { rows: log.rows, vacant: true, accountDigest: hashJson(names.names) });
      });
      await run("deploy", "once", async () => {
        io.notice("Deploy once. Running launch-deploy.");
        const reply = await io.command("launch-deploy", ["--plan", file, "--approval", approval, "--commitment", commitment]);
        check(reply.action === "deploy" && reply.commitment === commitment && reply.planDigest === planDigest &&
          reply.approval === approval);
        await createJSON(dir, "dispatch-result", { recovering: false });
      }, undefined, async () => {
        windowOpen(await source("terms"));
        freshLook(ctx.look, true);
        const now = Date.now();
        check(now >= stamp && now - stamp <= Number(reviewed.maxAgeMs));
        for (const name of ["empty", "inventory"]) {
          const list = (await read(path(name))).reads;
          check(Array.isArray(list) && list.length && list.every(entry => {
            const t = object(entry).capturedAtMs;
            return typeof t === "number" && t >= stamp && t <= now;
          }));
        }
        check((await verify()).approval === approval);
      });
    });
  }, evidence(result, claim, cfg, file, inventory, catalog, state("installation"), path("capture-time")));
  const { commitment, planDigest } = await verify();
  return { commitment, planDigest, capture, recovering: (await read(result)).recovering === true };
}
