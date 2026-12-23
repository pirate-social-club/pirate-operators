import { execFile, spawnSync } from "node:child_process";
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
import { check, fresh } from "./launch-break-inputs.ts";
import { setTimeout } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bytes32, CommunityError, hashText, hashJson, insist, object } from "../packages/community/common.ts";
import { infisicalTarget } from "../packages/community/infisical-target.ts";
import { infisicalRoleStore, postOnce } from "./create-install-roles.ts";
import { isCode } from "./launch-cli.ts";
import { openInfisicalCli } from "./launch-deploy.ts";
import { clearLeftKey } from "./launch-key-custody.ts";
import { preflightManagedInfisicalGate } from "./managed-gate-lifetime.ts";
import { startGuard } from "./launch-registration-guard.ts";
import { unanswered, unopened } from "./launch-registration-window.ts";
import type { Ports } from "./launch-break-inputs.ts";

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
  "install_receipt_unavailable"]);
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
async function invoke(who: string, program: string, args: string[], env: NodeJS.ProcessEnv, input = "", readOnly = false) {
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
    child.stdin!.end(input);
  });
  if (readOnly && lostRead(result))
    return { connectionLost: true };
  if (result.error || result.signal) {
    terminal.notice(who + " was stopped before it answered.");
    throw new CommunityError("break_interrupted");
  }
  if (result.status === 0) try { return object(JSON.parse(result.stdout)); }
  catch { throw new CommunityError("break_child_reply_unreadable"); }
  const reply = [result.stderr, result.stdout].map(lastReply).find(row => row.error !== undefined) ?? {};
  if (waits.has(String(reply.error))) return { error: reply.error };
  // `stockCode` is the refusal of the command that a command of ours ran.
  const codes = [reply.error, reply.stockCode].filter(isCode);
  terminal.notice(who + " refused" + (codes.length ? ": " + codes.join(", ") : " and gave no reason that can be shown") + ".");
  throw new CommunityError(codes[0] ?? "break_child_refused");
}

// All remote programs are fixed. The alias must already have a trusted host
// key and administrator access. No owner session or forwarding is requested.
const registration = `sudo -n jq -ce '
  .enrollment as $e | [$e.operations[]? | select(.kind == "registration")] as $ops |
  if ($ops | length) == 0 then {state:"waiting"}
  elif ($ops | length) != 1 then error("ambiguous")
  elif $ops[0].state == "consumed" then
    {state:"consumed", enrollmentId:$e.enrollmentId, transactionHash:$ops[0].transactionHash}
  elif $ops[0].state == "planned" then {state:"waiting"}
  elif (["signed","dispatched"] | index($ops[0].state)) != null then {state:"waiting", sent:true}
  else error("stopped") end' "$STATE/wizard/web2-wizard-original.json"`;
/** Public values only. The signature is reduced to whether it exists. */
const approved = `w="$STATE/wizard/web2-wizard-original.json"
if sudo -n test -f "$w"; then
  sudo -n jq -cen --slurpfile w "$w" --slurpfile policy "$KEYS/signed/binding-policy.json" --slurpfile steps "$SETUP/steps.json" '
    if ($w|length)!=1 or ($policy|length)!=1 or ($steps|length)!=1 then error("ambiguous")
    elif $w[0].controllerSignature == null then {waiting:true}
    else {name:$w[0].request.name, preparation:($w[0].plan | {profile,config,uri}), hostPolicy:$policy[0],
      hostTrust:$steps[0].issuer.trust, credential:$steps[0].credential} end'
else
  sudo -n test ! -e "$w"
  printf '%s\\n' '{"waiting":true}'
fi`;
const records = `sudo -n jq -cen --slurpfile w "$STATE/wizard/web2-wizard-original.json" \
  --slurpfile original "$STATE/plans/web2-original.json" '
  if ($w|length) == 1 and ($original|length) == 1 then
    {input: ($w[0] | {schema:"pirate.public-registration-input/1",plan,deployment,enrollment}),
     plan: ($w[0].installPlan | {planId, planDigest}), original:$original[0]}
  else error("ambiguous") end'`;
const activation = `a="$STATE/admission/web2-publishing-activation.json"
b="$STATE/plans/web2-publishing-activation-applied.json"
if sudo -n test -f "$b"; then
  sudo -n test -f "$STATE/wizard/web2-signing-accepted.json"
  sudo -n jq -cen --slurpfile a "$a" --slurpfile b "$b" '
    if ($a|length)==1 and ($b|length)==1 then {activation:$a[0], applied:$b[0]}
    else error("ambiguous") end'
else
  sudo -n test ! -e "$b"
  printf '%s\\n' '{"waiting":true}'
fi`;

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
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
      const read = await openInfisicalCli("https://app.infisical.com", env);
      const value = await read({ projectId: capture.automationProject, secretName,
        secretPath: "/services/" + capture.prefix + "/automation", environment: "staging" });
      return invoke(name + " " + args[0], process.execPath, [join(folder, "harness/launch-evidence-capture.ts"), ...args],
        { PATH: "/usr/bin:/bin", [secretName]: value });
    }
    const action = args[args.indexOf("--action") + 1]!;
    return invoke(name + (/^[a-z-]{1,40}$/.test(action) && !action.startsWith("-") ? " " + action : ""), process.execPath, [join(folder, "harness/" + name + ".ts"), ...args], env);
  },
  leftKey: () => clearLeftKey(),
  guard(request, review, closeAtMs, log) {
    check(startGuard({ request, review, closeAtMs, log, env: environment() }));
  },
  async approvals(plan) {
    const target = infisicalTarget("https://app.infisical.com", "staging");
    const env = environment();
    check(env.INFISICAL_PROFILE === plan.operatorProfile);
    const read = await openInfisicalCli(target.siteUrl, env);
    const login = (secretName: string) => read({ projectId: plan.projectId, secretPath: "/services/" + plan.prefix + "/bootstrap",
      environment: target.environment, secretName });
    const client = await login("INFISICAL_CLIENT_ID");
    check(client === plan.clientId);
    const machine = await preflightManagedInfisicalGate({ env: {
      INFISICAL_AUTH_MODE: "machine", INFISICAL_SITE_URL: target.siteUrl, INFISICAL_CLIENT_ID: client,
      INFISICAL_CLIENT_SECRET: await login("INFISICAL_CLIENT_SECRET"),
    } });
    const reader = infisicalRoleStore(machine, plan.automationProject, async () => { throw Error(); }, target);
    const operator = () => preflightManagedInfisicalGate({
      env: { ...env, INFISICAL_AUTH_MODE: "cli", INFISICAL_SITE_URL: target.siteUrl },
    });
    return { has: reader.has, read: reader.read, async replace({ secretPath, secretName }, secretValue) {
      await (await operator()).secrets().updateSecret(secretName, { projectId: plan.automationProject,
        environment: target.environment, secretPath, secretValue });
    }, async create(at, value) {
      const writer = infisicalRoleStore(await operator(), plan.automationProject, recognizeDenial(postOnce), target);
      await writer.create(at, value);
    } };
  },
  async host(plan, action, data) {
    const env = environment();
    let command: string;
    if (action === "registration") command = registration;
    else if (action === "approved") command = approved;
    else if (action === "records") command = records;
    else if (action === "activation") command = activation;
    else if (action === "before-approval") command = `if sudo -n test -f "$STATE/wizard/web2-signing-accepted.json"; then
  echo '{"pending":false}'
else
  sudo -n test ! -e "$STATE/wizard/web2-signing-accepted.json"
  echo '{"pending":true}'
fi`;
    else {
      insist(data, "break_packet_required");
      const handback = hashJson(data.receiver), seal = hashJson(data.packet);
      command = `dir="$WORK/handoff-${handback}"
${action === "stage" ? `upload="$dir-${fresh()}"
as_service mkdir -m 700 "$upload"
as_service /bin/bash -c 'set -euC; umask 077
  IFS= read -r receiver
  IFS= read -r packet
  printf "%s\\n" "$receiver" > "$1/receiver.json"
  printf "%s\\n" "$packet" > "$1/sealed.json"' bash "$upload"
if as_service test -d "$dir"; then
  as_service cmp -s "$upload/receiver.json" "$dir/receiver.json"
  as_service cmp -s "$upload/sealed.json" "$dir/sealed.json"
else
  as_service mv -T "$upload" "$dir"
fi` : ""}
release_run web2-managed-delivery-cli.ts --action ${action === "stage" ? "stage-attended" : "read-attended"} \
  --config "$dir/receiver.json" --commitment ${handback} --packet "$dir/sealed.json" --seal-digest ${seal}`;
    }
    const script = `set -eu -o pipefail
umask 077
. "$HOME/server.env"
test "$SITE" = ${quote(plan.site)}
test "$STATE" = ${quote(plan.state)}
${command}`;
    const result = await invoke("The server (" + action + ")", "/usr/bin/ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
      "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oConnectTimeout=15", "-oServerAliveInterval=5", "-oServerAliveCountMax=3", "--", plan.admin,
      "/bin/bash -c " + quote(script)], env, action === "stage" && data
        ? JSON.stringify(data.receiver) + "\n" + JSON.stringify(data.packet) + "\n" : "", action !== "stage");
    if ("connectionLost" in result) check(action !== "stage");
    return result;
  },
};
