// What the program runs on the server over SSH: one fixed script for each action.
import { hashJson, insist } from "../packages/community/common.ts";
import { fresh, type BreakPlan, type Ports } from "./launch-break-inputs.ts";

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
// Separate projection for the disabled first-opening check. Keep the signature on the host.
const firstApproval = `$w[0] as $j | $j.request as $r | $j.plan as $plan | $j.prepared as $p |
  $p.enrollment as $e | ($r | has("hostnameMode")) as $primary |
  if $j.schema == "pirate.web2-wizard-original/1" and $j.phase == "prepared" and
    ($j | has("pending") and has("enrollment") and has("installDraft") and has("installPlan") and
      has("installationCommitment") and has("observation")) and
    $j.pending == null and $j.enrollment == null and
    (($j.installDraft == null) == ($j.installPlan == null)) and
    $j.installationCommitment == null and $j.observation == null and
    ($j.controllerSignature | type == "string" and startswith("0x") and length >= 4 and
      length <= 32770 and length % 2 == 0 and (.[2:] | test("[^a-fA-F0-9]") | not)) and
    $r.name == $plan.config.app.label and $r.origin == $plan.config.app.origin and
    $r.controller == $plan.config.controller and $r.publisher == $plan.config.publisher and
    (if $primary then $r.hostnameMode == "hns-primary" and $r.hostInstallationId == $site and
       $r.origin == ("https://" + $r.hostname) and ($r | has("originOperationId") | not)
     else ($r | (has("hostname") or has("hostInstallationId")) | not) end) and
    $e == {schema:$p.schema,id:$p.enrollmentId,expiresAt:$p.expiresAt,plan:$plan,
      inviteId:null,allowanceId:null,policyHash:$j.policyHash,noticeSha256:$e.noticeSha256} and
    $p.typedData.message.enrollmentId == $p.enrollmentId and $p.typedData.message.expiresAt == ($p.expiresAt | tostring)
  then {primary:$primary,policyHash:$j.policyHash,noticeSha256:$e.noticeSha256,registrar:$plan.registrar,
    registrarRevision:$plan.registrarRevision,commitment:$plan.commitment,challenge:($p | {schema,enrollmentId,expiresAt,typedData})}
  else error("first approval changed") end`;

/** Public values only. The signature is reduced to whether it exists. */
const approved = (first: boolean) => `w="$STATE/wizard/web2-wizard-original.json"
if sudo -n test -f "$w"; then${first ? `
  m="$STATE/wizard/web2-wizard-initialized.json"
  sudo -n test ! -L "$STATE/wizard" && sudo -n test ! -L "$w" && sudo -n test -f "$m" && sudo -n test ! -L "$m"
  sudo -n /bin/bash -c 'shopt -s nullglob dotglob; set -- "$1"/.web2-*.tmp "$1"/.unfinished-*; test $# -eq 0' bash "$STATE/wizard"` : ""}
  sudo -n jq -cen ${first ? '--arg site "$SITE" --slurpfile m "$m" ' : ""}--slurpfile w "$w" --slurpfile policy "$KEYS/signed/binding-policy.json" --slurpfile steps "$SETUP/steps.json" '
    if ($w|length)!=1 or ($policy|length)!=1 or ($steps|length)!=1${first ? " or ($m|length)!=1" : ""} then error("ambiguous")${first ? `
    elif $m[0] != {schema:"pirate.web2-wizard-initialized/1",policyHash:$w[0].policyHash} then error("first approval changed")` : ""}
    elif $w[0].controllerSignature == null then {waiting:true}
    else {name:$w[0].request.name, preparation:($w[0].plan | {profile,config,uri}), hostPolicy:$policy[0],
      hostTrust:$steps[0].issuer.trust, credential:$steps[0].credential${first ? ", signed:(" + firstApproval + ")" : ""}} end'
else
  sudo -n test ! -e "$w"${first ? `
  sudo -n /bin/bash -c 'shopt -s nullglob dotglob; set -- "$1"/.web2-*.tmp "$1"/.unfinished-*; test $# -eq 0' bash "$STATE/wizard"` : ""}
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

export const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

export function serverScript(plan: BreakPlan, action: Parameters<Ports["host"]>[1] | "first-approval", data?: Parameters<Ports["host"]>[2]) {
  let command: string;
  if (action === "registration") command = registration;
  else if (action === "approved" || action === "first-approval") command = approved(action === "first-approval");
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
  return `set -eu -o pipefail
umask 077
. "$HOME/server.env"
test "$SITE" = ${quote(plan.site)}
test "$STATE" = ${quote(plan.state)}
${command}`;
}
