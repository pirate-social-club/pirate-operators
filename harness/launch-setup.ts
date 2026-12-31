// One start for the operator's part of setup. It prepares before the owner comes,
// opens registration after approval 1, and runs the handoff up to approval 3.
// The owner gives every approval in their own browser.
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { bytes32, CommunityError, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { planDocument, policyHash } from "../packages/community/hosted-enrollment.ts";
import type { OriginPorts, runOrigin } from "./enrollment-origin.ts";
import type { LedgerPorts, Selected } from "./enrollment-origin-ledger.ts";
import { closeRegistration, runBreak } from "./launch-break.ts";
import { check, looks, read, remember, sha, timed, type Ports } from "./launch-break-inputs.ts";
import { endOnSignals, endTerminal, terminal } from "./launch-break-terminal.ts";
import { noCoreDumps } from "./launch-key-custody.ts";
import { CLOSE_AFTER_MS, GUARD_AFTER_MS, originCommands, registrationWindow, requireOrdinaryRetry } from "./launch-registration-window.ts";
import { comparisons, verifySelection } from "./launch-break-rules.ts";
import { fixedCode, pinnedJSON } from "./launch-cli.ts";
import { checkInputs, parseSettings } from "./launch-setup-check.ts";

type Row = Record<string, unknown>;

// Disabled. No CLI or retry path supplies this callback. Capture approval 1 once,
// then compare it inside the held process immediately before a first arm intent.
export function firstOpeningCheck(site: string, answer: Row) {
  exact(answer, ["name", "preparation", "hostPolicy", "hostTrust", "credential", "signed"]);
  const approved = hashJson(answer);
  let used = false;
  return async (readApproval: () => Promise<Row>, io: LedgerPorts & Pick<OriginPorts, "target">,
    selected: Selected & { binding: Awaited<ReturnType<typeof runOrigin>>["binding"] },
    preview: Row, review: string) => {
    insist(!used, "first_opening_already_checked");
    used = true;
    const { checkFirstPreparation } = await import("./enrollment-origin-ledger.ts");
    const fresh = structuredClone(await readApproval());
    insist(hashJson(fresh) === approved, "first_approval_changed");
    const signed = object(fresh.signed), { binding, plan } = selected, before = object(preview.before);
    const { profile, config, uri, registrar, registrarRevision } = planDocument(plan);
    insist(hashJson(preview) === review && hashJson(preview.binding) === hashJson(binding) &&
      before.armed === false && before.interrupted === undefined && preview.pending === null && preview.originalHash === null &&
      hashJson(io.target) === hashJson(binding.target) && binding.hostInstallationId === site &&
      binding.hostPolicyHash === hashJson(fresh.hostPolicy) && binding.issuerHash === hashJson(fresh.hostTrust) &&
      hashJson(fresh.preparation) === hashJson({ profile, config, uri }) && fresh.name === config.app.label &&
      signed.registrar === registrar && signed.registrarRevision === registrarRevision &&
      signed.primary === selected.primary && signed.commitment === plan.commitment && binding.commitment === plan.commitment &&
      binding.enrollmentId === selected.enrollmentId && signed.policyHash === binding.policyHash &&
      signed.policyHash === policyHash(io.policy) && signed.noticeSha256 === binding.noticeSha256 &&
      signed.noticeSha256 === io.policy.noticeSha256, "first_selection_changed");
    await checkFirstPreparation(io, selected, signed.challenge);
  };
}

async function locked<T>(directory: string, run: () => Promise<T>) {
  const lock = await open(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    try { execFileSync("/usr/bin/flock", ["--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd] }); }
    catch { throw new CommunityError("setup_already_running"); }
    return await run();
  } finally { await lock.close(); }
}

export async function runSetup(file: string, lookFile: string, given: Ports) {
  let tools: Promise<string> | undefined;
  // The tools folder is large. One start of this program reads it once.
  const ports: Ports = { ...given, release: plan => tools ??= given.release(plan) };
  /** Names every setting and file that is wrong, and goes no further. */
  const inspect = async () => {
    const problems = await checkInputs(file, lookFile, ports);
    for (const { what, reason } of problems) given.notice(what + " " + reason + ".");
    insist(!problems.length, "setup_inputs_refused");
  };
  let settings: ReturnType<typeof parseSettings>;
  const pin = await sha(file).catch(async error => { await inspect(); throw error; });
  try {
    settings = parseSettings(await pinnedJSON(file, pin));
    await privateDirectory(settings.directory);
  } catch (error) { await inspect(); throw error; }
  const { directory, early, approved } = settings;
  const say = (line: string) => ports.notice(line), origin = originCommands(ports);
  const part = <T>(name: string, run: () => Promise<T>) => timed(directory, name, run);

  /** The process that planned and waits to open. */
  let held: ReturnType<Ports["opening"]> | undefined;

  // Older launchers could mark a primary opening unused and then stop
  // partway through a successor. Check every attempt we would skip.
  async function requireOrdinaryHistory(number: number) {
    for (let i = 1; i < number; i++) {
      const prior = join(directory, "attempt-" + i), files = await readdir(prior);
      insist(files.includes("unused.json"), "registration_work_unresolved");
      const opened = files.includes("opened.json");
      if (!opened && !files.includes("request.json")) continue;
      const review = opened ? String((await read(join(prior, "review.json"))).review) : undefined;
      await requireOrdinaryRetry(join(prior, "request.json"), review);
    }
  }

  /** False only when the previous attempt can be set aside. */
  async function run(number: number): Promise<boolean> {
    const attempt = join(directory, "attempt-" + number), journal = join(attempt, "journal");
    for (const path of [attempt, journal]) await mkdir(path, { mode: 0o700, recursive: true });
    const has = async (name: string) => (await readdir(attempt)).includes(name + ".json");
    const at = (name: string) => join(attempt, name + ".json");
    const pinned = async (name: string) => ({ path: at(name), sha256: await sha(at(name)) });
    const source = (key: keyof typeof early.pins) => pinnedJSON(early.pins[key].path, early.pins[key].sha256);
    const complete = await pinnedJSON(settings.complete.path, settings.complete.sha256);
    const service = { deployment: complete.deployment, target: complete.target };

    const unused = async () => {
      // A resumed opening defers the history check until after closure and observation.
      await requireOrdinaryHistory(number);
      await createJSON(attempt, "unused", { closedAtMs: Date.now() });
    };
    if (!await has("opened")) {
      // The answer to approval 1 and the plan hold for a time only. The last start
      // stopped before it opened anything, so ask and plan again.
      if (await has("credential")) {
        if (await has("request")) await requireOrdinaryRetry(at("request"));
        await unused();
        say("The last start stopped before registration was opened. Making a new plan.");
        return false;
      }
      say("Preparing. The setup page need not be open yet.");
      await part("inputs", inspect);
      if (!await has("service")) await createJSON(attempt, "service", service);
      const state = await part("service", () => origin(["ready", at("service")]));
      insist(state.phase === "disarmed", "setup_registration_service_open");
      say("Prepared. Open the setup page now, if it is not open. Waiting for approval 1.");
      const answer = await part("approval-1", async () => {
        for (const next = looks(); ;) {
          const row = await ports.host(early, "approved");
          if (row.waiting !== true && row.connectionLost !== true) return row;
          await ports.wait(next());
        }
      });
      exact(answer, ["name", "preparation", "hostPolicy", "hostTrust", "credential"]);
      const policy = await source("policy");
      await remember(attempt, "credential", object(answer.credential));
      await remember(attempt, "name", { name: answer.name });
      await createJSON(attempt, "request", { ...service, journal, selection: {
        hostInstallationId: early.site, trust: answer.hostTrust, hostPolicy: answer.hostPolicy,
        preparation: { ...object(answer.preparation), noticeSha256: policy.noticeSha256 } } });
      const selection = object((await read(at("request"))).selection), config = object(object(selection.preparation).config);
      const audit = comparisons(attempt);
      const { communityKey, ...wallets } = approved;
      audit.compare("approved", "settings", wallets, "wizard",
        { origin: object(config.app).origin, controller: config.controller, publisher: config.publisher });
      // It stays open until the comparison below has passed, and then opens.
      const planned = await part("plan", () => origin(["plan", at("request")], async () => {
        const talk = ports.opening(at("request")), row = await talk.planned;
        if (row.error === undefined) held = talk;
        return row;
      }));
      const preview = await read(join(journal, "preview.json")), binding = object(preview.binding);
      check(planned.phase === "disarmed" && planned.review === hashJson(preview) && binding.hostInstallationId === early.site);
      audit.compare("registration", "settings", approved, "plan", { origin: binding.origin, controller: binding.controller,
        publisher: binding.publisher, communityKey: binding.communityKey });
      await createJSON(attempt, "review", { review: bytes32(planned.review), rows: audit.rows });
      // Everything the handoff compares before it waits. After opening, a wrong input is too late.
      const plan = settings.plan({ name: String((await read(at("name"))).name), review: String((await read(at("review"))).review),
        request: await pinned("request"), credential: await pinned("credential") });
      const pinnedSource = (key: keyof typeof plan.pins) => pinnedJSON(plan.pins[key].path, plan.pins[key].sha256);
      const request = await pinnedSource("request");
      check(request.journal === journal && hashJson(request.selection) === hashJson(selection) &&
        hashJson(await read(join(journal, "preview.json"))) === plan.review && plan.review === planned.review);
      await verifySelection({ plan, io: ports, source: pinnedSource }, binding, selection, comparisons(attempt));
      await remember(attempt, "plan", plan);
    }

    const review = String((await read(at("review"))).review), before = await has("opened");
    // The time counts from before the opening, because its answer can get lost.
    if (!before) await createJSON(attempt, "opened", { atMs: Date.now() });
    const openedAtMs = Number((await read(at("opened"))).atMs), handoff = join(journal, "publishing-break");
    const window = await registrationWindow({ io: ports, dir: handoff, request: at("request"), review, help: closeRegistration,
      closeAtMs: openedAtMs + CLOSE_AFTER_MS });
    try {
      if (before) {
        // The last start ended after opening. Close first, then look at what was sent.
        await window.close();
        if (!(await readdir(handoff)).includes("transaction.json") && !await window.followOriginal()) {
          await unused();
          say("Registration is closed. No signed original was observed. Making a new plan.");
          return false;
        }
      } else {
        ports.guard(at("request"), review, openedAtMs + GUARD_AFTER_MS, join(attempt, "guard.log"));
        say("Opening registration. If this program ends, a second process closes it within a few minutes, while this computer " +
          'is on and online. By hand: node harness/enrollment-origin-cli.ts disarm "' + at("request") + '" ' + review);
        const opened = await part("open", () => window.origin("arm-service", held && (() => held!.arm(review))));
        check(opened.phase === "armed" && opened.review === review);
        say("Registration is open. The owner can give approval 2.");
      }
      await runBreak(at("plan"), await sha(at("plan")), ports, lookFile, await sha(lookFile), { rightsPin: pin, opened: window });
      return true;
    } catch (error) {
      if (error instanceof CommunityError && error.code === "setup_window_elapsed") await unused();
      throw error;
    } finally {
      // Whatever happened, registration does not stay open.
      try { await window.close(); }
      catch { /* The program has said so. The guard goes on trying. */ }
      finally { window.stop(); }
    }
  }

  return locked(directory, async () => {
    // Before the settings are kept, so that a wrong one can still be corrected.
    if (!(await readdir(directory)).includes("settings.json")) {
      say("Checking the settings, the files and the operator tools.");
      await part("inputs", inspect);
    }
    // The same settings on every start. This replaces a digest sent by a second person.
    await remember(directory, "settings", { sha256: pin }).catch(() => { throw new CommunityError("setup_settings_changed"); });
    const attempts = (await readdir(directory)).filter(name => /^attempt-[0-9]+$/.test(name)).length;
    const files = attempts ? await readdir(join(directory, "attempt-" + attempts)) : [];
    const over = files.includes("unused.json");
    const first = over || !attempts ? attempts + 1 : attempts;
    if (over || !files.includes("opened.json")) await requireOrdinaryHistory(first);
    try { for (let number = first; !await run(number); number++); }
    // After a refused comparison it must end without opening. After an opening this does nothing.
    finally { held?.drop(); }
  });
}

const endings: Record<string, string> = {
  registration_claim_unresolved: "Both IDs are held without a recorded operation. Keep this journal and reconcile the claim before another selection or opening.",
  registration_work_unresolved: "Registration work may still be in progress. Keep this journal. Reconcile the original request before another selection or opening.",
  setup_window_elapsed: "Registration is closed. No signed original was observed. Start the same command again when the owner is ready for approval 2.",
  setup_inputs_refused: "Registration was not opened. Correct what is named above, then start the same command again.",
};
if (import.meta.main) {
  process.umask(0o077);
  endOnSignals();
  const args = process.argv.slice(2), checkOnly = args[0] === "--check";
  const [file, look, ...rest] = checkOnly ? args.slice(1) : args;
  if (!file || !look || rest.length) {
    process.stderr.write('{"error":"setup_arguments_required"}\n');
    process.exitCode = 1;
  } else try {
    // A crash must not write the logins to disk.
    await noCoreDumps();
    if (checkOnly) {
      const problems = await checkInputs(file, look, terminal);
      for (const { what, reason } of problems) terminal.notice(what + " " + reason + ".");
      insist(!problems.length, "setup_inputs_refused");
      process.stdout.write('{"ok":true,"checked":"settings and files"}\n');
    } else await runSetup(file, look, terminal);
  } catch (error) {
    const code = fixedCode(error, "setup_stopped");
    process.stderr.write(JSON.stringify({ error: code }) + "\n" + (endings[code] ??
      "Stopped. Keep all records. Registration is closed, unless a line above says that it could not be closed. Start the same command again to continue. It never sends a registration twice or deploys twice.") + "\n");
    process.exitCode = 1;
  } finally { endTerminal(); }
}
