import assert from "node:assert/strict";
import test from "node:test";
import { createPublicClient, http } from "viem";
import {
  authenticateWeb2CollectorSafeView,
  authenticateWeb2Enrollment,
  isStaleSafeError,
} from "../deploy/linux/web2-profile-authority.ts";
import { hashJson } from "../packages/community/common.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { installationAuthorityFixture } from "./fixtures/linux-web2-installation.ts";

test("collector uses the registration event and only the remaining safe age", { timeout: 120000 }, async (t) => {
  const f = await installationAuthorityFixture();
  t.after(f.close);
  const { chain, draft } = f;
  const client = createPublicClient({
    transport: http(chain.deployment.rpcUrl, { retryCount: 0 }), cacheTime: 0,
  });
  const authority = { ...f.authority, client, maxSafeBlockAgeSeconds: 37n };
  const transaction = chain.original.transactionHash;
  const receipt = await client.getTransactionReceipt({ hash: transaction });
  const head = await client.getBlock({ blockTag: "safe" });
  const validThrough = head.timestamp + 37n;
  f.setNow(validThrough - 1n);
  const safe = {
    schema: "pirate.linux-web2-enrollment-evidence/1",
    transactionHash: transaction,
    registrationBlock: String(receipt.blockNumber),
    registrationBlockHash: receipt.blockHash,
    safeBlock: String(head.number),
    safeBlockHash: head.hash,
    observedAt: String(validThrough - 1n),
    configurationRevision: 1,
    configurationSha256: hashJson(draft.configuration).slice(2),
  };
  const start = chain.documentReads.length;
  assert.deepEqual(await authenticateWeb2CollectorSafeView(authority, draft), {
    safe, transaction, configuration: draft.configuration, safeBlockTimestamp: head.timestamp, validThrough,
  });
  assert.equal(chain.documentReads.length - start, 1);
  let witnessed = false;
  assert.deepEqual(await authenticateWeb2Enrollment(authority, draft, (raw) => {
    witnessed = raw === chain.original.rawTransaction;
  }), safe);
  assert.equal(witnessed, true);
  f.setNow(validThrough);
  assert.equal((await authenticateWeb2CollectorSafeView(authority, draft)).validThrough, validThrough);
  f.setNow(validThrough + 1n);
  await assert.rejects(authenticateWeb2CollectorSafeView(authority, draft), isStaleSafeError);

  f.setNow((await client.getBlock({ blockTag: "latest" })).timestamp);
  const setup = { ...authority, initialSetup: true };
  assert.ok("includedBlock" in await authenticateWeb2Enrollment(setup, draft));
  for (const input of [setup, { ...authority, registrationMayMove: true }, { ...authority, unsignedActivation: true }]) {
    await assert.rejects(authenticateWeb2CollectorSafeView(input, draft), { code: "collector_unsettled" });
  }
  const changed = structuredClone(draft);
  changed.enrollment.operations[0]!.receipt = { transactionHash: transaction };
  await assert.rejects(authenticateWeb2CollectorSafeView(authority, changed), { code: "install_chain_reorganized" });
  changed.enrollment.operations = [];
  await assert.rejects(authenticateWeb2CollectorSafeView(authority, changed), { code: "registration_not_confirmed" });
  await chain.holdSafe(receipt.blockNumber - 1n);
  await assert.rejects(authenticateWeb2CollectorSafeView(authority, draft), { code: "original_install_registration_not_safe" });
});

test("collector requires the settled revision two event and keeps the registration hash", { timeout: 120000 }, async (t) => {
  const f = await installationAuthorityFixture();
  t.after(f.close);
  const { chain, draft } = f;
  const client = createPublicClient({
    transport: http(chain.deployment.rpcUrl, { retryCount: 0 }), cacheTime: 0,
  });
  const learningContract = await chain.deployLearningResultsV5();
  const before = await chain.holdSafe();
  const configuration = await chain.publishPrivatePracticeRevision(learningContract);
  const events = await chain.client.getContractEvents({
    address: chain.profile.directory, abi: directoryV3Abi, eventName: "ConfigurationPublished",
    args: { communityId: chain.profile.communityId }, fromBlock: before + 1n, toBlock: "latest", strict: true,
  });
  assert.equal(events.length, 1);
  const { transactionHash: transaction, args } = events[0]!;
  assert.ok(transaction);
  assert.equal(args.revision, 2n);
  assert.notEqual(transaction, chain.original.transactionHash);
  const practice = { ...f.authority, client, privatePracticeRevision: { learningContract, configurationRevision: 2 } };
  const authority = { ...practice, activationTransaction: transaction };
  f.setNow((await client.getBlock({ blockTag: "latest" })).timestamp);
  assert.ok("includedBlock" in await authenticateWeb2Enrollment(authority, draft));
  const start = chain.blockTags.length;
  await assert.rejects(authenticateWeb2CollectorSafeView(authority, draft), { code: "collector_unsettled" });
  assert.ok(!chain.blockTags.slice(start).includes("latest"));
  chain.releaseSafe();
  const head = await client.getBlock({ blockTag: "safe" });
  f.setNow(head.timestamp + 10n);
  const safe = await authenticateWeb2Enrollment(practice, draft);
  assert.ok("safeBlock" in safe);
  assert.equal(safe.transactionHash, chain.original.transactionHash);
  assert.equal(safe.configurationRevision, 2);
  assert.equal(safe.configurationSha256, hashJson(configuration).slice(2));
  assert.deepEqual(await authenticateWeb2CollectorSafeView(authority, draft), {
    safe, configuration, transaction, safeBlockTimestamp: head.timestamp, validThrough: head.timestamp + 600n,
  });
  await assert.rejects(authenticateWeb2CollectorSafeView(practice, draft), { code: "collector_unsettled" });
  await assert.rejects(authenticateWeb2CollectorSafeView({ ...authority, unsignedActivation: true }, draft),
    { code: "collector_unsettled" });
  await assert.rejects(authenticateWeb2CollectorSafeView({
    ...authority, activationTransaction: chain.original.transactionHash,
  }, draft), { code: "web2_activation_transaction_mismatch" });
  await chain.nextRevision();
  await assert.rejects(authenticateWeb2CollectorSafeView(authority, draft), { code: "web2_activation_transaction_mismatch" });
});
