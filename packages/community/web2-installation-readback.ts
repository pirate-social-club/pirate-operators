import type { Address, Hex } from "viem";
import { exact, hashText, insist, object, canonical } from "./common.ts";
import { installationReference } from "./installation-reference.ts";
import type { Web2CommunityConfig } from "./web2-config-manifest.ts";

export interface Web2InstallationReadbackBinding {
  generation: number;
  planId: string;
  durableScope: string;
  releaseArtifactDigest: Hex;
  releaseSourceDigest: Hex;
  targetDigest: string;
  hostFingerprint: string;
}
export interface Web2InstallationReadbackCredentialBinding {
  credentialSha256: Hex;
  hostInstallationId: string;
  planDigest: string;
}
export interface Web2InstallationReadbackMessage
  extends Web2InstallationReadbackBinding {
  enrollmentId: Hex;
  communityId: Hex;
  installationId: Hex;
  nonce: Hex;
  originHash: Hex;
  configurationDigest: Hex;
  publisher: Address;
}
export interface Web2InstallationReadbackMessageV2
  extends Web2InstallationReadbackMessage,
    Web2InstallationReadbackCredentialBinding {}
export interface Web2InstallationReadbackProofV1 extends Web2InstallationReadbackMessage {
  schema: "pirate.web2-installation-readback/1";
  signature: Hex;
}
export interface Web2InstallationReadbackProofV2 extends Web2InstallationReadbackMessageV2 {
  schema: "pirate.web2-installation-readback/2";
  signature: Hex;
}
export type Web2InstallationReadbackProof =
  | Web2InstallationReadbackProofV1
  | Web2InstallationReadbackProofV2;

const bytes32 = (value: unknown): Hex => {
  insist(typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value), "installation_readback_invalid", 503);
  return value as Hex;
};
const hex64 = (value: unknown): string => {
  insist(typeof value === "string" && /^[0-9a-f]{64}$/.test(value), "installation_readback_invalid", 503);
  return value;
};
export function installationReadbackMessage(input: {
  enrollmentId: Hex;
  config: Web2CommunityConfig;
  nonce: Hex;
  installation: Web2InstallationReadbackBinding;
}): Web2InstallationReadbackMessage;
export function installationReadbackMessage(input: {
  enrollmentId: Hex;
  config: Web2CommunityConfig;
  nonce: Hex;
  installation: Web2InstallationReadbackBinding;
  credentialBinding: Web2InstallationReadbackCredentialBinding;
}): Web2InstallationReadbackMessageV2;
export function installationReadbackMessage(input: {
  enrollmentId: Hex;
  config: Web2CommunityConfig;
  nonce: Hex;
  installation: Web2InstallationReadbackBinding;
  credentialBinding?: Web2InstallationReadbackCredentialBinding;
}): Web2InstallationReadbackMessage | Web2InstallationReadbackMessageV2 {
  const config = input.config,
    installation = input.installation;
  const base: Web2InstallationReadbackMessage = {
    enrollmentId: input.enrollmentId,
    communityId: config.communityId,
    installationId: config.installationId,
    nonce: input.nonce,
    generation: installation.generation,
    planId: installation.planId,
    durableScope: installation.durableScope,
    releaseArtifactDigest: installation.releaseArtifactDigest,
    releaseSourceDigest: installation.releaseSourceDigest,
    targetDigest: installation.targetDigest,
    hostFingerprint: installation.hostFingerprint,
    originHash: hashText(config.app.origin),
    configurationDigest: hashText(canonical(config)),
    publisher: config.publisher,
  };
  if (!input.credentialBinding) return base;
  const { credentialSha256, hostInstallationId, planDigest } = input.credentialBinding;
  insist(
    installationReference(hostInstallationId) && !/[\u2028\u2029]/.test(hostInstallationId),
    "installation_readback_invalid",
    503,
  );
  return {
    ...base,
    credentialSha256: bytes32(credentialSha256),
    hostInstallationId,
    planDigest: hex64(planDigest),
  };
}
export function isReadbackV2(
  message: Web2InstallationReadbackMessage | Web2InstallationReadbackMessageV2,
): message is Web2InstallationReadbackMessageV2 {
  return "credentialSha256" in message;
}
export function installationReadbackTypedData(
  config: Pick<Web2CommunityConfig, "chainId" | "directory">,
  message: Web2InstallationReadbackMessageV2,
  confirming?: boolean,
): {
  readonly domain: {
    readonly name: "Pirate Web2 confirming startup" | "Pirate Web2 installation readback";
    readonly version: "2";
    readonly chainId: 6343 | 31337;
    readonly verifyingContract: Address;
  };
  readonly types: {
    readonly InstallationReadback: readonly [
      { readonly name: "enrollmentId"; readonly type: "bytes32" },
      { readonly name: "communityId"; readonly type: "bytes32" },
      { readonly name: "installationId"; readonly type: "bytes32" },
      { readonly name: "nonce"; readonly type: "bytes32" },
      { readonly name: "generation"; readonly type: "uint64" },
      { readonly name: "planId"; readonly type: "string" },
      { readonly name: "durableScope"; readonly type: "string" },
      { readonly name: "releaseArtifactDigest"; readonly type: "bytes32" },
      { readonly name: "releaseSourceDigest"; readonly type: "bytes32" },
      { readonly name: "targetDigest"; readonly type: "string" },
      { readonly name: "hostFingerprint"; readonly type: "string" },
      { readonly name: "originHash"; readonly type: "bytes32" },
      { readonly name: "configurationDigest"; readonly type: "bytes32" },
      { readonly name: "publisher"; readonly type: "address" },
      { readonly name: "credentialSha256"; readonly type: "bytes32" },
      { readonly name: "hostInstallationId"; readonly type: "string" },
      { readonly name: "planDigest"; readonly type: "bytes32" },
    ];
  };
  readonly primaryType: "InstallationReadback";
  readonly message: Omit<Web2InstallationReadbackMessageV2, "generation" | "planDigest"> & {
    readonly generation: bigint;
    readonly planDigest: Hex;
  };
};
export function installationReadbackTypedData(
  config: Pick<Web2CommunityConfig, "chainId" | "directory">,
  message: Web2InstallationReadbackMessage,
  confirming?: boolean,
): {
  readonly domain: {
    readonly name: "Pirate Web2 confirming startup" | "Pirate Web2 installation readback";
    readonly version: "1";
    readonly chainId: 6343 | 31337;
    readonly verifyingContract: Address;
  };
  readonly types: {
    readonly InstallationReadback: readonly [
      { readonly name: "enrollmentId"; readonly type: "bytes32" },
      { readonly name: "communityId"; readonly type: "bytes32" },
      { readonly name: "installationId"; readonly type: "bytes32" },
      { readonly name: "nonce"; readonly type: "bytes32" },
      { readonly name: "generation"; readonly type: "uint64" },
      { readonly name: "planId"; readonly type: "string" },
      { readonly name: "durableScope"; readonly type: "string" },
      { readonly name: "releaseArtifactDigest"; readonly type: "bytes32" },
      { readonly name: "releaseSourceDigest"; readonly type: "bytes32" },
      { readonly name: "targetDigest"; readonly type: "string" },
      { readonly name: "hostFingerprint"; readonly type: "string" },
      { readonly name: "originHash"; readonly type: "bytes32" },
      { readonly name: "configurationDigest"; readonly type: "bytes32" },
      { readonly name: "publisher"; readonly type: "address" },
    ];
  };
  readonly primaryType: "InstallationReadback";
  readonly message: Omit<Web2InstallationReadbackMessage, "generation"> & {
    readonly generation: bigint;
  };
};
export function installationReadbackTypedData(
  config: Pick<Web2CommunityConfig, "chainId" | "directory">,
  message: Web2InstallationReadbackMessage | Web2InstallationReadbackMessageV2,
  confirming = false,
) {
  if (isReadbackV2(message)) {
    return {
      domain: {
        name: confirming ? "Pirate Web2 confirming startup" : "Pirate Web2 installation readback",
        version: "2",
        chainId: config.chainId,
        verifyingContract: config.directory,
      },
      types: {
        InstallationReadback: [
          { name: "enrollmentId", type: "bytes32" },
          { name: "communityId", type: "bytes32" },
          { name: "installationId", type: "bytes32" },
          { name: "nonce", type: "bytes32" },
          { name: "generation", type: "uint64" },
          { name: "planId", type: "string" },
          { name: "durableScope", type: "string" },
          { name: "releaseArtifactDigest", type: "bytes32" },
          { name: "releaseSourceDigest", type: "bytes32" },
          { name: "targetDigest", type: "string" },
          { name: "hostFingerprint", type: "string" },
          { name: "originHash", type: "bytes32" },
          { name: "configurationDigest", type: "bytes32" },
          { name: "publisher", type: "address" },
          { name: "credentialSha256", type: "bytes32" },
          { name: "hostInstallationId", type: "string" },
          { name: "planDigest", type: "bytes32" },
        ],
      },
      primaryType: "InstallationReadback",
      message: {
        ...message,
        generation: BigInt(message.generation),
        planDigest: `0x${message.planDigest}` as Hex,
      },
    } as const;
  }
  return {
    domain: {
      // A local restart proof cannot stand in for a registration readback.
      name: confirming ? "Pirate Web2 confirming startup" : "Pirate Web2 installation readback",
      version: "1",
      chainId: config.chainId,
      verifyingContract: config.directory,
    },
    types: {
      InstallationReadback: [
        { name: "enrollmentId", type: "bytes32" },
        { name: "communityId", type: "bytes32" },
        { name: "installationId", type: "bytes32" },
        { name: "nonce", type: "bytes32" },
        { name: "generation", type: "uint64" },
        { name: "planId", type: "string" },
        { name: "durableScope", type: "string" },
        { name: "releaseArtifactDigest", type: "bytes32" },
        { name: "releaseSourceDigest", type: "bytes32" },
        { name: "targetDigest", type: "string" },
        { name: "hostFingerprint", type: "string" },
        { name: "originHash", type: "bytes32" },
        { name: "configurationDigest", type: "bytes32" },
        { name: "publisher", type: "address" },
      ],
    },
    primaryType: "InstallationReadback",
    message: { ...message, generation: BigInt(message.generation) },
  } as const;
}
export function parseInstallationReadbackProof(value: unknown): Web2InstallationReadbackProof {
  const row = object(value);
  const v2 = row.schema === "pirate.web2-installation-readback/2";
  insist(
    row.schema === "pirate.web2-installation-readback/1" || v2,
    "installation_readback_invalid",
    503,
  );
  exact(row, [
    "schema",
    "enrollmentId",
    "communityId",
    "installationId",
    "nonce",
    "generation",
    "planId",
    "durableScope",
    "releaseArtifactDigest",
    "releaseSourceDigest",
    "targetDigest",
    "hostFingerprint",
    "originHash",
    "configurationDigest",
    "publisher",
    ...(v2 ? ["credentialSha256", "hostInstallationId", "planDigest"] : []),
    "signature",
  ]);
  insist(typeof row.publisher === "string" && /^0x[0-9a-f]{40}$/.test(row.publisher), "installation_readback_invalid", 503);
  insist(
    Number.isSafeInteger(row.generation) && (row.generation as number) > 0 &&
      typeof row.planId === "string" && row.planId.length <= 128 &&
      typeof row.durableScope === "string" && /^[0-9a-f]{64}$/.test(row.durableScope) &&
      typeof row.targetDigest === "string" && /^[0-9a-f]{64}$/.test(row.targetDigest) &&
      typeof row.hostFingerprint === "string" && row.hostFingerprint.length > 0 && row.hostFingerprint.length <= 256,
    "installation_readback_invalid",
    503,
  );
  insist(typeof row.signature === "string" && /^0x(?:[0-9a-fA-F]{2}){65,1024}$/.test(row.signature), "installation_readback_invalid", 503);
  const base = {
    enrollmentId: bytes32(row.enrollmentId),
    communityId: bytes32(row.communityId),
    installationId: bytes32(row.installationId),
    nonce: bytes32(row.nonce),
    generation: row.generation as number,
    planId: row.planId as string,
    durableScope: row.durableScope as string,
    releaseArtifactDigest: bytes32(row.releaseArtifactDigest),
    releaseSourceDigest: bytes32(row.releaseSourceDigest),
    targetDigest: row.targetDigest as string,
    hostFingerprint: row.hostFingerprint as string,
    originHash: bytes32(row.originHash),
    configurationDigest: bytes32(row.configurationDigest),
    publisher: row.publisher as Address,
    signature: row.signature as Hex,
  };
  if (v2) {
    insist(
      typeof row.hostInstallationId === "string" &&
        row.hostInstallationId.length <= 200 &&
        installationReference(row.hostInstallationId) &&
        !/[\u2028\u2029]/.test(row.hostInstallationId),
      "installation_readback_invalid",
      503,
    );
    return {
      schema: "pirate.web2-installation-readback/2",
      ...base,
      credentialSha256: bytes32(row.credentialSha256),
      hostInstallationId: row.hostInstallationId,
      planDigest: hex64(row.planDigest),
    };
  }
  return {
    schema: "pirate.web2-installation-readback/1",
    ...base,
  };
}
