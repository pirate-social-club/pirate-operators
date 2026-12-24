import { join } from "node:path";
import { mkdir, readdir, rename } from "node:fs/promises";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import { createJSON, hash } from "../deploy/linux/backend-state.ts";
import { SECRET_ROLES, parseBootstrapPlan } from "./launch-deploy.ts";
import { check, evidence, fresh, read, remember, type Context } from "./launch-break-inputs.ts";
import { withBreakJournal } from "./launch-break-journal.ts";
import { comparisons, assertVacant, sameAccount, resourcesFor, windowOpen } from "./launch-break-rules.ts";
import { freshLook } from "./launch-break-approvals.ts";
import { withInstallationState } from "./managed-web2-operations.ts";

type Row = Record<string, unknown>;
export type Records = { proof: { trust: string; registration: string; binding: string; body: string };
  custody: string[]; reference: Row; install: Row; tx: string; hostTrust: Row; early: Promise<Early | null> };
type Early = { folder: string; stamp: number };
/** Evidence older than this when it is needed is captured again. */
const EARLY_MS = 5 * 60_000;

async function capture(ctx: Context, args: string[]) {
  const result = await ctx.io.command("launch-evidence-capture", args, ctx.plan);
  check(result.ok === true);
  return result;
}
const custodyOf = ({ plan: p }: Context, profileHash: unknown, binding: Row) => ({
  schema: "pirate.managed-catalog-custody/1", accountId: p.accountId, installationId: p.site, profileHash, binding,
  writer: p.prefix + "-recognition", httpWriters: [], scheduledWriters: [], queueWriters: [], externalWriters: [] });

/** The empty catalog and all Workers of the account, read while the program
 * exports, signs and packages. The package has no digest yet, so another one
 * stands in for it: a digest of zeros is refused. The files do not name it, and
 * they are checked against the real one later. Null when a capture was refused: it is then made again in its place. */
export async function earlyEvidence(ctx: Context): Promise<Early | null> {
  const { plan: p, dir, source } = ctx, folder = join(dir, "early-" + fresh()), at = (name: string) => join(folder, name + ".json");
  try {
    const binding = await source("binding"), standIn = hashJson("no package yet"), custody = custodyOf(ctx, standIn, binding);
    await mkdir(folder, { mode: 0o700 });
    await createJSON(folder, "candidate", custody);
    await createJSON(folder, "initial", { profileHash: standIn, stateDir: join(dir, "state"), accountId: p.accountId, installationId: p.site,
      custody: { bindingDigest: hashJson(binding), writers: [custody.writer], inventoryDigest: standIn } });
    const stamp = Date.now();
    const results = await Promise.allSettled([
      capture(ctx, ["catalog", "--binding", p.pins.binding.path, "--output", at("empty")]),
      capture(ctx, ["inventory", "--config", at("initial"), "--custody", at("candidate"), "--others", p.pins.others.path, "--output", at("inventory")])
        .then(report => check(report.phase === "before_deploy")),
    ]);
    return results.every(result => result.status === "fulfilled") ? { folder, stamp } : null;
  } catch { return null; }
}

export async function dispatch(ctx: Context, records: Records) {
  const { plan: p, path, dir, source, step, io } = ctx;
  const { site: installationId, prefix, accountId, projectId, automationProject, bootstrapTokenId, cloudTokenId } = p;
  const { proof, install, reference, tx, hostTrust } = records;
  const stateDir = join(dir, "state"), state = (name: string) => join(stateDir, name + ".json");
  const { profileHash } = await read(path("profile")), { draftDigest } = await read(path("draft"));
  const binding = await source("binding"), inputsTrust = await source("inputsTrust");
  const packageDir = join(dir, "package", "deployment"), writer = prefix + "-recognition";
  const registration = object((await source("request")).target);
  check(typeof registration.prefix === "string" && registration.prefix && typeof registration.accountId === "string");
  const registrationWorker = registration.accountId === accountId ? registration.prefix : null;
  const base = { packageDir, stateDir, profileHash, accountId, cloudTokenId, bootstrapTokenId, installationId,
    registrationDigest: proof.registration, serviceTrust: await source("serviceTrust"), hostTrust, inputsTrust,
    publisherPolicy: await source("policy"), planId: install.planId, planDigest: install.planDigest, draftDigest,
    confirmation: "included" };
  const config = (inventoryDigest: string) => ({ ...base,
    custody: { bindingDigest: proof.binding, writers: [writer], inventoryDigest } });
  const custody = custodyOf(ctx, profileHash, binding);
  const inventory = path("inventory"), catalog = state("catalog-custody"), cfg = path("config");
  async function verifyCustody(file: string, target: string) {
    const report = await io.command("launch-journal-values", ["custody", "--config", target, "--custody", file,
      "--readback", p.pins.catalog.path, "--inventory", inventory]);
    check(report.ok === true && report.phase === "before_deploy");
    check(hashJson(report.otherCatalogs) === hashJson((await source("others")).otherCatalogs));
    return bytes32(report.evidenceDigest);
  }

  const claim = state("bootstrap-dispatch"), file = path("bootstrap"), result = path("dispatch-result");
  const folder = "/services/" + prefix, secretPath = folder + "/automation";
  const locations = Object.fromEntries(SECRET_ROLES.map(role => [role, {
    secretPath: ["PIRATE_WIZARD_STATE_PASSWORD", "ACRCLOUD_CATALOG_TOKEN"].includes(role) ? secretPath : folder + "/bootstrap",
    secretName: role === "CLOUDFLARE_API_TOKEN" ? "CLOUDFLARE_CREATE_TOKEN" : role,
  }]));
  const template = { schema: "pirate.managed-bootstrap-plan/1", operation: "deploy", config: cfg,
    target: { accountId, bootstrapTokenId, prefix, packageDir, stateDir, bindingDigest: proof.binding },
    secrets: { siteUrl: "https://app.infisical.com", projectId, automationProjectId: automationProject,
      environment: "staging", locations } };
  const bootstrap = (commitment: unknown, planDigest: unknown, stamp: number) => ({ ...template,
    target: { ...template.target, profileHash }, commitment, planDigest, validUntilMs: stamp + 7200000 });
  const cloud = resourcesFor(prefix);
  const verify = async () => {
    const log = comparisons(dir);
    const intent = await read(state("installation"));
    const planDigest = hashJson(cloud), commitment = bytes32(intent.commitment);
    const checked = config(hashJson(await read(catalog)));
    log.compare("config", "pinned+verified-records", checked, "config-file", await read(cfg));
    log.compare("intent", "stock-create-only+checked-config", { commitment: hashJson(checked), planDigest, plan: cloud },
      "installation", intent);
    const stamp = Number((await read(path("capture-time"))).at);
    const raw = await read(file);
    log.compare("deployment", "pinned+intent+clock", bootstrap(commitment, planDigest, stamp), "bootstrap", raw);
    return { log, stamp, commitment, planDigest, approval: hashJson(parseBootstrapPlan(raw)) };
  };
  /** An intent of older tools has no marker, so it counts as created. */
  const mayHaveCreated = async () => {
    const files = await readdir(stateDir);
    if (!files.includes("deploy-intent.json")) return false;
    const intent = await read(state("deploy-intent"));
    return intent.phase !== "dispatching" || intent.marksCreation !== true || files.includes("creation-began.json");
  };
  await step("inventory-to-dispatch", "recover", async recovering => {
    // The deployment saves its intent, and then a marker directly before it creates
    // anything. Without them nothing was created, and it begins again.
    if (await mayHaveCreated()) {
      check(recovering);
      const { commitment, planDigest, approval } = await verify();
      const sent = await read(claim);
      check(sent.commitment === commitment && sent.approval === approval && sent.planDigest === planDigest);
      if (!(await readdir(dir)).includes("dispatch-result.json")) await createJSON(dir, "dispatch-result", { recovering: true });
      return;
    }
    // Everything is kept, in the folder of the next attempt. A power cut can also
    // leave files that never got their name.
    const movable = async () => {
      const files = await readdir(stateDir);
      check(files.every(name => ["catalog-custody.json", "installation.json", "bootstrap-dispatch.json", "bootstrap-outcome.json", "deploy-intent.json"].includes(name) ||
        name.startsWith(".unfinished-") || /^deploy-intent\.json\.\d+\.\d+\.tmp$/.test(name)));
      return files;
    };
    if ((await movable()).includes("bootstrap-dispatch.json")) {
      check(recovering);
      io.notice("The last deployment stopped before it created anything. It begins again, with new captures.");
    }
    const existing = await readdir(dir);
    check(!existing.includes("dispatch-result.json"));
    const number = existing.filter(n => /^attempt-[0-9]+$/.test(n)).length + 1;
    const attempt = join(dir, "attempt-" + number);
    await mkdir(attempt, { mode: 0o700 });
    await withBreakJournal(attempt, hash(p.review), async run => {
      await run("inventory", "once", async () => {
        io.notice("Prove that nobody else writes to the catalog. Fresh catalog and inventory attempt " + number);
        // A deployment that outlived its program holds this lock. Later it finds
        // other files than it was started with, and refuses.
        await withInstallationState(stateDir, async () => {
          check(!await mayHaveCreated());
          // Read again: that deployment may have added files until now.
          for (const name of await movable()) await rename(join(stateDir, name), join(attempt, "previous-" + name));
        });
        for (const name of ["capture-time", "config", "inventory", "candidate", "initial", "empty", "bootstrap"])
          if (existing.includes(name + ".json")) await rename(path(name), join(attempt, "previous-" + name + ".json"));
        const saved = await records.early, recent = saved && Date.now() - saved.stamp < EARLY_MS;
        const early = recent && sameAccount(await read(join(saved.folder, "inventory.json")),
          await capture(ctx, ["names", "--account", accountId]), registrationWorker) ? saved : null;
        if (recent && !early) io.notice("The Workers of the account changed while the program signed. They are read again.");
        await createJSON(dir, "capture-time", { at: early?.stamp ?? Date.now() });
        await createJSON(dir, "initial", config("0x" + "0".repeat(64)));
        await createJSON(dir, "candidate", custody);
        // Re-probe the empty catalog. The signed binding still requires its original readback.
        if (early) for (const name of ["empty", "inventory"]) await rename(join(early.folder, name + ".json"), path(name));
        else {
          await capture(ctx, ["catalog", "--binding", p.pins.binding.path, "--output", path("empty")]);
          const report = await capture(ctx, ["inventory", "--config", path("initial"), "--custody", path("candidate"),
            "--others", p.pins.others.path, "--output", inventory]);
          check(report.phase === "before_deploy");
        }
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
        check(captured.writer === writer && hashJson(captured.otherCatalogs) === hashJson((await source("others")).otherCatalogs));
      }, evidence(path("empty"), inventory, catalog, cfg, state("installation"), path("capture-time")));
      await run("plan", "once", async () => {
        io.notice("Deploy once. Compare the exact bootstrap plan.");
        const intent = await read(state("installation"));
        await createJSON(dir, "bootstrap", bootstrap(intent.commitment, intent.planDigest,
          Number((await read(path("capture-time"))).at)));
      }, evidence(file));
      const { log, commitment, planDigest, approval, stamp } = await verify();
      await run("review", "once", async () => {
        io.notice("Deploy once. Require fresh custody and absence of all resource names.");
        check(await verifyCustody(catalog, cfg) === (await read(catalog)).evidenceDigest);
        const names = await capture(ctx, ["names", "--account", accountId]);
        assertVacant(cloud, object(names.names));
        if (!sameAccount(await read(inventory), names, registrationWorker)) {
          io.notice("The Workers of the account changed again. Nothing was deployed. Start the same command again: it reads them anew.");
          check(false);
        }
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
        check(now >= stamp && now - stamp <= 900000);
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
  return { commitment, planDigest, recovering: (await read(result)).recovering === true };
}
