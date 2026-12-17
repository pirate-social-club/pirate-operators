// The disposable staging controller on a real Anvil chain, created by an
// ordinary deployment transaction and checked by the shipped account
// verifiers. No controller code is injected. The packaged activation
// walkthrough covers the Wizard journey; this test protects the account's own
// refusals, which that journey does not reach:
// 1. an owner-key signature made for another purpose or a sibling account,
// 2. replay of a signed batch,
// 3. a batch whose later call fails leaving an earlier effect behind,
// 4. a signed batch sent after its deadline,
// 5. malformed ERC-1271 proofs: the high-s twin the EVM still recovers, a bad
//    v, short and long encodings,
// 6. a batch call to an address without code,
// 7. any chain except 6343 and 31337, in the helpers and the constructor,
// 8. a transaction path through a non-loopback RPC, and a public fixture owner,
// and runs the same non-broadcast rehearsal used against public 6343. It
// prints the reproducible build record (ABI, creation code and hashes) and the
// sanitized rehearsal record so the logs carry the reviewed output.
import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import {
  concat,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  hashTypedData,
  hexToBigInt,
  http,
  keccak256,
  numberToHex,
  slice,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createSiweMessage } from "viem/siwe";
import { startHostedAnvil } from "./fixtures/hosted-anvil.ts";
import { verifyAccountTypedData } from "../packages/community/account-signature-verifier.ts";
import { verifyLoginOnChain } from "../harness/login-verifier.ts";
import { CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME } from "../harness/megaeth/deploy-community-activation.ts";
import {
  assertPublicReadOwner,
  checkedReadRpc,
  deployStagingController,
  sendStagingBatch,
  signStagingBatch,
  stagingBatchData,
  stagingControllerAbi,
  stagingControllerAccount,
  wrappedSignatureData,
  type StagingCall,
  type StagingControllerKey,
} from "../harness/staging-controller.ts";
import { accounts as publicFixtureAccounts } from "../harness/runtime.ts";
import { buildStagingController, stagingControllerBuildRecord } from "../harness/staging-controller-build.ts";
import { rehearseStagingController } from "../harness/staging-controller-rehearsal.ts";

const CHAIN_ID = 6343;

async function localChain(t: TestContext) {
  const build = buildStagingController();
  const anvil = await startHostedAnvil({ chainId: CHAIN_ID, initialTimestamp: Math.floor(Date.now() / 1000) - 30 });
  t.after(() => anvil.stop());
  const chain = { ...foundry, id: CHAIN_ID };
  // Fresh in-memory accounts. Only the relaying sponsor holds test ether, and
  // only on this disposable chain.
  const sponsorAccount = privateKeyToAccount(generatePrivateKey());
  await anvil.rpc("anvil_setBalance", [sponsorAccount.address, "0x8ac7230489e80000"]);
  const sponsor = createWalletClient({ chain, account: sponsorAccount, transport: http(anvil.url, { retryCount: 0 }) });
  return { build, anvil, client: anvil.local, chain, sponsorAccount, sponsor };
}

test("a deployed staging controller answers the shipped verifiers, runs one atomic relayed batch and rehearses without sending", async (t) => {
  const { build, anvil, client, sponsorAccount, sponsor } = await localChain(t);
  console.log(JSON.stringify(stagingControllerBuildRecord(build)));
  const owner = privateKeyToAccount(generatePrivateKey());
  const otherOwner = privateKeyToAccount(generatePrivateKey());
  const deploy = (key: StagingControllerKey) =>
    deployStagingController({ wallet: sponsor, client, bytecode: build.controller.bytecode, key });
  const a = await deploy(owner), sibling = await deploy(owner), other = await deploy(otherOwner);
  for (const deployed of [a, sibling, other]) {
    const code = await client.getCode({ address: deployed.address });
    assert.ok(code && code !== "0x" && !code.startsWith("0xef0100"), "deployed contract code, not a delegation");
  }
  const head = async () => (await client.getBlock({ blockTag: "latest" })).number;
  const nonceOf = (address: Address, blockNumber?: bigint) =>
    client.readContract({ address, abi: stagingControllerAbi, functionName: "nonce", blockNumber });

  // Approval-shaped typed data and a member sign-in, through the shipped checks.
  const typed = {
    domain: { name: "Pirate Staging Probe", version: "1", chainId: CHAIN_ID, verifyingContract: other.address },
    types: { Probe: [{ name: "statement", type: "string" }] },
    primaryType: "Probe",
    message: { statement: "approve the disposable staging community" },
  } as const;
  const atApproval = await head();
  const approvals = {
    account: await verifyAccountTypedData(client, { data: typed, address: a.address, signature: await a.account.signTypedData(typed), blockNumber: atApproval }),
    rawKey: await verifyAccountTypedData(client, { data: typed, address: a.address, signature: await owner.signTypedData(typed), blockNumber: atApproval }),
    sibling: await verifyAccountTypedData(client, { data: typed, address: sibling.address, signature: await a.account.signTypedData(typed), blockNumber: atApproval }),
  };
  assert.deepEqual(approvals, { account: true, rawKey: false, sibling: false });
  const message = createSiweMessage({
    address: a.address, chainId: CHAIN_ID, domain: "community.staging.example", uri: "https://community.staging.example",
    version: "1", nonce: "stagingcontroller01", issuedAt: new Date(), statement: "Sign in to the community.",
  });
  const login = verifyLoginOnChain(client);
  const signIn = {
    account: await login(a.address, message, await a.account.signMessage({ message })),
    rawKey: await login(a.address, message, await owner.signMessage({ message })),
    sibling: await login(sibling.address, message, await a.account.signMessage({ message })),
  };
  assert.deepEqual(signIn, { account: true, rawKey: false, sibling: false });

  // Each inner call spends one nonce of another controller, so every effect of
  // the outer batch is a readable state change.
  const timestamp = (await client.getBlock({ blockTag: "latest" })).timestamp;
  const deadline = timestamp + 600n;
  const spend = async (target: typeof a, key: StagingControllerKey, nonce: bigint): Promise<StagingCall> => ({
    target: target.address,
    data: encodeFunctionData({
      abi: stagingControllerAbi, functionName: "executeBatch",
      args: [[], deadline, await signStagingBatch({ key, chainId: CHAIN_ID, controller: target.address, calls: [], nonce, deadline })],
    }),
  });
  const calls = [await spend(sibling, owner, 0n), await spend(other, otherOwner, 0n)];
  const batch = await sendStagingBatch({ client, sponsor, key: owner, controller: a.address, calls, deadline });
  assert.equal(batch.receipt.status, "success");
  assert.equal(batch.receipt.from.toLowerCase(), sponsorAccount.address.toLowerCase());
  assert.equal(batch.receipt.to?.toLowerCase(), a.address);
  const atBatch = batch.receipt.blockNumber;
  assert.deepEqual(
    [await nonceOf(a.address, atBatch), await nonceOf(sibling.address, atBatch), await nonceOf(other.address, atBatch)],
    [1n, 1n, 1n],
  );
  assert.deepEqual([await nonceOf(sibling.address, atBatch - 1n), await nonceOf(other.address, atBatch - 1n)], [0n, 0n]);

  // Included but reverted transactions: explicit gas skips estimation, so the
  // chain itself executes and refuses each one.
  const forced = { gas: 600_000n };
  const replay = await client.waitForTransactionReceipt({
    hash: await sponsor.writeContract({ address: a.address, abi: stagingControllerAbi, functionName: "executeBatch", args: [calls, deadline, batch.signature], ...forced }),
  });
  const failing = [await spend(sibling, owner, 1n), { target: other.address, data: "0xdeadbeef" as Hex }];
  const partial = await sendStagingBatch({ client, sponsor, key: owner, controller: a.address, calls: failing, deadline, ...forced });
  const expired = await sendStagingBatch({ client, sponsor, key: owner, controller: a.address, calls: [], deadline: timestamp - 1n, ...forced });
  assert.deepEqual([replay.status, partial.receipt.status, expired.receipt.status], ["reverted", "reverted", "reverted"]);
  assert.deepEqual([await nonceOf(a.address), await nonceOf(sibling.address), await nonceOf(other.address)], [1n, 1n, 1n]);

  // The public non-broadcast rehearsal, on this chain. Anvil starts without the
  // canonical CREATE2 factory that MegaETH already has, so it is placed here.
  await anvil.rpc("anvil_setCode", [CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME]);
  await anvil.rpc("evm_mine", []);
  const pinned = await head();
  const rehearsal = await rehearseStagingController({ client, blockNumber: pinned, build });
  console.log(JSON.stringify(rehearsal.record));
  assert.equal(rehearsal.ok, true, JSON.stringify(rehearsal.record));
  assert.equal(await head(), pinned, "the rehearsal sent no transaction");
  assert.equal(await client.getCode({ address: rehearsal.record.controller }), undefined, "nothing persisted");

  const directory = process.env.PIRATE_STAGING_CONTROLLER_EVIDENCE_DIRECTORY ?? ".local/staging-controller-evidence";
  await mkdir(directory, { recursive: true });
  await writeFile(`${directory}/staging-controller-${process.pid}-${Date.now()}.json`, JSON.stringify({
    schema: "pirate.staging-controller-evidence/1", chainId: CHAIN_ID,
    controllerCreationCodeKeccak: keccak256(build.controller.bytecode),
    deployments: [a, sibling, other].map((d) => ({ address: d.address, owner: d.owner, transactionHash: d.transactionHash })),
    approvals, signIn,
    batch: { transactionHash: batch.receipt.transactionHash, relayer: batch.receipt.from, blockNumber: String(atBatch), calls: calls.length },
    refused: { replay: replay.transactionHash, partial: partial.receipt.transactionHash, expired: expired.receipt.transactionHash },
    noncesAfter: { account: "1", sibling: "1", other: "1" },
    rehearsal: rehearsal.record,
  }, null, 2));
});

test("the staging controller refuses malformed proofs, code-less targets, other chains, public submission and public fixture owners", async (t) => {
  const { build, anvil, client, sponsorAccount, sponsor } = await localChain(t);
  const head = async () => (await client.getBlock({ blockTag: "latest" })).number;
  const owner = privateKeyToAccount(generatePrivateKey());
  const a = await deployStagingController({ wallet: sponsor, client, bytecode: build.controller.bytecode, key: owner });
  const typed = {
    domain: { name: "Pirate Staging Probe", version: "1", chainId: CHAIN_ID, verifyingContract: a.address },
    types: { Probe: [{ name: "statement", type: "string" }] },
    primaryType: "Probe",
    message: { statement: "approve the disposable staging community" },
  } as const;
  const digest = hashTypedData(typed);
  const wrapper = hashTypedData(wrappedSignatureData(CHAIN_ID, a.address, digest));
  assert.equal(
    await client.readContract({ address: a.address, abi: stagingControllerAbi, functionName: "signatureDigest", args: [digest] }),
    wrapper,
  );

  // The high-s twin of a valid signature: the EVM's ecrecover still returns
  // the owner for it, so only the contract's own low-s rule refuses it.
  const valid = await a.account.signTypedData(typed);
  const r = slice(valid, 0, 32), s = hexToBigInt(slice(valid, 32, 64)), v = hexToBigInt(slice(valid, 64, 65));
  const order = hexToBigInt(`0x${"ffffffff".repeat(3)}fffffffebaaedce6af48a03bbfd25e8cd0364141`);
  const highS = numberToHex(order - s, { size: 32 }), twinV = v === 27n ? 28 : 27;
  const twin = concat([r, highS, numberToHex(twinV, { size: 1 })]);
  const recovered = await client.call({
    to: "0x0000000000000000000000000000000000000001",
    data: concat([wrapper, numberToHex(twinV, { size: 32 }), r, highS]),
  });
  assert.equal(slice(recovered.data!, 12).toLowerCase(), owner.address.toLowerCase());
  const answer = (signature: Hex) =>
    client.readContract({ address: a.address, abi: stagingControllerAbi, functionName: "isValidSignature", args: [digest, signature] });
  const lowS = slice(valid, 32, 64);
  const malformed = {
    valid: await answer(valid),
    highS: await answer(twin),
    yParityV: await answer(concat([r, lowS, v === 27n ? "0x00" : "0x01"])),
    v29: await answer(concat([r, lowS, "0x1d"])),
    compact64: await answer(concat([r, lowS])),
    empty: await answer("0x"),
    long66: await answer(concat([valid, "0x00"])),
  };
  const refused = "0xffffffff";
  assert.deepEqual(malformed, {
    valid: "0x1626ba7e", highS: refused, yParityV: refused, v29: refused, compact64: refused, empty: refused, long66: refused,
  });
  assert.equal(await verifyAccountTypedData(client, { data: typed, address: a.address, signature: twin, blockNumber: await head() }), false);

  // A correctly signed batch whose target has no code is refused by name.
  const deadline = (await client.getBlock({ blockTag: "latest" })).timestamp + 600n;
  const codeless = [{ target: privateKeyToAccount(generatePrivateKey()).address, data: "0x" as Hex }];
  await assert.rejects(
    client.simulateContract({
      account: sponsorAccount, address: a.address, abi: stagingControllerAbi, functionName: "executeBatch",
      args: [codeless, deadline, await signStagingBatch({ key: owner, chainId: CHAIN_ID, controller: a.address, calls: codeless, nonce: 0n, deadline })],
    }),
    /TargetWithoutCode/,
  );

  // No transaction path through a public endpoint; refused before any request.
  const publicEndpoint = "https://staging-rpc.invalid/rpc";
  const remoteSponsor = createWalletClient({ chain: { ...foundry, id: CHAIN_ID }, account: sponsorAccount, transport: http(publicEndpoint) });
  await assert.rejects(
    deployStagingController({ wallet: remoteSponsor, client, bytecode: build.controller.bytecode, key: owner }),
    /staging_controller_submission_not_loopback/,
  );
  await assert.rejects(
    sendStagingBatch({ client: createPublicClient({ transport: http(publicEndpoint) }), sponsor, key: owner, controller: a.address, calls: [], deadline }),
    /staging_controller_submission_not_loopback/,
  );
  // Public reads never carry a public fixture owner; loopback reads may.
  const fixtureOwner = publicFixtureAccounts[0]!.address;
  assert.throws(() => assertPublicReadOwner(publicEndpoint, fixtureOwner), /staging_controller_fixture_owner_refused/);
  assert.doesNotThrow(() => assertPublicReadOwner(publicEndpoint, owner.address));
  assert.doesNotThrow(() => assertPublicReadOwner(anvil.url, fixtureOwner));
  // Read endpoints: HTTPS, or HTTP only on loopback, without credentials.
  for (const url of ["https://carrot.megaeth.com/rpc", anvil.url, "http://localhost:8545"])
    assert.equal(checkedReadRpc(url), url);
  for (const url of ["http://rpc.example/rpc", "https://user:pass@rpc.example/rpc", "https://rpc.example/rpc#x", "https://rpc.example/rpc?x=y",
    " https://rpc.example/rpc", "ftp://rpc.example", "not a url", undefined])
    assert.throws(() => checkedReadRpc(url), /staging_controller_rpc_invalid/);
  await assert.rejects(
    rehearseStagingController({ client: createPublicClient({ transport: http("http://rpc.example/rpc") }), blockNumber: 1n, build }),
    /staging_controller_rpc_invalid/,
  );

  // Other chains: the domain and signing helpers refuse them outright.
  for (const chainId of [1, 8453, 31338]) {
    assert.throws(() => wrappedSignatureData(chainId, a.address, digest), /staging_controller_chain_refused/);
    assert.throws(() => stagingBatchData({ chainId, controller: a.address, calls: [], nonce: 0n, deadline }), /staging_controller_chain_refused/);
    assert.throws(() => stagingControllerAccount(owner, a.address, chainId), /staging_controller_chain_refused/);
  }
  // On a chain reporting ID 1 the harness refuses before sending, the
  // constructor itself reverts an included deployment, and the rehearsal stops.
  await anvil.rpc("anvil_setCode", [CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME]);
  await anvil.rpc("anvil_setChainId", [1]);
  const otherChain = createWalletClient({ chain: { ...foundry, id: 1 }, account: sponsorAccount, transport: http(anvil.url, { retryCount: 0 }) });
  await assert.rejects(
    deployStagingController({ wallet: otherChain, client, bytecode: build.controller.bytecode, key: owner }),
    /staging_controller_chain_refused/,
  );
  const included = await client.waitForTransactionReceipt({
    hash: await otherChain.deployContract({ abi: stagingControllerAbi, bytecode: build.controller.bytecode, args: [owner.address], gas: 2_000_000n }),
  });
  assert.equal(included.status, "reverted");
  await assert.rejects(rehearseStagingController({ client, blockNumber: await head(), build }), /staging_controller_chain_refused/);
});
