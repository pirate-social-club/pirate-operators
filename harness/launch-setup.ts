// One start for the operator's part of setup. It prepares while the owner is
// still typing, opens registration after approval 1, and runs the handoff up to
// approval 3. The owner gives every approval in their own browser.
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { bytes32, CommunityError, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { closeRegistration, runBreak } from "./launch-break.ts";
import { check, parsePlan, read, remember, sha, sources, timed, type BreakPlan, type Ports } from "./launch-break-inputs.ts";
import { terminal } from "./launch-break-terminal.ts";
import { CLOSE_AFTER_MS, GUARD_AFTER_MS, originCommands, registrationWindow } from "./launch-registration-window.ts";
import { comparisons, verifyInputs, verifySelection, windowOpen } from "./launch-break-rules.ts";
import { freshLook, validateLook } from "./launch-break-approvals.ts";
import { pinnedJSON } from "./launch-cli.ts";

type Row = Record<string, unknown>;
/** The first two exist only after approval 1. The program writes them. */
const later = ["request", "credential"] as const;
const approvedKeys = ["origin", "controller", "publisher", "communityKey"] as const;

export function parseSettings(value: Row) {
  const { schema, directory, approved, pins, ...common } = value;
  insist(schema === "pirate.launch-setup/1" && typeof directory === "string" && isAbsolute(directory), "setup_settings_invalid");
  exact(object(approved), [...approvedKeys]);
  const { complete, ...known } = object(pins), given = object(approved);
  insist(approvedKeys.every(key => typeof given[key] === "string" && given[key]), "setup_settings_invalid");
  // A wallet may show an address in mixed case. The Wizard keeps it in lower case.
  const values: Row = Object.fromEntries(approvedKeys.map(key =>
    [key, String(given[key]).replace(/^0x[0-9a-fA-F]{40}$/, address => address.toLowerCase())]));
  const empty = { path: "/later", sha256: "0".repeat(64) };
  /** The plan of the handoff, with the values that only the owner's approval supplies. */
  const plan = (own: { name: string; review: string; request: unknown; credential: unknown }): BreakPlan =>
    parsePlan({ ...common, schema: "pirate.launch-break/1", name: own.name, review: own.review,
      pins: { ...known, request: own.request, credential: own.credential } });
  insist(later.every(key => !Object.hasOwn(known, key)), "setup_settings_invalid");
  // Refuse a wrong setting now and not after approval 1.
  const early = plan({ name: "-", review: "0x" + "1".repeat(64), request: empty, credential: empty });
  exact(object(complete), ["path", "sha256"]);
  return { directory, approved: values, complete: complete as { path: string; sha256: string }, plan, early };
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
  const pin = await sha(file), settings = parseSettings(await pinnedJSON(file, pin));
  const { directory, early, approved } = settings;
  await privateDirectory(directory);
  let tools: Promise<string> | undefined;
  // The tools folder is large. One start of this program reads it once.
  const ports: Ports = { ...given, release: plan => tools ??= given.release(plan) };
  const say = (line: string) => ports.notice(line), origin = originCommands(ports);
  const part = <T>(name: string, run: () => Promise<T>) => timed(directory, name, run);

  /** False when an earlier start closed this window before anything was sent. */
  async function run(number: number): Promise<boolean> {
    const attempt = join(directory, "attempt-" + number), journal = join(attempt, "journal");
    for (const path of [attempt, journal]) await mkdir(path, { mode: 0o700, recursive: true });
    const has = async (name: string) => (await readdir(attempt)).includes(name + ".json");
    const at = (name: string) => join(attempt, name + ".json");
    const pinned = async (name: string) => ({ path: at(name), sha256: await sha(at(name)) });
    const source = (key: keyof typeof early.pins) => pinnedJSON(early.pins[key].path, early.pins[key].sha256);
    const complete = await pinnedJSON(settings.complete.path, settings.complete.sha256);
    const service = { deployment: complete.deployment, target: complete.target };

    if (!await has("opened")) {
      say("Preparing while the owner enters the name, the keys and the DNS record.");
      freshLook(validateLook(await read(lookFile), pin, 1, null, 0), true);
      for (const key of sources) if (!later.some(name => name === key) && key !== "workers") await source(key);
      windowOpen(await source("terms"));
      await part("tools", () => verifyInputs({ plan: early, io: ports, source }, comparisons(attempt)));
      if (!await has("review")) {
        if (!await has("service")) await createJSON(attempt, "service", service);
        const state = await part("service", () => origin("ready", at("service")));
        insist(state.phase === "disarmed", "setup_registration_service_open");
      }
      say("Prepared. Waiting for approval 1.");
      if (!await has("request")) {
        const answer = await part("approval-1", async () => {
          for (;;) {
            const row = await ports.host(early, "approved");
            if (row.waiting !== true && row.connectionLost !== true) return row;
            await ports.wait(3000);
          }
        });
        exact(answer, ["name", "preparation", "hostPolicy", "hostTrust", "credential"]);
        const policy = await source("policy");
        await remember(attempt, "credential", object(answer.credential));
        await remember(attempt, "name", { name: answer.name });
        await createJSON(attempt, "request", { ...service, journal, selection: {
          hostInstallationId: early.site, trust: answer.hostTrust, hostPolicy: answer.hostPolicy,
          preparation: { ...object(answer.preparation), noticeSha256: policy.noticeSha256 } } });
      }
      const selection = object((await read(at("request"))).selection), config = object(object(selection.preparation).config);
      const audit = comparisons(attempt);
      const { communityKey, ...wallets } = approved;
      audit.compare("approved", "settings", wallets, "wizard",
        { origin: object(config.app).origin, controller: config.controller, publisher: config.publisher });
      if (!await has("review")) {
        const planned = await part("plan", () => origin("plan", at("request")));
        const preview = await read(join(journal, "preview.json")), binding = object(preview.binding);
        check(planned.phase === "disarmed" && planned.review === hashJson(preview) && binding.hostInstallationId === early.site);
        audit.compare("registration", "settings", approved, "plan", { origin: binding.origin, controller: binding.controller,
          publisher: binding.publisher, communityKey: binding.communityKey });
        await createJSON(attempt, "review", { review: bytes32(planned.review), rows: audit.rows });
      }
      // Everything the handoff compares before it waits. After opening, a wrong input is too late.
      const plan = settings.plan({ name: String((await read(at("name"))).name), review: String((await read(at("review"))).review),
        request: await pinned("request"), credential: await pinned("credential") });
      await verifySelection({ plan, io: ports, source: key => pinnedJSON(plan.pins[key].path, plan.pins[key].sha256) },
        object((await read(join(journal, "preview.json"))).binding), selection, comparisons(attempt));
      await remember(attempt, "plan", plan);
    }

    const review = String((await read(at("review"))).review), before = await has("opened");
    // The time counts from before the opening, because its answer can get lost.
    if (!before) await createJSON(attempt, "opened", { atMs: Date.now() });
    const openedAtMs = Number((await read(at("opened"))).atMs), handoff = join(journal, "publishing-break");
    const window = await registrationWindow({ io: ports, dir: handoff, request: at("request"), review, help: closeRegistration,
      closeAtMs: openedAtMs + CLOSE_AFTER_MS });
    const unused = () => createJSON(attempt, "unused", { closedAtMs: Date.now() });
    try {
      if (before) {
        // The last start ended after opening. Close first, then look at what was sent.
        await window.close();
        if (!(await readdir(handoff)).includes("transaction.json") && !await window.sent()) {
          await unused();
          say("Registration was closed when the program stopped. Nothing was sent. Making a new plan.");
          return false;
        }
      } else {
        ports.guard(at("request"), review, openedAtMs + GUARD_AFTER_MS, join(attempt, "guard.log"));
        say("Opening registration. If this program ends, a second process closes it within a few minutes, while this computer " +
          'is on and online. By hand: node harness/enrollment-origin-cli.ts disarm "' + at("request") + '" ' + review);
        const opened = await part("open", () => window.origin("arm-service"));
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
    // The same settings on every start. This replaces a digest sent by a second person.
    await remember(directory, "settings", { sha256: pin }).catch(() => { throw new CommunityError("setup_settings_changed"); });
    const attempts = (await readdir(directory)).filter(name => /^attempt-[0-9]+$/.test(name)).length;
    // A window that closed without a registration is never opened again.
    const over = attempts > 0 && (await readdir(join(directory, "attempt-" + attempts))).includes("unused.json");
    for (let number = over || !attempts ? attempts + 1 : attempts; !await run(number); number++);
  });
}

if (import.meta.main) {
  process.umask(0o077);
  const [file, look, ...rest] = process.argv.slice(2);
  if (!file || !look || rest.length) {
    process.stderr.write('{"error":"setup_arguments_required"}\n');
    process.exitCode = 1;
  } else try {
    await runSetup(file, look, terminal);
  } catch (error) {
    const code = error instanceof CommunityError && /^[a-z0-9_]{1,96}$/.test(error.code) ? error.code : "setup_stopped";
    process.stderr.write(JSON.stringify({ error: code }) + "\n" + (code === "setup_window_elapsed"
      ? "Nothing was registered and registration is closed. Start the same command again when the owner is ready for approval 2.\n"
      : "Stopped. Keep all records. Registration is closed, unless a line above says that it could not be closed. Start the same command again to continue. It never repeats a registration, a signature or a deployment.\n"));
    process.exitCode = 1;
  }
}
