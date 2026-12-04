import type { Address, Hex, PublicClient } from "viem";
import { decodeFunctionResult, encodeFunctionData, toHex, zeroAddress } from "viem";
import { packetToBytes } from "viem/ens";
import { CommunityError, insist, integer, object, exact, text } from "../packages/community/common.ts";
import { address } from "../packages/community/manifest-core.ts";
import {
  decodeIpnsContenthash,
  parseEnsVerificationRequest,
  verifySignedEnsAssignment,
  type AssignmentTrustAnchor,
  type EnsVerificationRequest,
} from "../packages/community/ens-ipns.ts";

export interface HostedEnsConfiguration {
  registry: Address;
  // Optional canonical Universal Resolver read path for ENSv2-shaped resolvers.
  // When configured, resolution goes through resolve(bytes,bytes) at the same
  // safe block instead of the legacy direct registry/getter path; CCIP-read
  // offchain resolution stays fail-closed because no gateway callback is
  // implemented here.
  universalResolver?: Address;
  chainId: number;
  assignmentTrust: AssignmentTrustAnchor;
  maxAssignmentAgeSeconds: number;
  maxBlockAgeSeconds: number;
}
export interface HostedEnsObservation {
  schema: "pirate.hosted-ens-observation/1";
  ensName: string;
  node: Hex;
  chainId: number;
  registry: Address;
  resolver: Address;
  blockNumber: string;
  blockHash: Hex;
  observedAt: number;
  contenthash: Hex;
  ipnsName: string;
  assignmentDigest: Hex;
}
export interface EnsReader {
  getChainId(): Promise<number>;
  getBlock(input: { blockTag: "safe" } | { blockNumber: bigint }): Promise<{ number: bigint; hash: Hex; timestamp: bigint }>;
  readContract(input: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args: readonly unknown[];
    blockNumber?: bigint;
  }): Promise<unknown>;
}

const registryAbi = [{
  type: "function", name: "resolver", stateMutability: "view",
  inputs: [{ name: "node", type: "bytes32" }], outputs: [{ name: "", type: "address" }],
}] as const;
const resolverAbi = [{
  type: "function", name: "supportsInterface", stateMutability: "view",
  inputs: [{ name: "interfaceID", type: "bytes4" }], outputs: [{ name: "", type: "bool" }],
}, {
  type: "function", name: "contenthash", stateMutability: "view",
  inputs: [{ name: "node", type: "bytes32" }], outputs: [{ name: "", type: "bytes" }],
}] as const;

const universalResolverAbi = [{
  type: "function", name: "resolve", stateMutability: "view",
  inputs: [{ name: "name", type: "bytes" }, { name: "data", type: "bytes" }],
  outputs: [{ name: "data", type: "bytes" }, { name: "resolver", type: "address" }],
}] as const;
function chainError(error: unknown): never {
  if (error instanceof CommunityError) throw error;
  throw new CommunityError("ens_chain_unavailable", 503);
}
export function parseHostedEnsObservation(value: unknown): HostedEnsObservation {
  const row = object(value);
  exact(row, ["schema", "ensName", "node", "chainId", "registry", "resolver", "blockNumber", "blockHash", "observedAt", "contenthash", "ipnsName", "assignmentDigest"]);
  insist(row.schema === "pirate.hosted-ens-observation/1", "ens_observation_invalid", 503);
  const blockNumber = text(row.blockNumber, 40);
  insist(/^(0|[1-9][0-9]*)$/.test(blockNumber), "ens_observation_invalid", 503);
  return {
    schema: "pirate.hosted-ens-observation/1",
    ensName: text(row.ensName, 253),
    node: row.node as Hex,
    chainId: integer(row.chainId, 1, 2 ** 31 - 1),
    registry: address(row.registry),
    resolver: address(row.resolver),
    blockNumber,
    blockHash: row.blockHash as Hex,
    observedAt: integer(row.observedAt, 1, 2 ** 53 - 1),
    contenthash: row.contenthash as Hex,
    ipnsName: text(row.ipnsName, 128),
    assignmentDigest: row.assignmentDigest as Hex,
  };
}
async function readAt(reader: EnsReader, input: {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  blockNumber: bigint;
}) {
  try {
    return await reader.readContract(input);
  } catch (error) {
    chainError(error);
  }
}
export async function validateHostedEnsRequest(input: {
  value: unknown;
  config: HostedEnsConfiguration;
  now: number;
}): Promise<{ request: EnsVerificationRequest }> {
  let request: EnsVerificationRequest;
  try {
    request = parseEnsVerificationRequest(input.value);
  } catch {
    throw new CommunityError("ens_verification_invalid", 409);
  }
  const signed = await verifySignedEnsAssignment(request.assignment, input.config.assignmentTrust);
  const now = input.now;
  insist(
    signed.digest === request.assignmentDigest &&
      signed.assignment.installationId === request.hostInstallationId &&
      signed.assignment.origin === request.origin &&
      signed.assignment.ipnsName === request.ipnsName &&
      signed.assignment.issuedAt <= now + 300 &&
      now - signed.assignment.issuedAt <= input.config.maxAssignmentAgeSeconds,
    "ens_assignment_invalid",
    409,
  );
  return { request };
}
export async function verifyHostedEnsRequest(input: {
  value: unknown;
  reader: EnsReader;
  config: HostedEnsConfiguration;
  now: number;
}): Promise<{ request: EnsVerificationRequest; observation: HostedEnsObservation }> {
  const { request } = await validateHostedEnsRequest(input);
  const now = input.now;
  let chainId: number, safe: { number: bigint; hash: Hex; timestamp: bigint };
  try {
    chainId = await input.reader.getChainId();
    safe = await input.reader.getBlock({ blockTag: "safe" });
  } catch (error) {
    chainError(error);
  }
  insist(chainId === input.config.chainId, "ens_chain_unavailable", 503);
  insist(now + 300 >= Number(safe.timestamp) && now - Number(safe.timestamp) <= input.config.maxBlockAgeSeconds, "ens_observation_stale", 503);
  let resolver: Address;
  let contenthash: Hex;
  if (input.config.universalResolver) {
    // Canonical read path for migrated ENSv2 names: the Universal Resolver is
    // the stable resolution entry point, so a cleared or stale v1 registry
    // entry is never consulted. The record calldata is the same ENSIP-7
    // contenthash profile; a resolver requiring CCIP-read reverts here, which
    // stays fail-closed as ens_chain_unavailable rather than following a
    // gateway. Every read happens at the one pinned safe block.
    const data = encodeFunctionData({ abi: resolverAbi, functionName: "contenthash", args: [request.node] });
    const resolved = await readAt(input.reader, {
      address: input.config.universalResolver, abi: universalResolverAbi, functionName: "resolve",
      args: [toHex(packetToBytes(request.ensName)), data], blockNumber: safe.number,
    });
    insist(Array.isArray(resolved) && resolved.length === 2, "ens_contenthash_mismatch", 409);
    const [record, resolvedResolver] = resolved;
    insist(typeof record === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(record), "ens_contenthash_mismatch", 409);
    try {
      resolver = address(String(resolvedResolver).toLowerCase());
    } catch {
      throw new CommunityError("ens_resolver_unanswered", 409);
    }
    insist(resolver !== zeroAddress, "ens_resolver_unanswered", 409);
    // Universal Resolver returns the inner resolver's ABI return data.
    try {
      contenthash = decodeFunctionResult({
        abi: resolverAbi, functionName: "contenthash", data: record as Hex,
      }).toLowerCase() as Hex;
    } catch {
      throw new CommunityError("ens_contenthash_mismatch", 409);
    }
  } else {
    const resolverValue = await readAt(input.reader, {
      address: input.config.registry, abi: registryAbi, functionName: "resolver", args: [request.node], blockNumber: safe.number,
    });
    try {
      resolver = address(String(resolverValue).toLowerCase());
    } catch {
      throw new CommunityError("ens_resolver_unanswered", 409);
    }
    insist(resolver !== zeroAddress, "ens_resolver_unanswered", 409);
    const supported = await readAt(input.reader, {
      address: resolver, abi: resolverAbi, functionName: "supportsInterface", args: ["0xbc1c58d1"], blockNumber: safe.number,
    });
    insist(supported === true, "ens_contenthash_unsupported", 409);
    const contenthashValue = await readAt(input.reader, {
      address: resolver, abi: resolverAbi, functionName: "contenthash", args: [request.node], blockNumber: safe.number,
    });
    insist(typeof contenthashValue === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(contenthashValue), "ens_contenthash_mismatch", 409);
    contenthash = contenthashValue.toLowerCase() as Hex;
  }
  let ipns = "";
  try {
    ipns = decodeIpnsContenthash(contenthash);
  } catch {
    throw new CommunityError("ens_contenthash_mismatch", 409);
  }
  insist(ipns === request.ipnsName && contenthash === request.expectedContenthash, "ens_contenthash_mismatch", 409);
  let reread: { number: bigint; hash: Hex; timestamp: bigint };
  try {
    reread = await input.reader.getBlock({ blockNumber: safe.number });
  } catch (error) {
    chainError(error);
  }
  insist(reread.hash === safe.hash && reread.timestamp === safe.timestamp, "ens_chain_reorganized", 503);
  return {
    request,
    observation: {
      schema: "pirate.hosted-ens-observation/1",
      ensName: request.ensName,
      node: request.node,
      chainId,
      registry: input.config.registry,
      resolver,
      blockNumber: safe.number.toString(),
      blockHash: safe.hash,
      observedAt: now,
      contenthash,
      ipnsName: ipns,
      assignmentDigest: request.assignmentDigest,
    },
  };
}
export function publicClientEnsReader(client: PublicClient): EnsReader {
  return client as unknown as EnsReader;
}
