// Operator entry point for the attended handoff after arming. No owner actions.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { bytes32, hashJson, object } from "../packages/community/common.ts";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { pinnedJSON } from "./launch-cli.ts";
import { check, evidence, fresh, parsePlan, read, remember, sha, sources, type Ports, type Source } from "./launch-break-inputs.ts";
import { withBreakJournal, type Step } from "./launch-break-journal.ts";
import { terminal } from "./launch-break-terminal.ts";
import { deliver } from "./launch-break-delivery.ts";

export async function runBreak(file: string, pin: string, io: Ports) {
  io.notice("Registration may be open. On interruption check containment immediately (guide 1164).");
  const plan = parsePlan(await pinnedJSON(file, pin)), { pins, site, review } = plan;
  const source = (key: Source) => pinnedJSON(pins[key].path, pins[key].sha256);
  const request = await source("request"), selection = object(request.selection);
  const root = request.journal;
  check(typeof root === "string" && selection.hostInstallationId === site);
  const preview = await read(join(root, "preview.json")), binding = object(preview.binding);
  check(hashJson(preview) === review && binding.hostInstallationId === site);
  const community = bytes32(binding.communityId);
  const dir = join(root, "publishing-break");
  await mkdir(dir, { mode: 0o700, recursive: true });
  const path = (name: string) => join(dir, name + ".json");
  const lines: Record<string, number> = {
    registration: 1161, disarm: 1164, inclusion: 1165, export: 1194,
    "registration-input": 1207, "sign-registration": 1236, "recognition-input": 1246, "sign-recognition": 1261,
    package: 1285, inventory: 1338, plan: 1373, review: 1394, deploy: 1399,
    recover: 1440, databases: 1446, init: 1453, seal: 1454, receiver: 1466, "receiver-review": 1475,
    stage: 1483, receipt: 1496, activation: 1508, attach: 1522, health: 1523,
  };
  await withBreakJournal(dir, pin, async journal => {
    const step: Step = async (name, policy, act, digest) => {
      try {
        await journal(name, policy, async recovering => {
          io.notice("Guide " + (lines[name] ?? 1426) + " " + name);
          await act(recovering);
        }, digest);
      } catch (error) {
        io.notice("Stop at guide " + (lines[name] ?? 1426) + ". Preserve the journal and review " + name + ".");
        if (name.startsWith("approval-"))
          io.notice("Have the Infisical administrator check permissions and the saved value. Do not overwrite it.");
        throw error;
      }
    };
    const ctx = { plan, io, step, dir, path, source, community };
    await step("registration", "repeat", async () => {
      for (let n = 0; n < 301; n++) {
        const current = await io.host(plan, "registration");
        if (current.state === "consumed") {
          check(current.enrollmentId === binding.enrollmentId);
          await remember(dir, "transaction", { hash: bytes32(current.transactionHash) });
          return;
        }
        check(current.state === "waiting" && n < 300);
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
    io.notice("Registration disarmed. Check inclusion (guide 1165).");
    const tx = (await read(path("transaction"))).hash;
    await step("inclusion", "repeat", async () => {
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
        await remember(dir, "observation", witness);
        return;
      }
    }, evidence(path("observation")));
    for (const key of sources) if (key !== "workers") await source(key);
    await step("export", "repeat", async () => {
      for (let n = 0; n < 5; n++) {
        const records = await io.host(plan, "records"), input = object(records.input);
        const rpc = new URL(String(object(input.deployment).rpcUrl));
        check(rpc.origin === plan.rpcOrigin && !rpc.username && !rpc.password && !rpc.search && !rpc.hash);
        const attempt = fresh(), result = path(attempt + "-original");
        const inputFile = path(attempt);
        await createJSON(dir, attempt, input);
        const report = await io.command("launch-registration-export", ["--confirmation", "included",
          "--input", inputFile, "--input-sha256", await sha(inputFile),
          "--policy", pins.policy.path, "--policy-sha256", pins.policy.sha256,
          "--observation", path("observation"), "--observation-sha256", await sha(path("observation")), "--output", result]);
        if (report.error === "registration_export_observation_changed" && n < 4) {
          await io.wait(60_000);
          continue;
        }
        check(report.ok === true && report.fileSha256 === await sha(result) && report.includedBlock !== undefined &&
          report.rpcOrigin === plan.rpcOrigin && report.communityId === community && report.transactionHash === tx &&
          object(input.enrollment).enrollmentId === binding.enrollmentId && object(input.plan).uri === binding.configUri &&
          hashJson(object(input.plan).config) === hashJson(object(selection.preparation).config));
        await remember(dir, "records", { input, plan: object(records.plan), original: object(records.original),
          registrationOriginal: await read(result) });
        return;
      }
    }, evidence(path("records")));
    const records = await read(path("records")), input = object(records.input), install = object(records.plan);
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
      const reply = await io.command("launch-key-custody", [action, ...custody, "--trust", trust, ...args, "--output", output]);
      check(reply.ok === true && reply.command === action && reply.keyRemoved === true &&
        reply.commandProcesses === "stopped" && reply.digest === hashJson(await read(output)));
    };
    const signed = path("signed-registration"), body = path("recognition");
    await step("registration-input", "once", async () => {
      await createJSON(dir, "registration", {
        schema: "pirate.managed-registration-input/1", admissionReference: plan.admission, deployment: input.deployment,
        scope: { enrollmentId: binding.enrollmentId, hostInstallationId: site, controller, ownerWallet: controller,
          policy: object(config.policies).admission, publisher },
        grant, configurationSha256: hashJson(config), registrationOriginal: records.registrationOriginal,
        custody: { keyReference: "publisher", generation: 1 }, credential: reference,
        moderation: { budgetPeriod: plan.period, requestCap: terms.requestCap },
      });
    }, evidence(path("registration")));
    await step("sign-registration", "once", async () => {
      const comparison = await io.command("launch-terms", ["registration", ...termsArgs,
        "--registration", path("registration"), "--registration-sha256", await sha(path("registration"))]);
      check(comparison.ok === true && comparison.termsDigest === hashJson(terms));
      await sign("registration", ["--input", path("registration")]);
    }, evidence(signed));
    const registration = await read(signed), services = await source("services"), values = await source("values");
    const catalog = await source("binding"), recognition = object(values.recognition);
    await step("recognition-input", "once", async () => {
      const verified = await io.command("managed-registration-cli", ["verify", "--record", signed, "--trust", trust]);
      check(verified.ok === true && verified.command === "verify" && verified.communityId === community &&
        verified.recordDigest === hashJson(registration));
      await createJSON(dir, "recognition", { schema: "pirate.shared-recognition-service/1", profile: services.recognition,
        binding: catalog, journal: { epoch: recognition.epoch, restoreAnchorSha256: recognition.restoreAnchorSha256 },
        quotas: terms.quotas, communities: [registration] });
    }, evidence(body));
    const proof = { trust: hashJson(await source("serviceTrust")), registration: hashJson(registration),
      binding: hashJson(catalog), body: hashJson(await read(body)) };
    const record = path("signed-recognition");
    await step("sign-recognition", "once", async () => {
      const compared = await io.command("launch-terms", ["recognition", ...termsArgs, "--configuration", body,
        "--configuration-sha256", await sha(body)]);
      check(compared.ok === true && compared.termsDigest === hashJson(terms));
      for (const [index, file] of [trust, signed, pins.binding.path, body].entries()) {
        const digest = await io.command("launch-digest", ["record", "--file", file, "--sha256", await sha(file)]);
        check(digest.ok === true && digest.canonicalDigest === Object.values(proof)[index]);
      }
      io.notice("Recognition digests (guide 1258) " + JSON.stringify(proof));
      await sign("recognition", ["--trust-digest", proof.trust, "--registration", signed,
        "--registration-digest", proof.registration, "--body", body, "--body-digest", proof.body.slice(2),
        "--binding-digest", proof.binding, "--community", community, "--project-id", String(catalog.projectId),
        "--bucket-id", String(catalog.bucketId)]);
    }, evidence(record));
    await step("package", "once", async () => {
      const recognition = await read(record);
      const verified = await io.command("launch-recognition-check", ["--record", record, "--record-digest", hashJson(recognition),
        "--trust", trust, "--trust-digest", proof.trust, "--body-digest", proof.body.slice(2)]);
      check(verified.ok === true && verified.recordDigest === hashJson(recognition));
      const publishing = object(values.publishing);
      await createJSON(dir, "package", { directory: join(dir, "package"), inputs: {
        prefix: plan.prefix, planId: "0x" + fresh() + fresh(),
        publishing: { schema: "pirate.managed-publishing-service/1", origin: plan.publishingOrigin,
          journal: { epoch: publishing.epoch, restoreAnchorSha256: publishing.restoreAnchorSha256 }, registrations: [registration],
          disabledAdmissionReferences: [], privatePracticeTargets: { [community]: object(services.learning).contract } },
        recognition, trust: await source("serviceTrust"), admissionMigrationName: "0005_managed_publishing_admission.sql",
        admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
        recognitionMigrationName: "0001_shared_recognition.sql", recognitionOperationsMigrationName: "0002_recognition_operations.sql",
      } });
      const pkg = await io.command("managed-install-cli", ["--action", "package", "--config", path("package"),
        "--workers", pins.workers.path, "--workers-sha256", pins.workers.sha256]);
      check(pkg.action === "package" && pkg.registrationDigest === proof.registration && pkg.bindingDigest === proof.binding);
      await createJSON(dir, "profile", { profileHash: bytes32(pkg.profileHash) });
      await createJSON(dir, "install-original", records.original);
      const draft = await io.command("launch-digest", ["draft", "--file", path("install-original"),
        "--sha256", await sha(path("install-original")), "--plan-id", String(install.planId), "--plan-digest", String(install.planDigest)]);
      check(draft.ok === true);
      await createJSON(dir, "draft", { draftDigest: bytes32(draft.draftDigest) });
      await mkdir(join(dir, "state"), { mode: 0o700 });
    }, evidence(path("profile"), path("draft")));
    await privateDirectory(join(dir, "state"));
    await deliver(ctx, { proof, custody, reference, install, tx: bytes32(tx), hostTrust: object(selection.trust) });
  });
}

if (import.meta.main) {
  process.umask(0o077);
  if (process.argv.length !== 4) {
    process.stderr.write('{"error":"break_arguments_required"}\n');
    process.exitCode = 1;
  } else try {
    await runBreak(process.argv[2]!, process.argv[3]!, terminal);
  } catch {
    process.stderr.write("Stopped. Keep all records. Check registration containment and the last guide step with the reviewer. Never repeat a send.\n");
    process.exitCode = 1;
  }
}
