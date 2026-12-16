// Canonical digests of private launch records. Reads one file and prints digests.
import { rawDigest } from "../deploy/linux/backend-state.ts";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { exact, hashJson, insist, object } from "../packages/community/common.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { options, pinnedJSON, report } from "./launch-cli.ts";

await report(async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "record") {
    const args = options(rest, ["file", "sha256"]);
    const value = await pinnedJSON(args.file, args.sha256);
    return { ok: true, fileSha256: args.sha256, canonicalDigest: hashJson(value) };
  }
  insist(command === "draft", "launch_arguments_invalid");

  // The host's signed install plan. planId and planDigest come from the Wizard's
  // saved plan, so a matching digest ties this body to that plan.
  const args = options(rest, ["file", "sha256", "plan-id", "plan-digest"]);
  insist(rawDigest(args["plan-digest"]), "launch_plan_digest_invalid");
  const record = await pinnedJSON(args.file, args.sha256);
  exact(record, ["schema", "keyId", "body", "signature"]);
  const plan = object(record.body);
  insist(record.schema === "pirate.local-signed-record/1" &&
    plan.schema === "pirate.linux-web2-install-plan/1", "launch_plan_schema_invalid");
  insist(plan.planId === args["plan-id"] && canonicalDigest(plan) === args["plan-digest"],
    "launch_plan_changed", 409);
  // The same parse and digest as web2PublishingActivationBodyFor.
  return { ok: true, fileSha256: args.sha256, planId: plan.planId, planDigest: args["plan-digest"],
    draftDigest: hashJson(linuxWeb2DraftFrom(plan.draft)) };
});
