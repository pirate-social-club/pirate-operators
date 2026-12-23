// Operator entry point for the attended handoff after arming. No owner actions.
import { mkdir, rename, lstat } from "node:fs/promises";
import { join } from "node:path";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { pinnedJSON } from "./launch-cli.ts";
import { check, evidence, fresh, parsePlan, read, remember, sha, sources, type Ports, type Source } from "./launch-break-inputs.ts";
import { withBreakJournal, type Step } from "./launch-break-journal.ts";
import { terminal } from "./launch-break-terminal.ts";
import { comparisons, verifyHost, verifySelection, windowOpen } from "./launch-break-rules.ts";
import { freshLook, recordLook, validateLook } from "./launch-break-approvals.ts";
import { deliver } from "./launch-break-delivery.ts";

const section = "Approval 2, Install on this server";
const closeRegistration = section + '. To close registration from the tested release tools, use ' +
  'node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"';
const sections: Record<string, string> = {
  registration: section, disarm: section, inclusion: section, export: "Export the registration",
  "registration-input": "Sign the registration", "sign-registration": "Sign the registration",
  "recognition-input": "Sign the recognition settings", "sign-recognition": "Sign the recognition settings",
  "package-id": "Build the package", package: "Build the package",
  "inventory-to-dispatch": "Prove that nobody else writes to the catalog, then Deploy once",
  deployment: "Deploy once", recover: "Deploy once", databases: "Initialize and seal",
  init: "Initialize and seal", seal: "Initialize and seal", receiver: "Stage the packet", stage: "Stage the packet",
  receipt: "Approval 3, Turn on publishing", activation: "Attach and check health",
  attach: "Attach and check health", health: "Attach and check health",
};

export async function runBreak(file: string, pin: string, ports: Ports, lookFile: string, lookPin: string, checkOnly = false) {
  const io: Ports = { ...ports, async host(p, action, data) {
    for (let retry = 0; ; retry++) {
      const reply = await ports.host(p, action, data);
      if (reply.connectionLost !== true) return reply;
      check(action !== "stage" && retry < 10);
      ports.notice(checkOnly ? "Pre-arm SSH read interrupted. Retrying." :
        "Host read interrupted. Retrying. If registration may be open, see " + closeRegistration);
      await ports.wait(3000);
    }
  } };
  if (!checkOnly) io.notice("Registration may be open. " + closeRegistration);
  const plan = parsePlan(await pinnedJSON(file, pin)), { pins, site, review } = plan;
  const source = (key: Source) => pinnedJSON(pins[key].path, pins[key].sha256);
  const request = await source("request"), selection = object(request.selection);
  const root = request.journal;
  check(typeof root === "string" && selection.hostInstallationId === site);
  const preview = await read(join(root, "preview.json")), binding = object(preview.binding);
  check(hashJson(preview) === review && binding.hostInstallationId === site);
  const community = bytes32(binding.communityId);
  const dir = join(root, "publishing-break");
  if (checkOnly) {
    const look = validateLook(await pinnedJSON(lookFile, lookPin), pin, 1, null, 0);
    freshLook(look, true);
    for (const key of sources) if (key !== "workers") await source(key);
    await verifySelection({ plan, io, dir, source, community }, binding, selection, comparisons());
    windowOpen(await source("terms"));
    const probe = await io.host(plan, "registration");
    check(probe.state === "waiting");
    io.notice("Inputs checked. The server reports waiting. Operator account ID not compared.");
    return;
  }
  await mkdir(dir, { mode: 0o700, recursive: true });
  const path = (name: string) => join(dir, name + ".json");
  await withBreakJournal(dir, pin, async journal => {
    const step: Step = async (name, policy, act, digest, before) => {
      try {
        await journal(name, policy, async recovering => {
          io.notice("Starting " + name + ". See " + (name === "disarm" ? closeRegistration :
            (sections[name] ?? "Initialize and seal") + "."));
          await act(recovering);
          io.notice("Checked " + name + (name === "disarm" ? ". Completed " + closeRegistration : ""));
        }, digest, before);
      } catch (error) {
        io.notice("Stop at " + name + ". Preserve the journal. See " +
          (name === "disarm" || name === "registration" ? closeRegistration : (sections[name] ?? "Initialize and seal") + "."));
        if (name.startsWith("approval-"))
          io.notice("Have the Infisical administrator check permissions and the saved value. Do not overwrite it.");
        throw error;
      }
    };
    const look = await recordLook(dir, pin, lookFile, lookPin);
    const ctx = { plan, io, step, dir, path, source, community, look };
    const audit = comparisons(dir);
    const rules = plan.rules;
    io.notice("Operator account ID not compared. Verify the reviewed CLI profile and administrator statement.");
    await verifySelection(ctx, binding, selection, audit);
    await step("registration", "repeat", async () => {
      for (let n = 0; ; n++) {
        if (n % 60 === 0) io.notice("Registration may be open. " + closeRegistration);
        const current = await io.host(plan, "registration");
        if (current.state === "consumed") {
          check(current.enrollmentId === binding.enrollmentId);
          await remember(dir, "transaction", { hash: bytes32(current.transactionHash) });
          return;
        }
        check(current.state === "waiting");
        await io.wait(3000);
      }
    }, evidence(path("transaction")));
    const origin = async (action: string) => {
      await source("request");
      return io.command("enrollment-origin-cli", [action, pins.request.path, review]);
    };
    await step("disarm", "repeat", async () => {
      const closed = await origin("disarm");
      check(closed.review === review && (closed.phase === "contained" || closed.phase === "closed"));
    });
    io.notice('Checking inclusion with node harness/enrollment-origin-cli.ts observe-inclusion "$REQUEST" "$REVIEW"');
    const tx = (await read(path("transaction"))).hash;
    const observe = async () => {
      for (let n = 0; n <= 15; n++) {
        const row = await origin("observe-inclusion");
        if (row.error === "registration_inclusion_unconfirmed" && n < 15) {
          await io.wait(60_000);
          continue;
        }
        check(row.review === review && row.phase === "included" && typeof row.inclusionFile === "string" &&
          /^inclusion(?:-[0-9]+)?\.json$/.test(row.inclusionFile));
        const witness = await read(join(root, row.inclusionFile));
        check(witness.transactionHash === tx && witness.communityId === community && witness.review === review);
        await remember(dir, "witness-" + row.inclusionFile.slice(0, -5), witness);
        return witness;
      }
      throw Error("inclusion_pending");
    };
    await step("inclusion", "repeat", async () => {
      if (!await lstat(path("first-witness")).catch(e => { if (e.code !== "ENOENT") throw e; }))
        await createJSON(dir, "first-witness", await observe());
    }, evidence(path("first-witness")));
    for (const key of sources) if (key !== "workers") await source(key);
    await step("export", "repeat", async () => {
      const previous = await lstat(path("records")).catch(e => { if (e.code !== "ENOENT") throw e; });
      if (previous) await rename(path("records"), path(fresh() + "-previous-export"));
      let observation = previous ? await observe() : await read(path("first-witness"));
      for (let n = 0; n < 5; n++) {
        const records = await io.host(plan, "records"), input = object(records.input);
        const rpc = new URL(String(object(input.deployment).rpcUrl));
        check(rpc.origin === plan.rpcOrigin && !rpc.username && !rpc.password && !rpc.search && !rpc.hash);
        const attempt = fresh(), result = path(attempt + "-original");
        const inputFile = path(attempt);
        await createJSON(dir, attempt, input);
        const witness = path(attempt + "-witness");
        await createJSON(dir, attempt + "-witness", observation);
        const report = await io.command("launch-registration-export", ["--confirmation", "included",
          "--input", inputFile, "--input-sha256", await sha(inputFile),
          "--policy", pins.policy.path, "--policy-sha256", pins.policy.sha256,
          "--observation", witness, "--observation-sha256", await sha(witness), "--output", result]);
        if (report.error === "registration_export_observation_changed" && n < 4) {
          await io.wait(60_000);
          observation = await observe();
          continue;
        }
        check(report.ok === true && report.fileSha256 === await sha(result) && report.includedBlock !== undefined &&
          report.rpcOrigin === plan.rpcOrigin && report.communityId === community && report.transactionHash === tx &&
          object(input.enrollment).enrollmentId === binding.enrollmentId && object(input.plan).uri === binding.configUri &&
          hashJson(object(input.plan).config) === hashJson(object(selection.preparation).config));
        await remember(dir, "records", { input, plan: object(records.plan), original: object(records.original),
          registrationOriginal: await read(result), observation });
        return;
      }
    }, evidence(path("records")));
    const records = await read(path("records")), input = object(records.input), install = object(records.plan);
    const used = object(records.observation);
    check(used.transactionHash === tx && used.communityId === community && used.review === review);
    await remember(dir, "observation", used);
    const host = verifyHost(ctx, records, binding, selection, audit);
    check(object(records.registrationOriginal).transactionHash === tx);
    await remember(dir, "registration-input", input);

    const config = object(object(input.plan).config), { controller, publisher } = config;
    const terms = await source("terms"), credential = await source("credential");
    const grant = { limits: terms.limits, validFrom: terms.validFrom, expiresAt: terms.expiresAt };
    const reference = { keyReference: credential.ref, generation: credential.generation, sha256: credential.sha256 };
    const roles = await source("rolePlan");
    check(roles.prefix === plan.prefix && roles.projectId === plan.projectId &&
      roles.automationProjectId === plan.automationProject &&
      (roles.siteUrl ?? "https://app.infisical.com") === "https://app.infisical.com" &&
      (roles.environment ?? "staging") === "staging");
    const custody = ["--role-plan", pins.rolePlan.path, "--role-plan-digest", hashJson(roles),
      "--identities", pins.identities.path, "--identities-sha256", pins.identities.sha256];
    const termsArgs = ["--terms", pins.terms.path, "--terms-sha256", pins.terms.sha256, "--terms-digest", hashJson(terms)];
    const trust = pins.serviceTrust.path;
    const sign = async (action: string, args: string[]) => {
      const output = path("signed-" + action);
      await createJSON(dir, "sent-sign-" + action, { review });
      const reply = await io.command("launch-key-custody", [action, ...custody, "--trust", trust, ...args, "--output", output]);
      check(reply.ok === true && reply.command === action && reply.keyRemoved === true &&
        reply.commandProcesses === "stopped" && reply.digest === hashJson(await read(output)));
    };
    const signed = path("signed-registration"), body = path("recognition");
    await step("registration-input", "repeat", async () => {
      await remember(dir, "registration", {
        schema: "pirate.managed-registration-input/1", admissionReference: plan.admission, deployment: input.deployment,
        scope: { enrollmentId: binding.enrollmentId, hostInstallationId: site, controller, ownerWallet: controller,
          policy: object(config.policies).admission, publisher },
        grant, configurationSha256: hashJson(config), registrationOriginal: records.registrationOriginal,
        custody: { keyReference: "publisher", generation: 1 }, credential: reference,
        moderation: { budgetPeriod: plan.period, requestCap: terms.requestCap },
      });
    }, evidence(path("registration")));
    await step("sign-registration", "recover", async uncertain => {
      const expected = { schema: "pirate.managed-registration-input/1", admissionReference: plan.admission,
        deployment: object(host.draft).deployment, scope: { enrollmentId: binding.enrollmentId, hostInstallationId: plan.site,
          controller: rules.owner, ownerWallet: rules.owner, policy: rules.policy, publisher: rules.publisher },
        grant: { limits: terms.limits, validFrom: terms.validFrom, expiresAt: terms.expiresAt },
        configurationSha256: hashJson(object(selection.preparation).config), registrationOriginal: records.registrationOriginal,
        custody: { keyReference: "publisher", generation: 1 }, credential: object(rules.receiver).credential,
        moderation: { budgetPeriod: plan.period, requestCap: terms.requestCap } };
      audit.compare("registration", "seal+host+terms+export", expected, "issuer-input", await read(path("registration")));
      windowOpen(terms);
      const comparison = await io.command("launch-terms", ["registration", ...termsArgs,
        "--registration", path("registration"), "--registration-sha256", await sha(path("registration"))]);
      check(comparison.ok === true && comparison.termsDigest === hashJson(terms));
      await remember(dir, "registration-comparisons", { rows: audit.rows });
      if (!uncertain || !await lstat(path("sent-sign-registration")).catch(e => { if (e.code !== "ENOENT") throw e; }))
        await sign("registration", ["--input", path("registration")]);
      else io.notice("Do not sign again. Check issuer key cleanup and verify the saved output.");
      const output = await read(signed);
      const verified = await io.command("managed-registration-cli", ["verify", "--record", signed, "--trust", trust]);
      check(verified.ok === true && verified.command === "verify" && verified.communityId === community &&
        verified.recordDigest === hashJson(output) &&
        hashJson(output.body) === hashJson(io.registration(expected, await source("serviceTrust"))));
    }, evidence(signed));
    const registration = await read(signed), services = await source("services"), values = await source("values");
    const catalog = await source("binding"), recognitionJournal = object(values.recognition);
    await step("recognition-input", "repeat", async () => {
      await remember(dir, "recognition", { schema: "pirate.shared-recognition-service/1", profile: services.recognition,
        binding: catalog, journal: { epoch: recognitionJournal.epoch, restoreAnchorSha256: recognitionJournal.restoreAnchorSha256 },
        quotas: terms.quotas, communities: [registration] });
    }, evidence(body));
    const proof = { trust: hashJson(await source("serviceTrust")), registration: hashJson(registration),
      binding: hashJson(catalog), body: hashJson(await read(body)) };
    const record = path("signed-recognition");
    await step("sign-recognition", "recover", async uncertain => {
      const approved = { schema: "pirate.shared-recognition-service/1", profile: services.recognition,
        binding: object(rules.catalog).binding, journal: { epoch: recognitionJournal.epoch,
          restoreAnchorSha256: recognitionJournal.restoreAnchorSha256 }, quotas: terms.quotas, communities: [registration] };
      check(hashJson(approved) === proof.body && hashJson(object(rules.fixed).serviceTrust) === proof.trust &&
        proof.binding === object(rules.catalog).bindingDigest);
      windowOpen(terms);
      const compared = await io.command("launch-terms", ["recognition", ...termsArgs, "--configuration", body,
        "--configuration-sha256", await sha(body)]);
      check(compared.ok === true && compared.termsDigest === hashJson(terms));
      for (const [index, file] of [trust, signed, pins.binding.path, body].entries()) {
        const digest = await io.command("launch-digest", ["record", "--file", file, "--sha256", await sha(file)]);
        check(digest.ok === true && digest.canonicalDigest === Object.values(proof)[index]);
      }
      io.notice("Sign the recognition settings. Verified digests " + JSON.stringify(proof));
      if (!uncertain || !await lstat(path("sent-sign-recognition")).catch(e => { if (e.code !== "ENOENT") throw e; }))
        await sign("recognition", ["--trust-digest", proof.trust, "--registration", signed,
        "--registration-digest", proof.registration, "--body", body, "--body-digest", proof.body.slice(2),
        "--binding-digest", proof.binding, "--community", community, "--project-id", String(catalog.projectId),
        "--bucket-id", String(catalog.bucketId)]);
      else io.notice("Do not sign again. Check recognition key cleanup and verify the saved output.");
      const recognition = await read(record);
      const verified = await io.command("launch-recognition-check", ["--record", record, "--record-digest", hashJson(recognition),
        "--trust", trust, "--trust-digest", proof.trust, "--body-digest", proof.body.slice(2)]);
      check(verified.ok === true && verified.recordDigest === hashJson(recognition));
      check(hashJson(recognition.body) === proof.body);
    }, evidence(record));
    await step("package-id", "repeat", async () => {
      if (!await lstat(path("package-id")).catch(error => { if (error.code !== "ENOENT") throw error; }))
        await createJSON(dir, "package-id", { id: "0x" + fresh() + fresh() });
    }, evidence(path("package-id")));
    const planId = bytes32((await read(path("package-id"))).id);
    await step("package", "repeat", async () => {
      const recognition = await read(record);
      const publishing = object(values.publishing);
      const key = "build-" + fresh(), directory = join(dir, key);
      await createJSON(dir, key, { directory, inputs: {
        prefix: plan.prefix, planId,
        publishing: { schema: "pirate.managed-publishing-service/1", origin: plan.publishingOrigin,
          journal: { epoch: publishing.epoch, restoreAnchorSha256: publishing.restoreAnchorSha256 }, registrations: [registration],
          disabledAdmissionReferences: [], privatePracticeTargets: { [community]: object(services.learning).contract } },
        recognition, trust: await source("serviceTrust"), admissionMigrationName: "0005_managed_publishing_admission.sql",
        admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
        recognitionMigrationName: "0001_shared_recognition.sql", recognitionOperationsMigrationName: "0002_recognition_operations.sql",
      } });
      const expected = { prefix: plan.prefix, planId, publishing: {
        schema: "pirate.managed-publishing-service/1", origin: plan.publishingOrigin,
        journal: { epoch: publishing.epoch, restoreAnchorSha256: publishing.restoreAnchorSha256 },
        registrations: [registration], disabledAdmissionReferences: [], privatePracticeTargets: { [community]: rules.learning } },
        recognition, trust: object(rules.fixed).serviceTrust, ...object(rules.migrations) };
      const build = comparisons(dir);
      build.compare("package", "seal+journal+verified-signatures", { directory, inputs: expected }, "build-input", await read(path(key)));
      await remember(dir, key + "-checked", { rows: build.rows });
      const dest = join(dir, "package");
      if (!await lstat(dest).catch(error => { if (error.code !== "ENOENT") throw error; })) {
        const pkg = await io.command("managed-install-cli", ["--action", "package", "--config", path(key),
          "--workers", pins.workers.path, "--workers-sha256", pins.workers.sha256]);
        check(pkg.action === "package" && pkg.registrationDigest === proof.registration && pkg.bindingDigest === proof.binding);
        await createJSON(directory, "build", { profileHash: bytes32(pkg.profileHash) });
        await rename(directory, dest);
      }
      const { profileHash } = await read(join(dest, "build.json"));
      const loaded = await io.package(plan, join(dest, "deployment"), expected, bytes32(profileHash));
      build.compare("inputs", "seal+journal+verified-signatures", expected, "loaded-package", loaded.inputs);
      await remember(dir, key + "-verified", { rows: build.rows });
      await remember(dir, "profile", { profileHash, bundles: loaded.bundles });
      await remember(dir, "install-original", records.original);
      const draft = await io.command("launch-digest", ["draft", "--file", path("install-original"),
        "--sha256", await sha(path("install-original")), "--plan-id", String(install.planId), "--plan-digest", String(install.planDigest)]);
      check(draft.ok === true);
      await remember(dir, "draft", { draftDigest: bytes32(draft.draftDigest) });
      await mkdir(join(dir, "state"), { mode: 0o700, recursive: true });
    }, evidence(path("profile"), path("draft")));
    await privateDirectory(join(dir, "state"));
    await deliver(ctx, { proof, custody, reference, install, tx: bytes32(tx), hostTrust: object(selection.trust) });
  });
}

if (import.meta.main) {
  process.umask(0o077);
  const args = process.argv.slice(2);
  const checkOnly = args[0] === "--check";
  if (checkOnly) args.shift();
  if (args.length !== 4) {
    process.stderr.write('{"error":"break_arguments_required"}\n');
    process.exitCode = 1;
  } else try {
    await runBreak(args[0]!, args[1]!, terminal, args[2]!, args[3]!, checkOnly);
  } catch {
    process.stderr.write(checkOnly ? "Check failed. Do not arm. Verify the SSH alias, server.env and saved state.\n" :
      "Stopped. Keep all records. Review the last step. Never repeat a send. " + closeRegistration + "\n");
    process.exitCode = 1;
  }
}
