import { execFile, spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { hash } from "../deploy/linux/backend-state.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { observeApproval } from "./managed-install-host.ts";
import { buildRegistrationFromInput } from "./managed-registration-cli.ts";
import { loadManagedWeb2Package } from "./managed-web2-operations.ts";
import { loadWorkerBuild } from "./managed-worker-prebundle.ts";
import { preparedDeliveryModule } from "./managed-configuration-delivery.ts";
import { recognizeDenial } from "./launch-break-approvals.ts";
import { check } from "./launch-break-inputs.ts";
import { setTimeout } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bytes32, CommunityError, hashText, insist, object } from "../packages/community/common.ts";
import { infisicalTarget } from "../packages/community/infisical-target.ts";
import { infisicalRoleStore, postOnce } from "./create-install-roles.ts";
import { isCode } from "./launch-cli.ts";
import { quote, serverScript } from "./launch-break-server.ts";
import { readSecret } from "./launch-deploy.ts";
import { keptLogins } from "./launch-login.ts";
import { clearLeftKey } from "./launch-key-custody.ts";
import { preflightManagedInfisicalGate } from "./managed-gate-lifetime.ts";
import { startGuard } from "./launch-registration-guard.ts";
import { unanswered, unopened } from "./launch-registration-window.ts";
import type { Ports } from "./launch-break-inputs.ts";

/** Every question of one run to its server uses one connection while it is
 * open. Its socket is in a new private folder, so no other run and no other
 * server can meet it. `end` closes it. After a kill it ends within a minute.
 * `stage` changes the server, so it never relies on a connection that may have
 * died unnoticed: a lost reply there would leave the result unknown. */
export function sharedConnection(destination: string[], runtime: string | undefined) {
  const common = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes", "-oForwardAgent=no",
    "-oConnectTimeout=15", "-oServerAliveInterval=5", "-oServerAliveCountMax=3"];
  // Without the private memory folder of this login each question connects anew.
  const info = runtime && /^\/[A-Za-z0-9_/-]{1,40}$/.test(runtime) ? lstatSync(runtime, { throwIfNoEntry: false }) : undefined;
  let folder = info?.isDirectory() && info.uid === process.getuid!() && !(info.mode & 0o077) ? mkdtempSync(join(runtime!, "pirate-")) : undefined;
  const options = (action: string) => [...common, ...(folder && action !== "stage"
    ? ["-oControlMaster=auto", "-oControlPersist=60", "-oControlPath=" + join(folder, "c")] : ["-oControlMaster=no", "-oControlPath=none"])];
  return { options, end() {
    if (!folder) return;
    spawnSync("/usr/bin/ssh", [...options("end"), "-O", "exit", ...destination],
      { env: { PATH: "/usr/bin:/bin", ...(process.env.HOME ? { HOME: process.env.HOME } : {}) }, timeout: 5000, stdio: "ignore" });
    rmSync(folder, { recursive: true, force: true });
    folder = undefined;
  } };
}

const folder = fileURLToPath(new URL("../", import.meta.url)).slice(0, -1);
const login = ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "INFISICAL_PROFILE"];
function environment() {
  const env = process.env;
  insist(Object.keys(env).every(key => login.includes(key)) && env.PATH && env.HOME && env.INFISICAL_PROFILE &&
    !/[\x00-\x1f]/.test(env.INFISICAL_PROFILE) && env.INFISICAL_PROFILE.trim() === env.INFISICAL_PROFILE,
    "break_clean_environment_required");
  return { ...env };
}

const waits = new Set<string>([...unanswered, ...unopened, "registration_inclusion_unconfirmed", "registration_export_observation_changed",
  "install_receipt_unavailable", "managed_registration_not_safe", "managed_canonical_unavailable"]);
export function lostRead(result: { status: number | null; signal: string | null; stdout: string; error?: Error }) {
  return result.status === 255 || (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ||
    (result.status === 0 && !result.stdout?.trim() && !result.signal);
}
/** The last line of a stream, if it is the JSON object of our own commands. */
const lastReply = (text: string) => {
  try { return object(JSON.parse(text.trim().split("\n").at(-1)!)); } catch { return {}; }
};
// Never relay a child stream, argv, SDK exception or provider message. Only a
// code of ours passes, under the name of the command that gave it.
// Not synchronous, because closing the registration runs beside other commands.
async function invoke(who: string, program: string, args: string[], env: NodeJS.ProcessEnv, input: string | Promise<string> = "", readOnly = false,
  firstRow?: (row: Record<string, unknown>) => void) {
  const result = await new Promise<{ status: number | null; signal: string | null; stdout: string; stderr: string; error?: Error }>(done => {
    const child = execFile(program, args, { encoding: "utf8", env, timeout: readOnly ? 60000 : 30 * 60_000,
      maxBuffer: 16 * 1024 ** 2, cwd: process.cwd() }, (error, stdout, stderr) => {
      const status = error ? typeof error.code === "number" ? error.code : null : 0;
      const timedOut = error?.killed && String(error.code) !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      done({ status, signal: error?.signal ?? null, stdout, stderr, ...(error && status === null
        ? { error: timedOut ? Object.assign(Error(), { code: "ETIMEDOUT" }) : error } : {}) });
    });
    // A child that ends before it reads its input reports that by its status.
    child.stdin!.on("error", () => {});
    Promise.resolve(input).then(text => child.stdin!.end(text));
    let seen = "";
    if (firstRow) child.stdout!.on("data", part => {
      if (seen.includes("\n")) return;
      seen += part;
      if (!seen.includes("\n")) return;
      // A refusal is no plan. It is reported when the command ends.
      const row = lastReply(seen.slice(0, seen.indexOf("\n")));
      if (row.phase !== undefined) firstRow(row);
    });
  });
  if (readOnly && lostRead(result))
    return { connectionLost: true };
  if (result.error || result.signal) {
    terminal.notice(who + " was stopped before it answered.");
    throw new CommunityError("break_interrupted");
  }
  if (result.status === 0) try { return object(JSON.parse(firstRow ? result.stdout.trim().split("\n").at(-1)! : result.stdout)); }
  catch { throw new CommunityError("break_child_reply_unreadable"); }
  const reply = [result.stderr, result.stdout].map(lastReply).find(row => row.error !== undefined) ?? {};
  if (waits.has(String(reply.error))) return { error: reply.error };
  // `stockCode` is the refusal of the command that a command of ours ran.
  const codes = [reply.error, reply.stockCode].filter(isCode);
  terminal.notice(who + " refused" + (codes.length ? ": " + codes.join(", ") : " and gave no reason that can be shown") + ".");
  throw new CommunityError(codes[0] ?? "break_child_refused");
}

/** One process that plans, waits for the review and then opens. */
export function conversation(args: string[], env: NodeJS.ProcessEnv): ReturnType<Ports["opening"]> {
  let answer!: (text: string) => void, first!: (row: Record<string, unknown>) => void;
  const input = new Promise<string>(done => { answer = done; }), row = new Promise<Record<string, unknown>>(done => { first = done; });
  const finished = invoke("enrollment-origin-cli", process.execPath, args, env, input, false, first);
  // Without an answer nobody waits for its end.
  finished.catch(() => {});
  return { planned: Promise.race([row, finished]), arm(review) { answer(review + "\n"); return finished; }, drop: () => answer("") };
}

const site = infisicalTarget("https://app.infisical.com", "staging");
const logins = keptLogins<Awaited<ReturnType<typeof preflightManagedInfisicalGate>>>();
const asOperator = () => preflightManagedInfisicalGate({ env: { ...environment(), INFISICAL_AUTH_MODE: "cli", INFISICAL_SITE_URL: site.siteUrl } });
const operatorRead = (at: Parameters<typeof readSecret>[1]) => logins.use("operator", asOperator, sdk => readSecret(sdk, at));
const connections = new Map<string, ReturnType<typeof sharedConnection>>();
/** At every end of the program: drops the logins and closes the shared connection. */
export function endTerminal() {
  logins.end();
  for (const connection of connections.values()) connection.end();
  connections.clear();
}
/** The same after Ctrl-C, a closed terminal or a request to stop. The signal then ends the program as before. */
export function endOnSignals() {
  for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"] as const) process.once(signal, () => {
    endTerminal();
    process.kill(process.pid, signal);
  });
}

export const terminal: Ports = {
  notice(message) { process.stderr.write(message + "\n"); },
  async wait(ms) { await setTimeout(ms); },
  paste(plan, values, digest) {
    check(process.stderr.isTTY);
    this.notice("Hold for the reviewer's approval of this block SHA-256 " + digest + ". Administrator only. Create absent shared names once.");
    this.notice("https://app.infisical.com staging " + plan.automationProject + " /services/" + plan.prefix + "/automation");
    this.notice(JSON.stringify(values));
  },
  async release(plan) {
    insist(environment().INFISICAL_PROFILE === plan.operatorProfile, "break_profile_mismatch");
    insist(process.cwd() === folder && await realpath(folder) === folder && process.execPath === join(folder, "bin/node"), "break_tools_folder_required");
    const digest = hash(await readFile(join(folder, "SHA256SUMS")));
    const result = spawnSync("/usr/bin/sha256sum", ["--check", "--strict", "--quiet", "SHA256SUMS"],
      { cwd: folder, env: {}, timeout: 600000, stdio: "ignore" });
    insist(result.status === 0, "break_tools_files_changed");
    await loadWorkerBuild(plan.pins.workers);
    return digest;
  },
  async activation(config, packet, sealDigest) {
    const { r } = authenticateInstalledWeb2ManagedServiceInputs(
      packet.record as Parameters<typeof authenticateInstalledWeb2ManagedServiceInputs>[0],
      config.inputsTrust as TrustAnchor, String(config.installationId));
    await observeApproval(config as unknown as Parameters<typeof observeApproval>[0], r, bytes32(sealDigest));
  },
  registration(input, trust) { return buildRegistrationFromInput(input, trust as unknown as TrustAnchor); },
  hostPlan(record, trust) {
    return object(verifyRecord(record as unknown as SignedRecord<unknown>, trust as unknown as TrustAnchor));
  },
  packet(record, trust, site) {
    const { body, r } = authenticateInstalledWeb2ManagedServiceInputs(record as unknown as Parameters<typeof authenticateInstalledWeb2ManagedServiceInputs>[0], trust as unknown as TrustAnchor, site);
    return { profileHash: body.managedProfileHash, generation: body.managedProfileGeneration,
      credential: r.credential, transaction: r.registrationOriginal.transactionHash };
  },
  async package(plan, directory, expected, profileHash) {
    const { profile } = await loadManagedWeb2Package(directory, bytes32(profileHash));
    const workers = await loadWorkerBuild(plan.pins.workers);
    const bundles = (["publishing", "recognition"] as const).map((kind, index) => {
      const delivered = preparedDeliveryModule(workers[kind], kind, expected.publishing, expected.recognition);
      const digest = hashText(delivered.text);
      check(profile.bundles[index]?.sha256 === digest && profile.configurationDelivery[kind] === delivered.digest);
      return digest;
    });
    check(profile.sourceHashes["apps/managed-moderation/alchemy.run.ts"] ===
      hashText(await readFile(join(folder, "apps/managed-moderation/alchemy.run.ts"), "utf8")) &&
      !object(profile).operatorSigning && profile.identity.prefix === plan.prefix);
    const { prefix, publishing, recognition, trust, admissionMigrationName, admissionWindowRotationMigrationName,
      recognitionMigrationName, recognitionOperationsMigrationName } = profile;
    return { bundles, inputs: { prefix, planId: profile.identity.planId, publishing, recognition, trust,
      admissionMigrationName, admissionWindowRotationMigrationName, recognitionMigrationName, recognitionOperationsMigrationName } };
  },
  async command(name, args, capture) {
    const env = environment();
    if (capture) {
      insist(name === "launch-evidence-capture", "break_capture_required");
      const secretName = args[0] === "catalog" ? "ACRCLOUD_CATALOG_TOKEN" : "CLOUDFLARE_API_TOKEN";
      const value = await operatorRead({ projectId: capture.automationProject, secretName,
        secretPath: "/services/" + capture.prefix + "/automation", environment: "staging" });
      return invoke(name + " " + args[0], process.execPath, [join(folder, "harness/launch-evidence-capture.ts"), ...args],
        { PATH: "/usr/bin:/bin", [secretName]: value });
    }
    const action = args[args.indexOf("--action") + 1]!;
    return invoke(name + (/^[a-z-]{1,40}$/.test(action) && !action.startsWith("-") ? " " + action : ""), process.execPath, [join(folder, "harness/" + name + ".ts"), ...args], env);
  },
  opening: request => conversation([join(folder, "harness/enrollment-origin-cli.ts"), "plan-and-arm", request], environment()),
  leftKey: () => clearLeftKey(),
  guard(request, review, closeAtMs, log) {
    check(startGuard({ request, review, closeAtMs, log, env: environment() }));
  },
  async approvals(plan) {
    check(environment().INFISICAL_PROFILE === plan.operatorProfile);
    const at = (secretName: string) => ({ projectId: plan.projectId, secretPath: "/services/" + plan.prefix + "/bootstrap",
      environment: site.environment, secretName });
    const asMachine = async () => {
      const client = await operatorRead(at("INFISICAL_CLIENT_ID"));
      check(client === plan.clientId);
      return preflightManagedInfisicalGate({ env: {
        INFISICAL_AUTH_MODE: "machine", INFISICAL_SITE_URL: site.siteUrl, INFISICAL_CLIENT_ID: client,
        INFISICAL_CLIENT_SECRET: await operatorRead(at("INFISICAL_CLIENT_SECRET")),
      } });
    };
    type Store = ReturnType<typeof infisicalRoleStore>;
    const machine = <R>(ask: (store: Store) => Promise<R>) => logins.use("machine", asMachine,
      sdk => ask(infisicalRoleStore(sdk, plan.automationProject, async () => { throw Error(); }, site)));
    return { has: where => machine(store => store.has(where)), read: where => machine(store => store.read(where)),
      async replace({ secretPath, secretName }, secretValue) {
        await logins.use("operator", asOperator, sdk => sdk.secrets().updateSecret(secretName, { projectId: plan.automationProject,
          environment: site.environment, secretPath, secretValue }));
      }, async writer() {
        // Logged in before the caller records that it sends.
        await logins.get("operator", asOperator);
        return { create: (where, value) => logins.use("operator", asOperator,
          sdk => infisicalRoleStore(sdk, plan.automationProject, recognizeDenial(postOnce), site).create(where, value)) };
      } };
  },
  async host(plan, action, data, enrollment) {
    const env = environment();
    const script = serverScript(plan, action, data, enrollment);
    const connection = connections.get(plan.admin) ?? sharedConnection(["--", plan.admin], env.XDG_RUNTIME_DIR);
    connections.set(plan.admin, connection);
    const result = await invoke("The server (" + action + ")", "/usr/bin/ssh", [...connection.options(action), "--", plan.admin,
      "/bin/bash -c " + quote(script)], env, action === "stage" && data
        ? JSON.stringify(data.receiver) + "\n" + JSON.stringify(data.packet) + "\n" : "", action !== "stage");
    if ("connectionLost" in result) check(action !== "stage");
    return result;
  },
};
