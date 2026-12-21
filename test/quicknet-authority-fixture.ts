import type { Address, Hex } from "viem";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { hashText } from "../packages/community/common.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  buildWeb2PrivatePracticeFromPolicy,
  PRODUCTION_VERY_BRIDGE_ORIGIN,
  PRODUCTION_VERY_VERIFIER_ORIGIN,
} from "../deploy/linux/web2-private-practice-release.ts";

function quicknetProfile(base: RewardsProfile): RewardsProfile {
  return {
    ...base,
    mode: "quicknet-6343",
    ticketWallet: "",
    programId: hashText("quicknet-release-program"),
    quicknet: {
      numerator: "1",
      denominator: "2",
      prizeAtomic: "500",
      delayMs: 600000,
      sealMarginMs: 60000,
      verifierCodeHash:
        "0x3c6fe6443c7bf40a02dbfa9a57140534799d086df5869fdfd2cfce82beac2bca",
    },
  };
}

// In-memory policy and native graph only. File references are inert.
export function installedAuthorityFixture() {
  const origin = "https://publication-boundary.web2.example";
  const communityKey = ("0x" + "11".repeat(32)) as Hex;
  const communityId = directoryInstanceId(6343, communityKey);
  const installationId = ("0x" + "12".repeat(32)) as Hex;
  const directory = ("0x" + "21".repeat(20)) as Address;
  const postsContract = ("0x" + "22".repeat(20)) as Address;
  const controller = ("0x" + "23".repeat(20)) as Address;
  const studyContract = ("0x" + "24".repeat(20)) as Address;

  const tokenAddress = ("0x" + "27".repeat(20)) as Address;
  const operatorWallet = ("0x" + "28".repeat(20)) as Address;
  const payoutWallet = ("0x" + "29".repeat(20)) as Address;
  const ticketWallet = ("0x" + "2a".repeat(20)) as Address;
  const karaokeOpAddress = ("0x" + "2b".repeat(20)) as Address;
  const karaokeIssuerAddress = ("0x" + "2c".repeat(20)) as Address;

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: 1n,
    communityId,
    communityKey,
    installationId,
  });
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2",
    origin,
    name: "Publication boundary",
    planId: "publication-boundary",
    postingPeriod: "2026-12",
    rpcUrl: "https://carrot.megaeth.com/rpc",
    ipfsGateways: ["https://ipfs.example/ipfs/"],
    managedOrigin: "https://managed.example",
    directoryProfile,
    posts: {
      address: postsContract,
      deploymentBlock: "1",
      runtimeCodeHash: ("0x" + "31".repeat(32)) as Hex,
    },
    freshness: { maxSafeBlockAgeSeconds: "3600" },
  };
  const speechAdmission = {
    keyGeneration: "gen-1",
    dailyUnits: 100,
    websiteStudyReservedUnits: 50,
    telegramTrialUnits: 0,
  };
  const learning = {
    study: false,
    karaoke: true,
    contract: studyContract,
    releaseHash: hashText("private-v5"),
    speechAdmission,
    speechBudget: { service: "operator", className: "SpeechBudget" },
    karaokeOperator: {
      service: "operator",
      address: karaokeOpAddress,
      issuerAddress: karaokeIssuerAddress,
      origin,
      communityAddress: controller,
      paymentChainId: 6343,
      signatureChainId: 6343,
      paymentToken: tokenAddress,
      rpcUrl: "https://carrot.megaeth.com/rpc",
      signerKeyFile: "/run/pirate/karaoke-signer.key",
      operatorKeyFile: "/run/pirate/operator.key",
      quoteValidFrom: 1794070000,
      quoteValidUntil: 1794073600,
      stateRoot: "/var/lib/pirate/operator",
    },
  };
  const scope = "a".repeat(64);
  const baseGraph: NativeGraph = {
    installationId: "inst-golden-1",
    durableScope: scope,
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      database: "/var/lib/pirate/db",
      objects: "/var/lib/pirate/objects",
      jobs: "/var/lib/pirate/jobs",
      scheduler: "/var/lib/pirate/scheduler",
      readiness: "/var/lib/pirate/readiness",
    },
    socket: "/run/pirate/runtime.sock",
    applicationBindings: [
      { name: "COMMUNITY_NAME", text: "Publication boundary" },
      { name: "PLAN_ID", text: "publication-boundary" },
    ],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope },
    maintenanceConfiguration: { version: 1, scope, name: "maintenance",
      intervalSeconds: 60, retryDelaySeconds: 30, leaseMs: 120_000 },
    directoryRuntimeBinding: JSON.stringify(deployment),
    allowedOrigins: ["https://carrot.megaeth.com", "https://ipfs.example"],
    secretBindings: [],
    listenAddress: "127.0.0.1:8443",
    tls: {
      keyFile: "/run/pirate/tls.key",
      certificateFile: "/run/pirate/tls.crt",
    },
    migrationPlanFile: "/opt/pirate/release/migrations.json",
    probePlanFile: "/opt/pirate/release/probe.json",
    readbackKeyFile: "/run/pirate/readback.key",
  };
  const baseProfile: RewardsProfile = {
    schema: "pirate.manual-rewards/1",
    programId: ("0x" + "ef".repeat(32)) as Hex,
    mode: "simulated",
    chainId: 6343,
    token: tokenAddress,
    decimals: 6,
    operatorWallet,
    payoutWallet,
    ticketWallet,
    veryAppId: "offline-golden-very",
    rpcUrl: "https://carrot.megaeth.com/rpc",
    resultSourceHash: ("0x" + "88".repeat(32)) as Hex,
  };

  const profile = quicknetProfile(baseProfile);
  const selection = {
    schema: "pirate.web2-private-practice-policy/1" as const,
    learning,
    rewards: { profile },
  };
  const produced = buildWeb2PrivatePracticeFromPolicy(
    deployment,
    scope,
    selection,
  );
  baseGraph.allowedOrigins.push(
    PRODUCTION_VERY_BRIDGE_ORIGIN,
    PRODUCTION_VERY_VERIFIER_ORIGIN,
    "https://api.drand.sh",
  );
  return { baseGraph, produced, learning, profile, communityId, deployment };
}
