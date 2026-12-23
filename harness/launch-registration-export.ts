// Export the original registration transaction from public chain reads.
// The stock host authenticator rebuilds the bytes, requires their hash to match
// and calls back only after its block, receipt, event and current
// configuration checks have all passed. This file adds no reconstruction.
import { keccak256, type Hex } from "viem";
import { authenticateWeb2Enrollment } from "../deploy/linux/web2-profile-authority.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { megaethReadClient } from "../packages/community/chain.ts";
import { bytes32, canonical, exact, hashText, insist } from "../packages/community/common.ts";
import { assertDeployment, parsePlan, parsePolicyDocument, planDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { parseWeb2RegistrationTransaction } from "../packages/community/web2-registration-chain.ts";
import { communityIpfsTransport, isWeb2Deployment, validateCommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { destination, options, pinnedJSON, report } from "./launch-cli.ts";

await report(async () => {
  const argv = process.argv.slice(2);
  const fields = ["input", "input-sha256", "policy", "policy-sha256",
    "observation", "observation-sha256", "output"] as const;
  const included = argv.includes("--confirmation");
  const args = included ? options(argv, [...fields, "confirmation"]) : options(argv, fields);
  if (included) insist("confirmation" in args && args.confirmation === "included", "launch_arguments_invalid");
  const write = await destination(args.output);

  // Public fields projected from the Wizard journal. Extra fields refuse, so a
  // whole journal with its signatures cannot be supplied by mistake.
  const input = await pinnedJSON(args.input, args["input-sha256"]);
  exact(input, ["schema", "plan", "deployment", "enrollment"]);
  insist(input.schema === "pirate.public-registration-input/1", "registration_export_schema_invalid");
  const plan = parsePlan(input.plan);
  const document = planDocument(plan);
  insist(canonical(document) === canonical(input.plan), "registration_export_plan_changed", 409);

  // The reviewed service policy selects the directory and registrar. The plan
  // cannot vouch for its own.
  const policy = parsePolicyDocument(await pinnedJSON(args.policy, args["policy-sha256"]));
  assertDeployment(policy, plan);

  const deployment = validateCommunityDeploymentProfile(input.deployment);
  insist(isWeb2Deployment(deployment), "web2_deployment_required");
  insist(deployment.planId === plan.commitment.slice(2) &&
    canonical(deployment.directoryProfile) === canonical(document.profile),
    "registration_export_deployment_changed", 409);
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: deployment.name,
    origin: deployment.origin,
    deployment,
    enrollment: input.enrollment,
    configuration: plan.config,
  });
  insist(draft.enrollment.configurationUri === plan.uri &&
    draft.enrollment.enrollmentId === hashText("hosted-enrollment:" + plan.commitment),
    "registration_export_enrollment_changed", 409);

  // The included and settled journals cannot be substituted for each other.
  const observed = await pinnedJSON(args.observation, args["observation-sha256"]);
  // The version that served when the registration was read, open or closed.
  const version = "armedVersionId" in observed ? "armedVersionId" : "disarmedVersionId";
  exact(observed, ["review", "transactionHash", "nonce", "blockNumber", "blockHash",
    "communityId", ...(included ? [version] : ["safeBlockNumber", "safeBlockHash"])]);
  if (included) insist(typeof observed[version] === "string" &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?![\s\S])/.test(observed[version]),
    "registration_export_observation_changed", 409);
  const transactionHash = bytes32(observed.transactionHash);
  const registration = draft.enrollment.operations.find((op) => op.kind === "registration");
  insist(registration?.state === "consumed" && registration.transactionHash === transactionHash &&
    observed.communityId === plan.profile.communityId, "registration_export_observation_changed", 409);

  const captured: Hex[] = [];
  const evidence = await authenticateWeb2Enrollment({
    initialSetup: included,
    client: megaethReadClient(undefined, deployment.rpcUrl),
    send: communityIpfsTransport(deployment, (request) => fetch(request, { redirect: "manual" })),
    now: () => BigInt(Math.floor(Date.now() / 1000)),
    maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
    deployment: policyDocument(policy).deployment,
    registrar: policy.registrar,
    registrarRevision: BigInt(policy.registrarRevision),
  }, draft, (raw) => { captured.push(raw); });

  insist(("includedBlock" in evidence) === included && captured.length === 1, "registration_export_unconfirmed", 503);
  const rawTransaction = captured[0]!;
  // Repeat the format and hash limits that the registration issuer will apply.
  insist(/^0x(?:[0-9a-f]{2})+(?![\s\S])/.test(rawTransaction) && rawTransaction.length <= 65536 &&
    keccak256(rawTransaction) === transactionHash && evidence.transactionHash === transactionHash &&
    parseWeb2RegistrationTransaction(rawTransaction).nonce === observed.nonce &&
    evidence.registrationBlock === observed.blockNumber && evidence.registrationBlockHash === observed.blockHash,
    "registration_export_observation_changed", 409);

  const file = await write({ plan: document, rawTransaction, transactionHash });
  return {
    ok: true, communityId: plan.profile.communityId, transactionHash,
    registrationBlock: evidence.registrationBlock,
    ...("includedBlock" in evidence
      ? { includedBlock: evidence.includedBlock, includedBlockHash: evidence.includedBlockHash }
      : { safeBlock: evidence.safeBlock, safeBlockHash: evidence.safeBlockHash }),
    rpcOrigin: new URL(deployment.rpcUrl).origin,
    fileSha256: file.sha256,
  };
});
