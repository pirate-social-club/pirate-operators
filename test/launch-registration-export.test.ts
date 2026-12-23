// Runs the export against a disposable local chain with the real Directory and
// Posts contracts. Needs anvil and compiled contracts, like the fixture it uses.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hashText } from "../packages/community/common.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { launchFiles, refused, runLaunch } from "./fixtures/launch-cli.ts";
import { installationAuthorityFixture } from "./fixtures/linux-web2-installation.ts";

test("registration export returns the original bytes and writes nothing on refusal", { timeout: 180_000 }, async (t) => {
  const f = await installationAuthorityFixture();
  t.after(f.close);
  const files = await launchFiles(t), { original, client, profile } = f.chain;
  const receipt = await client.getTransactionReceipt({ hash: original.transactionHash });
  const transaction = await client.getTransaction({ hash: original.transactionHash });
  const safe = await client.getBlock({ blockTag: "safe" });

  const { commitment } = original.plan;
  const input = {
    schema: "pirate.public-registration-input/1",
    plan: planDocument(original.plan),
    deployment: { ...f.draft.deployment, planId: commitment.slice(2) },
    enrollment: { ...f.draft.enrollment, enrollmentId: hashText("hosted-enrollment:" + commitment) },
  };
  const { communityId: _community, communityKey: _key, installationId: _install, ...deployment } =
    f.draft.deployment.directoryProfile;
  const policy = {
    schema: "pirate.hosted-enrollment-policy/1", pilotId: "synthetic", serviceOrigin: "https://enroll.example",
    deployment, registrar: original.plan.registrar, funder: "0x" + "2".repeat(40), registrarRevision: "1",
    noticeSha256: hashText("synthetic notice"), inviteMaxSeconds: 900, challengeSeconds: 900,
    maxSafeBlockAgeSeconds: 600, broadcastRetrySeconds: 10, maxBroadcastAttempts: 1, registrationGas: "3000000",
    topupGas: "21000", maxFeePerGas: "1000000", maxPriorityFeePerGas: "1", extraFeeCeiling: "0",
    extraFeeField: "none", globalCeiling: "0", communityCeiling: "0", recipientCeiling: "0",
    controllerInitialWei: "0", publisherInitialWei: "0",
  };
  const observation = {
    review: hashText("synthetic review"), transactionHash: original.transactionHash, nonce: transaction.nonce,
    blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash, communityId: profile.communityId,
    safeBlockNumber: String(safe.number), safeBlockHash: safe.hash,
  };

  let count = 0;
  async function run(change: { input?: object; policy?: object; observation?: object; included?: boolean }, output: string) {
    const n = ++count;
    const a = await files.json(`input-${n}.json`, change.input ?? input);
    const b = await files.json(`policy-${n}.json`, change.policy ?? policy);
    const c = await files.json(`observation-${n}.json`, change.observation ?? observation);
    return runLaunch("launch-registration-export.ts", [...(change.included ? ["--confirmation", "included"] : []), "--input", a.path, "--input-sha256", a.sha256,
      "--policy", b.path, "--policy-sha256", b.sha256, "--observation", c.path, "--observation-sha256", c.sha256,
      "--output", join(files.directory, output)]);
  }
  async function refuses(change: Parameters<typeof run>[0], code: string) {
    assert.deepEqual(await run(change, "refused.json"), refused(code));
    assert.ok(!(await readdir(files.directory)).includes("refused.json"));
  }

  await refuses({ input: { ...input, ownerSignature: "0x00" } }, "invalid_fields");
  await refuses({ policy: { ...policy, registrar: "0x" + "9".repeat(40) } }, "unaccepted_registrar");
  await refuses({ observation: { ...observation, transactionHash: hashText("another transaction") } },
    "registration_export_observation_changed");
  // These two reach the chain and fail only against what it returned.
  await refuses({ observation: { ...observation, blockHash: hashText("another block") } },
    "registration_export_observation_changed");
  await refuses({ observation: { ...observation, nonce: transaction.nonce + 1 } },
    "registration_export_observation_changed");
  f.chain.unavailable(true);
  await refuses({}, "original_install_transaction_unavailable");
  f.chain.unavailable(false);

  await f.chain.holdSafe(0n);
  const { safeBlockNumber: _safeNumber, safeBlockHash: _safeHash, ...common } = observation;
  const included = { ...common,
    disarmedVersionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" };
  const early = await run({ observation: included, included: true }, "included.json");
  assert.equal(early.code, 0, early.stderr);
  assert.equal(JSON.parse(early.stdout).safeBlock, undefined);
  assert(BigInt(JSON.parse(early.stdout).includedBlock) >= receipt.blockNumber);
  const { disarmedVersionId, ...unclosed } = included;
  assert.equal((await run({ observation: { ...unclosed, armedVersionId: disarmedVersionId }, included: true },
    "included-open.json")).code, 0);
  await refuses({ observation: { ...included, armedVersionId: disarmedVersionId }, included: true }, "invalid_fields");
  await refuses({ observation: included }, "invalid_fields");
  await refuses({ observation: { ...included, disarmedVersionId: "" }, included: true },
    "registration_export_observation_changed");
  await refuses({ observation: { ...included, blockHash: hashText("another block") }, included: true },
    "registration_export_observation_changed");
  f.chain.releaseSafe();
  const result = await run({}, "original.json");
  assert.equal(result.code, 0, result.stderr);
  const bytes = await readFile(join(files.directory, "original.json"));
  assert.deepEqual(await readFile(join(files.directory, "included.json")), bytes);
  assert.deepEqual(JSON.parse(bytes.toString()), { plan: input.plan, rawTransaction: original.rawTransaction,
    transactionHash: original.transactionHash });
  assert.equal(JSON.parse(result.stdout).registrationBlock, String(receipt.blockNumber));

  assert.deepEqual(await run({}, "original.json"), refused("launch_output_exists"));
  assert.deepEqual(await readFile(join(files.directory, "original.json")), bytes);
});
