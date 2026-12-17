// Non-broadcast staging controller rehearsal for a pinned block of MegaETH
// testnet 6343 or a loopback Anvil chain. It sends nothing and needs no funds:
// one eth_call runs StagingControllerRehearsal's creation code, which creates
// the reviewed controller and a probe through the canonical CREATE2 factory,
// checks ERC-1271, relays one owner-signed two-call batch and replays it. The
// shipped account verifier and SIWE check then accept ERC-6492 proofs for the
// same counterfactual controller at the same block. The owner key is created
// in memory for one run and never printed; the output is a sanitized record.
//
//   node harness/staging-controller-rehearsal.ts --rpc URL --block NUMBER
import { parseArgs } from "node:util";
import {
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getContractAddress,
  hashMessage,
  hashTypedData,
  keccak256,
  parseAbi,
  serializeErc6492Signature,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { verifyAccountTypedData } from "../packages/community/account-signature-verifier.ts";
import { megaethReadClient } from "../packages/community/chain.ts";
import { CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME } from "./megaeth/deploy-community-activation.ts";
import {
  assertPublicReadOwner,
  assertStagingChain,
  checkedReadRpc,
  rpcUrlOf,
  signStagingBatch,
  stagingControllerAccount,
} from "./staging-controller.ts";
import { buildStagingController, type StagingControllerBuild } from "./staging-controller-build.ts";

const rehearsalAbi = parseAbi([
  "constructor((address factory, bytes controllerCreationCode, address owner, bytes32 salt, bytes32 digest, bytes accountSignature, bytes keySignature, uint256 deadline, bytes batchSignature) input)",
]);
const probeAbi = parseAbi(["function first()", "function second()"]);
const resultType = [{
  type: "tuple",
  components: [
    { name: "controller", type: "address" },
    { name: "probe", type: "address" },
    { name: "controllerCodeHash", type: "bytes32" },
    { name: "owner", type: "address" },
    { name: "accepted", type: "bytes4" },
    { name: "refused", type: "bytes4" },
    { name: "step", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "replayed", type: "bool" },
  ],
}] as const;
const ERC1271_MAGIC = "0x1626ba7e", ERC1271_REFUSED = "0xffffffff";
const lower = (a: Address) => a.toLowerCase() as Address;

export async function rehearseStagingController(input: {
  client: PublicClient;
  blockNumber: bigint;
  build?: StagingControllerBuild;
}) {
  const { client, blockNumber } = input;
  // A custom transport without a URL is treated as public; a URL must be valid.
  if (rpcUrlOf(client) !== undefined) checkedReadRpc(rpcUrlOf(client));
  const build = input.build ?? buildStagingController();
  const chainId = await client.getChainId();
  assertStagingChain(chainId);
  const [block, factoryCode] = await Promise.all([
    client.getBlock({ blockNumber }),
    client.getCode({ address: CANONICAL_CREATE2_FACTORY, blockNumber }),
  ]);
  if (factoryCode?.toLowerCase() !== CANONICAL_CREATE2_FACTORY_RUNTIME) throw new Error("staging_rehearsal_factory_unavailable");

  // One disposable owner per run, held only in this process.
  const owner = privateKeyToAccount(generatePrivateKey());
  assertPublicReadOwner(rpcUrlOf(client), owner.address);
  const salt = keccak256(owner.address);
  const initCode = concat([build.controller.bytecode, encodeAbiParameters([{ type: "address" }], [owner.address])]);
  const controller = lower(getContractAddress({ opcode: "CREATE2", from: CANONICAL_CREATE2_FACTORY, salt, bytecode: initCode }));
  const probe = lower(getContractAddress({
    opcode: "CREATE2", from: CANONICAL_CREATE2_FACTORY, salt,
    bytecode: concat([build.probe.bytecode, encodeAbiParameters([{ type: "address" }], [controller])]),
  }));
  const account = stagingControllerAccount(owner, controller, chainId);

  // Approval-shaped typed data under the controller, as the Wizard requests are.
  const approval = {
    domain: { name: "Pirate Staging Rehearsal", version: "1", chainId, verifyingContract: controller },
    types: { Approval: [{ name: "controller", type: "address" }, { name: "statement", type: "string" }] },
    primaryType: "Approval",
    message: { controller, statement: "Approve the disposable staging community." },
  } as const;
  const deadline = block.timestamp + 3600n;
  const calls = [
    { target: probe, data: encodeFunctionData({ abi: probeAbi, functionName: "first" }) },
    { target: probe, data: encodeFunctionData({ abi: probeAbi, functionName: "second" }) },
  ];
  const data = encodeDeployData({
    abi: rehearsalAbi,
    bytecode: build.rehearsal.bytecode,
    args: [{
      factory: CANONICAL_CREATE2_FACTORY,
      controllerCreationCode: build.controller.bytecode,
      owner: owner.address,
      salt,
      digest: hashTypedData(approval),
      accountSignature: await account.signTypedData(approval),
      keySignature: await owner.signTypedData(approval),
      deadline,
      batchSignature: await signStagingBatch({ key: owner, chainId, controller, calls, nonce: 0n, deadline }),
    }],
  });
  const called = await client.call({ data, blockNumber, account: zeroAddress, batch: false });
  if (!called.data) throw new Error("staging_rehearsal_no_result");
  const [r] = decodeAbiParameters(resultType, called.data);

  // The shipped verifiers, given ERC-6492 proofs for the same counterfactual
  // controller: the validator creates it through the factory inside its call.
  const counterfactual = (signature: Hex) =>
    serializeErc6492Signature({ address: CANONICAL_CREATE2_FACTORY, data: concat([salt, initCode]), signature });
  const origin = "https://staging-community.example";
  const message = createSiweMessage({
    address: controller, chainId, domain: new URL(origin).host, uri: origin, version: "1",
    nonce: keccak256(salt).slice(2, 34), issuedAt: new Date(Number(block.timestamp) * 1000),
    statement: "Sign in to this community. This does not join, create a creator wallet or authorize spending.",
  });
  const approvalProof = counterfactual(await account.signTypedData(approval));
  const siweProof = counterfactual(await account.signMessage({ message }));
  const verified = {
    approval: await verifyAccountTypedData(client, { data: approval, address: controller, signature: approvalProof, blockNumber }),
    approvalRawKey: await verifyAccountTypedData(client, {
      data: approval, address: controller, signature: counterfactual(await owner.signTypedData(approval)), blockNumber,
    }),
    siwe: await client.verifyMessage({ address: controller, message, signature: siweProof, blockNumber }),
    siweRawKey: await client.verifyMessage({
      address: controller, message, signature: counterfactual(await owner.signMessage({ message })), blockNumber,
    }),
  };
  const record = {
    schema: "pirate.staging-controller-rehearsal/1",
    chainId,
    blockNumber: String(blockNumber),
    blockHash: block.hash,
    factory: CANONICAL_CREATE2_FACTORY,
    factoryRuntimeKeccak: keccak256(factoryCode!),
    solc: build.solc,
    sourceSha256: build.sourceSha256,
    controllerCreationCodeKeccak: keccak256(build.controller.bytecode),
    probeCreationCodeKeccak: keccak256(build.probe.bytecode),
    rehearsalCreationCodeKeccak: keccak256(build.rehearsal.bytecode),
    controller,
    probe,
    oneCall: {
      controllerMatches: lower(r.controller) === controller && lower(r.probe) === probe,
      ownerMatches: lower(r.owner) === lower(owner.address),
      controllerCodeHash: r.controllerCodeHash,
      erc1271Account: r.accepted === ERC1271_MAGIC,
      erc1271RawKeyRefused: r.refused === ERC1271_REFUSED,
      relayedBatchSteps: String(r.step),
      nonceAfterBatch: String(r.nonce),
      replayRefused: !r.replayed,
    },
    shippedVerifiers: verified,
    proofBytes: { approval: (approvalProof.length - 2) / 2, siwe: (siweProof.length - 2) / 2 },
    sent: false,
    rpc: "eth_call only",
  };
  const ok = record.oneCall.controllerMatches && record.oneCall.ownerMatches && record.oneCall.erc1271Account &&
    record.oneCall.erc1271RawKeyRefused && r.step === 2n && r.nonce === 1n && record.oneCall.replayRefused &&
    verified.approval && !verified.approvalRawKey && verified.siwe && !verified.siweRawKey;
  return { ok, record, siweMessageHash: hashMessage(message) };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { rpc: { type: "string" }, block: { type: "string" } }, strict: true });
  if (!values.rpc || !values.block || !/^[1-9][0-9]{0,15}$/.test(values.block)) {
    console.error("usage: node harness/staging-controller-rehearsal.ts --rpc URL --block NUMBER");
    process.exit(2);
  }
  const result = await rehearseStagingController({ client: megaethReadClient(undefined, checkedReadRpc(values.rpc)), blockNumber: BigInt(values.block) });
  console.log(JSON.stringify({ ok: result.ok, ...result.record }, null, 2));
  process.exit(result.ok ? 0 : 1);
}
