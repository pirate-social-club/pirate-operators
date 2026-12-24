// The reviewed registrar revision and zero publisher gas, without a chain or package
// build. test/enrollment-bootstrap.test.ts covers the complete bootstrap.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { bootstrapCommand, type BootstrapTransport } from "../harness/enrollment-bootstrap.ts";
import { stagingEnrollment } from "../harness/staging-enrollment.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { directoryV3Build } from "../packages/community/generated/directory-v3.ts";
import { parsePolicyDocument, policyHash } from "../packages/community/hosted-enrollment.ts";

const prefix = "pirate-review-fixture", address = (digit: string) => "0x" + digit.repeat(40);
const gas = "1000000000000000";
const policy = {
  schema: "pirate.hosted-enrollment-policy/1", pilotId: "fixture", serviceOrigin: `https://${prefix}.fixture.workers.dev`,
  deployment: { schema: "pirate.web2-directory/3", chainId: 6343, directory: address("1"),
    directoryCodeHash: directoryV3Build.runtimeCodeHash, directoryAbiSha256: directoryV3Build.abiSha256, sourceCommit: "a".repeat(40), deploymentBlock: "1" },
  registrar: address("2"), funder: address("3"), registrarRevision: "9", noticeSha256: hashText("notice"),
  inviteMaxSeconds: 604800, challengeSeconds: 604800, maxSafeBlockAgeSeconds: 600, broadcastRetrySeconds: 1, maxBroadcastAttempts: 1,
  registrationGas: "1000", topupGas: "100", maxFeePerGas: "10", maxPriorityFeePerGas: "0", extraFeeCeiling: "5", extraFeeField: "l1Fee",
  globalCeiling: gas + "0", communityCeiling: gas + "0", recipientCeiling: gas + "0", controllerInitialWei: "0", publisherInitialWei: "0",
};
type Change = Record<string, unknown>;
// Any use of the transport fails, so no case can reach an account or a chain.
const transport = new Proxy({} as BootstrapTransport, { get() { throw new Error("transport_used"); } });

async function operation(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "bootstrap-review-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "operation"), file = join(root, "request.json");
  const request = (fields: Change, policyFields: Change) => ({ directory, accountId: "a".repeat(32),
    projectId: "11111111-1111-4111-8111-111111111111", registrarReference: "FIXTURE_REFERENCE", prefix,
    policy: { ...policy, ...policyFields }, rpcUrl: "https://rpc.example/", configurationGateway: "https://gateway.example/ipfs/", ...fields });
  // The directory does not exist, so an accepted request always stops there, before any network use.
  const refusal = async (args: string[], value: object) => {
    await writeFile(file, JSON.stringify(value), { mode: 0o600 });
    const error = await bootstrapCommand([args[0]!, file, ...args.slice(1)], { transport })
      .then(() => null, (reason) => reason);
    assert(error, "the command must stop");
    return (error.code ?? error.message) as string;
  };
  return { directory, request, refusal };
}
const accepted = "bootstrap_directory_missing_or_not_private";

test("a request can depart from revision 9 only by repeating the reviewed value, and never from zero gas", async (t) => {
  const { request, refusal } = await operation(t);
  const cases: [string, Change, Change, string][] = [
    ["default", {}, {}, accepted],
    ["reviewed revision", { registrarRevision: "10" }, { registrarRevision: "10" }, accepted],
    ["explicit default revision", { registrarRevision: "9" }, {}, accepted],
    ["highest revision", { registrarRevision: "18446744073709551615" }, { registrarRevision: "18446744073709551615" }, accepted],
    ["policy alone changes revision", {}, { registrarRevision: "10" }, "bootstrap_policy_invalid"],
    ["request alone changes revision", { registrarRevision: "10" }, {}, "bootstrap_registrar_revision_unreviewed"],
    ["other revision", { registrarRevision: "11" }, { registrarRevision: "10" }, "bootstrap_registrar_revision_unreviewed"],
    ["publisher gas in the policy", {}, { publisherInitialWei: gas }, "bootstrap_policy_invalid"],
    ["one wei of publisher gas", {}, { publisherInitialWei: "1" }, "bootstrap_policy_invalid"],
    ["publisher gas with a reviewed revision", { registrarRevision: "10" },
      { registrarRevision: "10", publisherInitialWei: gas }, "bootstrap_policy_invalid"],
    ["publisher gas repeated in the request", { publisherInitialWei: gas }, { publisherInitialWei: gas }, "invalid_fields"],
    ["controller gas", {}, { controllerInitialWei: "1" }, "bootstrap_policy_invalid"],
    ["controller gas field", { controllerInitialWei: "1" }, { controllerInitialWei: "1" }, "invalid_fields"],
  ];
  for (const value of ["", "0", "09", "+9", "9.0", "0x9", " 9", "9\n", 9, null, ["9"], "18446744073709551616"])
    cases.push([`revision ${JSON.stringify(value)}`, { registrarRevision: value }, {}, "bootstrap_registrar_revision_invalid"]);
  for (const [name, fields, policyFields, expected] of cases)
    assert.equal(await refusal(["plan"], request(fields, policyFields)), expected, name);
});

test("fresh staging keeps revision 1 and zero gas", async (t) => {
  const { request, refusal } = await operation(t), stage = "pirate-stage-review";
  const staging = (fields: Change, policyFields: Change = {}) => request(
    { profile: "fresh-staging", prefix: stage, registrarReference: "STAGING_FIXTURE", ...fields },
    { ...stagingEnrollment, pilotId: stage, serviceOrigin: `https://${stage}.fixture.workers.dev`, ...policyFields });
  assert.equal(await refusal(["plan"], staging({})), accepted);
  assert.equal(await refusal(["plan"], staging({ registrarRevision: "1" })), "invalid_fields");
  assert.equal(await refusal(["plan"], staging({ publisherInitialWei: gas }, { publisherInitialWei: gas })), "invalid_fields");
  assert.equal(await refusal(["plan"], staging({}, { publisherInitialWei: gas })), "bootstrap_staging_policy_invalid");
});

test("create stops when the approved plan and the reviewed values differ", async (t) => {
  const { directory, request, refusal } = await operation(t);
  await mkdir(directory, { mode: 0o700 });
  const reviewed = { registrarRevision: "10" };
  const value = request(reviewed, reviewed);
  const attempt = async (preview: object, input: object = value, review = hashJson(preview)) => {
    await writeFile(join(directory, "plan.json"), JSON.stringify(preview), { mode: 0o600 });
    return refusal(["create", review], input);
  };
  // As the command writes it. The package is absent, so an accepted review stops at the package.
  const planned = (input: ReturnType<typeof request>, saved?: object) => ({
    planId: hashJson({ request: input, stage: "managed" }), packageDigest: hashText("package"),
    policyHash: policyHash(parsePolicyDocument(input.policy)), ...(saved ? { reviewed: saved } : {}) });
  assert.equal(await attempt(planned(value, reviewed)), "ENOENT");
  const standard = request({}, {});
  assert.equal(await attempt(planned(standard), standard), "ENOENT");

  const changed = "bootstrap_review_changed";
  assert.equal(await attempt(planned(value, reviewed), value, hashText("another review")), changed);
  assert.equal(await attempt(planned(value)), changed);
  assert.equal(await attempt(planned(value, { ...reviewed, registrarRevision: "11" })), changed);
  assert.equal(await attempt(planned(standard, reviewed), standard), changed);
  const later = { registrarRevision: "11" };
  assert.equal(await attempt(planned(value, reviewed), request(later, later)), changed);
});
