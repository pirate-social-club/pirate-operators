import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hashJson, insist, object } from "../packages/community/common.ts";
import { infisicalTarget } from "../packages/community/infisical-target.ts";
import { infisicalRoleStore, postOnce } from "./create-install-roles.ts";
import { openInfisicalCli } from "./launch-deploy.ts";
import { preflightManagedInfisicalGate } from "./managed-gate-lifetime.ts";
import type { Ports } from "./launch-break-inputs.ts";

const login = ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "INFISICAL_PROFILE"];
function environment() {
  const env = process.env;
  insist(Object.keys(env).every(key => login.includes(key)) && env.PATH && env.HOME && env.INFISICAL_PROFILE &&
    !/[\x00-\x1f]/.test(env.INFISICAL_PROFILE) && env.INFISICAL_PROFILE.trim() === env.INFISICAL_PROFILE,
    "break_clean_environment_required");
  return { ...env };
}

const waits = new Set(["registration_inclusion_unconfirmed", "registration_export_observation_changed",
  "install_receipt_unavailable"]);
// Never relay a child stream, argv, SDK exception or provider message.
function invoke(program: string, args: string[], env: NodeJS.ProcessEnv, input = "") {
  const result = spawnSync(program, args, { input, encoding: "utf8", env, timeout: 30 * 60_000,
    maxBuffer: 16 * 1024 ** 2, cwd: fileURLToPath(new URL("../", import.meta.url)) });
  insist(!result.error && !result.signal, "break_interrupted");
  if (result.status === 0) return object(JSON.parse(result.stdout));
  const error = object(JSON.parse(result.stderr.trim() || result.stdout)).error;
  insist(typeof error === "string" && waits.has(error), "break_child_refused");
  return { error };
}

// All remote programs are fixed. The alias must already have a trusted host
// key and administrator access. No owner session or forwarding is requested.
const registration = `sudo -n jq -ce '
  .enrollment as $e | [$e.operations[]? | select(.kind == "registration")] as $ops |
  if ($ops | length) == 0 then {state:"waiting"}
  elif ($ops | length) != 1 then error("ambiguous")
  elif $ops[0].state == "consumed" then
    {state:"consumed", enrollmentId:$e.enrollmentId, transactionHash:$ops[0].transactionHash}
  elif (["planned","signed","dispatched"] | index($ops[0].state)) != null then {state:"waiting"}
  else error("stopped") end' "$STATE/wizard/web2-wizard-original.json"`;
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
  async approve(label, digest, review) {
    insist(process.stdin.isTTY && process.stderr.isTTY, "break_attended_required");
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
      process.stderr.write(JSON.stringify(review, null, 2) + "\n");
      return await prompt.question(label + " " + digest + "\nEnter the independently reviewed digest to continue. ");
    } finally { prompt.close(); }
  },
  async command(name, args, capture) {
    const env = environment();
    if (capture) {
      insist(name === "launch-evidence-capture", "break_capture_required");
      const secretName = args[0] === "catalog" ? "ACRCLOUD_CATALOG_TOKEN" : "CLOUDFLARE_API_TOKEN";
      const read = await openInfisicalCli("https://app.infisical.com", env);
      const value = await read({ projectId: capture.automationProject, secretName,
        secretPath: "/services/" + capture.prefix + "/automation", environment: "staging" });
      return invoke(process.execPath, ["harness/launch-evidence-capture.ts", ...args],
        { PATH: "/usr/bin:/bin", [secretName]: value });
    }
    return invoke(process.execPath, ["harness/" + name + ".ts", ...args], env);
  },
  async approvals(plan) {
    const target = infisicalTarget("https://app.infisical.com", "staging");
    const sdk = await preflightManagedInfisicalGate({
      env: { ...environment(), INFISICAL_AUTH_MODE: "cli", INFISICAL_SITE_URL: target.siteUrl },
    });
    return infisicalRoleStore(sdk, plan.automationProject, postOnce, target);
  },
  async host(plan, action, data) {
    const env = environment();
    let command: string;
    if (action === "registration") command = registration;
    else if (action === "records") command = records;
    else if (action === "activation") command = activation;
    else if (action === "before-approval") command = `sudo -n test ! -e "$STATE/wizard/web2-signing-accepted.json"
printf '%s\\n' '{"pending":true}'`;
    else {
      insist(data, "break_packet_required");
      const handback = hashJson(data.receiver), seal = hashJson(data.packet);
      command = `dir="$WORK/handoff-${handback}"
${action === "stage" ? `as_service mkdir -m 700 "$dir"
as_service /bin/bash -c 'set -euC; umask 077
  IFS= read -r receiver
  IFS= read -r packet
  printf "%s\\n" "$receiver" > "$1/receiver.json"
  printf "%s\\n" "$packet" > "$1/sealed.json"' bash "$dir"` : ""}
release_run web2-managed-delivery-cli.ts --action ${action === "stage" ? "stage-attended" : "read-attended"} \
  --config "$dir/receiver.json" --commitment ${handback} --packet "$dir/sealed.json" --seal-digest ${seal}`;
    }
    const script = `set -eu -o pipefail
umask 077
. "$HOME/server.env"
test "$SITE" = ${quote(plan.site)}
test "$STATE" = ${quote(plan.state)}
${command}`;
    return invoke("/usr/bin/ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
      "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oConnectTimeout=15", "--", plan.admin,
      "/bin/bash -c " + quote(script)], env, action === "stage" && data
        ? JSON.stringify(data.receiver) + "\n" + JSON.stringify(data.packet) + "\n" : "");
  },
};
