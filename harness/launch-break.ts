// Operator entry point for the attended handoff after arming. No owner actions.
import { mkdir, rename, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { bytes32, CommunityError, hashJson, insist, object, text } from "../packages/community/common.ts";
import type { SignedRecord, TrustAnchor } from "../deploy/linux/record-verification.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { fixedCode, pinnedJSON } from "./launch-cli.ts";
import { check, evidence, fresh, parsePlan, read, readSuccessor, remember, sha, sources, timed, type Ports, type Source } from "./launch-break-inputs.ts";
import { journalCollector, withBreakJournal, type Step } from "./launch-break-journal.ts";
import { endOnSignals, endTerminal, terminal } from "./launch-break-terminal.ts";
import { noCoreDumps } from "./launch-key-custody.ts";
import { collectorBodies, comparisons, migrations, rolesOf, verifyHost, verifySelection, windowOpen } from "./launch-break-rules.ts";
import { freshLook, recordLook, validateLook } from "./launch-break-approvals.ts";
import { registrationWindow, type RegistrationWindow } from "./launch-registration-window.ts";
import { deliver } from "./launch-break-delivery.ts";
import { earlyEvidence } from "./launch-break-dispatch.ts";
import { checkPlan } from "./launch-setup-check.ts";

const section = "Approval 2, Install on this server";
export const closeRegistration = section + '. To close registration from the operator tools, use ' +
  'node harness/enrollment-origin-cli.ts disarm "$REQUEST" "$REVIEW"';
const sections: Record<string, string> = {
  registration: section, disarm: section, inclusion: section, export: "Export the registration",
  "registration-input": "Sign the registration", "sign-registration": "Sign the registration",
  "sign-collector": "Sign the recognition settings",
  "recognition-input": "Sign the recognition settings", "sign-recognition": "Sign the recognition settings",
  "package-id": "Build the package", package: "Build the package",
  "inventory-to-dispatch": "Prove that nobody else writes to the catalog, then Deploy once",
  deployment: "Deploy once", recover: "Deploy once", seal: "Initialize and seal", receiver: "Stage the packet", stage: "Stage the packet",
  receipt: "Approval 3, Turn on publishing", activation: "Attach and check health",
  "attach-health": "Attach and check health",
};

/** How long a signed registration may take to its block before the service is closed without it. */
const SENT_MS = 20_000;

export async function runBreak(file: string, pin: string, ports: Ports, lookFile: string, lookPin: string,
  { checkOnly = false, rightsPin = pin, opened, successor: named }: { checkOnly?: boolean; rightsPin?: string; opened?: RegistrationWindow;
    successor?: { file: string; sha256: string } } = {}) {
  let folder: string | undefined, window: RegistrationWindow | undefined = opened;
  const io: Ports = { ...ports, command(name, args, capture) {
    const run = () => ports.command(name, args, capture);
    return folder ? timed(folder, name + " " + (args[0]?.startsWith("--") ? args[1] : args[0]), run) : run();
  }, async wait(ms) {
    await ports.wait(ms);
    window?.tick();
  }, async host(p, action, data) {
    for (let retry = 0; ; retry++) {
      const reply = await ports.host(p, action, data);
      if (reply.connectionLost !== true) return reply;
      // A lost network does not end the wait. The service still closes in time.
      check(action !== "stage" && (retry < 10 || !checkOnly));
      if (retry < 10 || retry % 20 === 0) ports.notice(checkOnly ? "Pre-arm SSH read interrupted. Retrying." :
        "Host read interrupted. Retrying. If registration may be open, see " + closeRegistration);
      await io.wait(3000);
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
  // The registration service's own Worker. The request does not name it, the preview does.
  const { prefix: worker, accountId: workerAccount } = object(binding.target);
  check(typeof worker === "string" && worker && typeof workerAccount === "string" && workerAccount);
  const community = bytes32(binding.communityId);
  const dir = join(root, "publishing-break");
  check(!named || !checkOnly && !opened);
  const successor = named && await readSuccessor(named.file, named.sha256, pin);
  // Before the journal takes the file, because it never takes another one.
  if (successor) insist(await ports.release(plan) === successor.listSha256, "break_successor_tools_differ", 409);
  if (checkOnly) {
    const look = validateLook(await pinnedJSON(lookFile, lookPin), rightsPin, 1, null, 0);
    freshLook(look, true);
    await checkPlan(plan, source, binding, io);
    await verifySelection({ plan, io, source }, binding, selection, comparisons());
    windowOpen(await source("terms"));
    // Every registrar command makes this check first. After approval 2 a refusal would leave registration open.
    await io.registrar(text(request.deployment), bytes32(object(request.target).packageDigest));
    const probe = await io.host(plan, "registration");
    check(probe.state === "waiting");
    io.notice("Inputs checked. The server reports waiting. Operator account ID not compared.");
    return;
  }
  await mkdir(dir, { mode: 0o700, recursive: true });
  folder = dir;
  const service: RegistrationWindow = window ??= await registrationWindow({ io, dir, request: pins.request.path, review, help: closeRegistration });
  const { origin, close } = service;
  const path = (name: string) => join(dir, name + ".json");
  await withBreakJournal(dir, pin, async journal => {
    let open = false;
    const step: Step = async (name, policy, act, digest, before) => {
      try {
        // Closing runs beside the other steps. If it failed, no other step starts.
        check(!service.failed || name === "disarm");
        await journal(name, policy, recovering => timed(dir, name, async () => {
          io.notice("Starting " + name + ". See " + (name === "disarm" ? closeRegistration :
            (sections[name] ?? "Initialize and seal") + "."));
          await act(recovering);
          io.notice("Checked " + name + (name === "disarm" ? ". Completed " + closeRegistration : ""));
        }), digest, before);
      } catch (error) {
        io.notice("Stop at " + name + ". Preserve the journal. See " +
          (name === "disarm" || name === "registration" ? closeRegistration : (sections[name] ?? "Initialize and seal") + "."));
        if (error instanceof CommunityError && ["registration_claim_unresolved", "registration_work_unresolved"].includes(error.code))
          io.notice("Reconcile the original request and any retained IDs before another selection or opening.");
        if (name.startsWith("approval-"))
          io.notice("Have the Infisical administrator check permissions and the saved value. Do not overwrite it.");
        throw error;
      }
    };
    // The last signing command may have been killed, also in a step that is done.
    const leftKey = async () => {
      const found = await ports.leftKey(), at = "/dev/shm/pirate-launch-signing";
      if (found === "none") return;
      io.notice(found === "removed" ? "A start that was killed had left the signing key in memory at " + at + ". It is removed now." :
        found === "in-use" ? "A signing command of an earlier start still runs and may use the key at " + at +
          ". Nothing was removed. Wait until it has ended, at most 20 minutes, then start again." :
        "THE SIGNING KEY MAY STILL BE IN MEMORY at " + at + ". The folder is not as this program leaves it, so nothing was removed. " +
          "Look at it with the reviewer and remove it, then start again.");
      if (found !== "removed") throw new CommunityError("break_signing_key_left", 409);
    };
    await leftKey().catch(() => {});
    const look = await recordLook(dir, rightsPin, lookFile, lookPin);
    const exists = async (name: string) => await lstat(path(name)).catch(e => { if (e.code !== "ENOENT") throw e; }) !== undefined;
    const ctx = { plan, io, step, dir, path, source, community, look, close, successorList: successor?.listSha256 };
    const audit = comparisons(dir);
    io.notice("Operator account ID not compared. Verify the reviewed CLI profile and administrator statement.");
    const route = await verifySelection(ctx, binding, selection, audit);
    let early: ReturnType<typeof earlyEvidence> = Promise.resolve(null);
    try {
    await step("registration", "repeat", async () => {
      for (let answered = false, sentAtMs = 0, saidAtMs = 0; ;) {
        if (!answered && Date.now() - saidAtMs >= 180_000) {
          saidAtMs = Date.now();
          io.notice("Registration may be open. " + closeRegistration);
        }
        const current = await io.host(plan, "registration");
        // From here every way out closes the service first.
        if (current.sent === true || current.state === "consumed") open = true;
        if (current.state === "consumed") {
          check(current.enrollmentId === binding.enrollmentId);
          await remember(dir, "transaction", { hash: bytes32(current.transactionHash) });
          return;
        }
        check(current.state === "waiting");
        // A signed registration needs no key any more. It is in a block within
        // seconds, and the inclusion is then read while the service is still
        // open, so that closing runs beside the next steps. If the block takes
        // longer, close now and keep waiting for the result. The same after the
        // deadline, if one was sent.
        if (current.sent === true) sentAtMs ||= Date.now();
        if (!answered && (sentAtMs && Date.now() - sentAtMs >= SENT_MS || service.due() || await service.closed())) {
          await close();
          if (!await service.followOriginal()) throw new CommunityError("setup_window_elapsed", 409);
          answered = true;
          io.notice("Following the original registration. Waiting for its result. The owner keeps the setup page open, or opens it again.");
        }
        await io.wait(answered ? 3000 : 1000);
      }
    }, evidence(path("transaction")));
    open = true; // also when this start did not have to look
    io.notice('Checking inclusion with node harness/enrollment-origin-cli.ts observe-inclusion "$REQUEST" "$REVIEW"');
    const tx = (await read(path("transaction"))).hash;
    const observe = async () => {
      // The service takes one command at a time.
      await service.settled();
      for (let n = 0; n <= 90; n++) {
        const row = await origin("observe-inclusion");
        if (row.error === "registration_inclusion_unconfirmed" && n < 90) {
          // Do not keep the service open for a slow network.
          if (n === 9) await close();
          await io.wait(5_000);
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
      if (!await exists("first-witness")) await createJSON(dir, "first-witness", await observe());
    }, evidence(path("first-witness")));
    // Steps report a failure. The last one waits for the result.
    close().catch(() => {});
    for (const key of sources) if (key !== "workers") await source(key);
    if (!await exists("started-inventory-to-dispatch")) early = earlyEvidence(ctx);
    await step("export", "repeat", async () => {
      const previous = await lstat(path("records")).catch(e => { if (e.code !== "ENOENT") throw e; });
      if (previous) await rename(path("records"), path(fresh() + "-previous-export"));
      let observation = previous ? await observe() : await read(path("first-witness"));
      for (let n = 0; n < 30; n++) {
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
        if (report.error === "registration_export_observation_changed" && n < 29) {
          await io.wait(5_000);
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
    await leftKey();
    const records = await read(path("records")), input = object(records.input), install = object(records.plan);
    const used = object(records.observation);
    check(used.transactionHash === tx && used.communityId === community && used.review === review);
    await remember(dir, "observation", used);
    await verifyHost(ctx, records, binding, selection, audit);
    check(object(records.registrationOriginal).transactionHash === tx);
    await remember(dir, "registration-input", input);

    const config = object(object(input.plan).config), { controller, publisher } = config;
    const terms = await source("terms"), credential = await source("credential");
    const grant = { limits: terms.limits, validFrom: terms.validFrom, expiresAt: terms.expiresAt };
    const reference = { keyReference: credential.ref, generation: credential.generation, sha256: credential.sha256 };
    const roles = await source("rolePlan");
    check(rolesOf(plan, roles));
    const custody = ["--role-plan", pins.rolePlan.path, "--role-plan-digest", hashJson(roles),
      "--identities", pins.identities.path, "--identities-sha256", pins.identities.sha256];
    const termsArgs = ["--terms", pins.terms.path, "--terms-sha256", pins.terms.sha256, "--terms-digest", hashJson(terms)];
    const trust = pins.serviceTrust.path;
    const sign = async (action: string, args: string[]) => {
      const output = path("signed-" + action);
      await remember(dir, "sent-sign-" + action, { review });
      const reply = await io.command("launch-key-custody", [action, ...custody, "--trust", trust, ...args, "--output", output]);
      check(reply.ok === true && reply.command === action && reply.keyRemoved === true &&
        reply.commandProcesses === "stopped" && reply.digest === hashJson(await read(output)));
    };
    const signed = path("signed-registration"), body = path("recognition");
    // verifyHost and the export bound this deployment and configuration to the reviewed request.
    const issuerInput = {
      schema: "pirate.managed-registration-input/1", admissionReference: plan.admission, deployment: input.deployment,
      scope: { enrollmentId: binding.enrollmentId, hostInstallationId: site, controller, ownerWallet: controller,
        policy: object(config.policies).admission, publisher },
      grant, configurationSha256: hashJson(config), registrationOriginal: records.registrationOriginal,
      custody: { keyReference: "publisher", generation: 1 }, credential: reference,
      moderation: { budgetPeriod: plan.period, requestCap: terms.requestCap },
    };
    await step("registration-input", "repeat", () => remember(dir, "registration", issuerInput), evidence(path("registration")));
    await step("sign-registration", "recover", async () => {
      windowOpen(terms);
      const comparison = await io.command("launch-terms", ["registration", ...termsArgs,
        "--registration", path("registration"), "--registration-sha256", await sha(path("registration"))]);
      check(comparison.ok === true && comparison.termsDigest === hashJson(terms));
      // The input is saved, so signing again gives the same bytes. The output is
      // saved whole or not at all, and never replaced.
      if (!await exists("signed-registration"))
        await sign("registration", ["--input", path("registration")]);
      else io.notice("Already signed. Verifying the saved registration.");
      const output = await read(signed);
      const verified = await io.command("managed-registration-cli", ["verify", "--record", signed, "--trust", trust]);
      check(verified.ok === true && verified.command === "verify" && verified.communityId === community &&
        verified.recordDigest === hashJson(output) &&
        hashJson(output.body) === hashJson(io.registration(issuerInput, await source("serviceTrust"))));
    }, evidence(signed));
    const registration = await read(signed), services = await source("services"), values = await source("values");
    const catalog = await source("binding"), recognitionJournal = object(values.recognition);
    const serviceTrust = await source("serviceTrust");
    const collect = async () => {
      const signedRegistration = registration as unknown as SignedRecord<ManagedPublishingRegistration>;
      const anchor = serviceTrust as unknown as TrustAnchor;
      const original = collectorBodies(route, signedRegistration, anchor).config;
      return journalCollector(step, path("signed-collector"), { ...route, registration: signedRegistration, trust: anchor },
        original, async () => {
          windowOpen(terms);
          await sign("collector", ["--trust-digest", hashJson(serviceTrust), "--registration", signed,
            "--registration-digest", hashJson(registration), "--input", resolve(file), "--input-sha256", pin]);
        });
    };
    const collector = route.selected ? await collect() : undefined;
    const recognitionInput = {
      schema: "pirate.shared-recognition-service/1", profile: services.recognition,
      binding: catalog, journal: { epoch: recognitionJournal.epoch, restoreAnchorSha256: recognitionJournal.restoreAnchorSha256 },
      quotas: terms.quotas, communities: [registration], ...(collector ? { collector } : {}) };
    await step("recognition-input", "repeat", () => remember(dir, "recognition", recognitionInput), evidence(body));
    check(hashJson(await read(body)) === hashJson(recognitionInput));
    const proof = { trust: hashJson(serviceTrust), registration: hashJson(registration),
      binding: hashJson(catalog), body: hashJson(recognitionInput) };
    const record = path("signed-recognition");
    await step("sign-recognition", "recover", async () => {
      windowOpen(terms);
      const compared = await io.command("launch-terms", ["recognition", ...termsArgs, "--configuration", body,
        "--configuration-sha256", await sha(body)]);
      check(compared.ok === true && compared.termsDigest === hashJson(terms));
      const digests = await Promise.allSettled([trust, signed, pins.binding.path, body].map(async file =>
        io.command("launch-digest", ["record", "--file", file, "--sha256", await sha(file)])));
      for (const [index, digest] of digests.entries()) {
        if (digest.status === "rejected") throw digest.reason;
        check(digest.value.ok === true && digest.value.canonicalDigest === Object.values(proof)[index]);
      }
      io.notice("Sign the recognition settings. Verified digests " + JSON.stringify(proof));
      if (!await exists("signed-recognition"))
        await sign("recognition", ["--trust-digest", proof.trust, "--registration", signed,
        "--registration-digest", proof.registration, "--body", body, "--body-digest", proof.body.slice(2),
        "--binding-digest", proof.binding, "--community", community, "--project-id", String(catalog.projectId),
        "--bucket-id", String(catalog.bucketId)]);
      else io.notice("Already signed. Verifying the saved recognition settings.");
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
      check(hashJson(recognition.body) === proof.body);
      const publishing = object(values.publishing);
      const key = "build-" + fresh(), directory = join(dir, key);
      const learning = route.expectedLearningRecords;
      // The raw policy stays in the private input. The terminal independently
      // checks the package projection and reconstructs the reviewed proof.
      const expected = { prefix: plan.prefix, planId, ...(route.selected ? { installation: route.installation } : {}), publishing: {
        schema: "pirate.managed-publishing-service/1", origin: plan.publishingOrigin,
        journal: { epoch: publishing.epoch, restoreAnchorSha256: publishing.restoreAnchorSha256 },
        registrations: [registration], disabledAdmissionReferences: [],
        ...(learning === undefined ? {} : { privatePracticeTargets: { [community]: learning } }) },
        recognition, trust: await source("serviceTrust"), ...migrations };
      await createJSON(dir, key, { directory, inputs: expected });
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
      const build = comparisons(dir);
      build.compare("inputs", "pinned+journal+verified-signatures", expected, "loaded-package", loaded.inputs);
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
    await deliver(ctx, { proof, custody, reference, install, tx: bytes32(tx), hostTrust: object(selection.trust),
      registration: { worker, accountId: workerAccount }, early }, route, collector);
    await leftKey();
    } catch (error) {
      await leftKey().catch(() => {});
      throw error;
    } finally {
      await early;
      // Also after an error. A stopped run must not leave the service open.
      if (open) await close().catch(() => {});
      if (!opened) service.stop();
    }
  }, successor?.digest);
}

if (import.meta.main) {
  process.umask(0o077);
  endOnSignals();
  const args = process.argv.slice(2);
  const checkOnly = args[0] === "--check";
  if (checkOnly) args.shift();
  // Reviewed successor tools: their file and its digest, never for a check.
  const successor = args.length === 6 && !checkOnly ? { file: args[4]!, sha256: args[5]! } : undefined;
  if (args.length !== 4 && !successor) {
    process.stderr.write('{"error":"break_arguments_required"}\n');
    process.exitCode = 1;
  } else try {
    // A crash must not write the logins to disk.
    await noCoreDumps();
    await runBreak(args[0]!, args[1]!, terminal, args[2]!, args[3]!, { checkOnly, successor });
  } catch (error) {
    if (successor) process.stderr.write("Reason: " + fixedCode(error, "break_unconfirmed") + ".\n");
    process.stderr.write(checkOnly ? "Check failed: " + fixedCode(error, "break_unconfirmed") +
      ". Do not arm. After break_unconfirmed, verify the SSH alias, server.env and saved state too.\n" :
      "Stopped. Keep all records. Review the last step. Never repeat a send. " + closeRegistration + "\n");
    process.exitCode = 1;
  } finally { endTerminal(); }
}
