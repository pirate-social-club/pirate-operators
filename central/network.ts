import { WEB2_NETWORKS } from "../packages/community/web2-network-profile.ts";
import { OWNER_GRANT_MAXIMA } from "../packages/release/owner-grant.ts";

// SHA-256 of the reviewed VPS v1 service-interface.json including its final newline.
export const CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256 =
  "8c7a8d47c93f3f441c0aa473bc0df4be8cd8fd6864eceb7ecb7044568149b45d";

// One fixed ten-year publishing term shared across host-settings review and
// actual first publishing grants (matches web2-host-provision.ts).
export const CENTRAL_TEN_YEAR_SECONDS = 10 * 365 * 86_400;

// Fixed service-wide publishing grant limits for every community on the shared
// service: largest accepted ten-year maxima, while dailySongs protects ACRCloud.
export const CENTRAL_FIXED_GRANT_LIMITS = Object.freeze({
  songs: OWNER_GRANT_MAXIMA.songs,
  pinAdds: OWNER_GRANT_MAXIMA.pinAdds,
  pinBytes: String(OWNER_GRANT_MAXIMA.pinBytes),
  recognitionRequests: OWNER_GRANT_MAXIMA.recognitionRequests,
  postFeeWei: String(OWNER_GRANT_MAXIMA.postFeeWei),
});

export const CENTRAL_DEFAULT_DAILY_SONGS = 300;
export const CENTRAL_MAX_PUBLISHER_TOPUP_WEI = 1_000_000_000_000_000n; // 0.001 test ETH ceiling

export interface NetworkResourceNames {
  readonly workers: {
    readonly registration: string;
    readonly verifier: string;
    readonly publishing: string;
    readonly recognition: string;
    readonly signingPage: string;
  };
  readonly databases: {
    readonly registrar: string;
    readonly communities: string;
    readonly availability: string;
    readonly publishing: string;
    readonly recognition: string;
  };
  readonly buckets: {
    readonly media: string;
  };
  readonly queues: {
    readonly publishingJobs: string;
    readonly recognitionJobs: string;
  };
  readonly durableObjects: {
    readonly recognitionMailbox: string;
  };
}

export interface NetworkRegistrarProfile {
  readonly revision: number;
  readonly totalLimit: number;
  readonly validUntil: number;
}

export interface NetworkProfile {
  readonly stage: "testnet" | "mainnet";
  readonly name: string;
  readonly chainId: number | null;
  readonly enabled: boolean;
  readonly configKey: string;
  readonly registrar: NetworkRegistrarProfile | null;
  readonly resources: NetworkResourceNames;
}

export interface ActiveNetworkProfile extends NetworkProfile {
  readonly chainId: number;
  readonly enabled: true;
  readonly registrar: NetworkRegistrarProfile;
}

function stageResources(name: string): NetworkResourceNames {
  return Object.freeze({
    workers: Object.freeze({
      registration: name,
      verifier: `${name}-verifier`,
      publishing: `${name}-publishing`,
      recognition: `${name}-recognition`,
      signingPage: `${name}-signing`,
    }),
    databases: Object.freeze({
      registrar: `${name}-registrar`,
      communities: `${name}-communities`,
      availability: `${name}-availability`,
      publishing: `${name}-publishing`,
      recognition: `${name}-recognition`,
    }),
    buckets: Object.freeze({
      media: `${name}-media`,
    }),
    queues: Object.freeze({
      publishingJobs: `${name}-publishing-jobs`,
      recognitionJobs: `${name}-recognition-jobs`,
    }),
    durableObjects: Object.freeze({
      recognitionMailbox: "Mailbox",
    }),
  });
}

const testnetPublic = WEB2_NETWORKS.testnet;
const mainnetPublic = WEB2_NETWORKS.mainnet;

export const networks: Readonly<{
  testnet: ActiveNetworkProfile;
  mainnet: NetworkProfile & { readonly chainId: null; readonly enabled: false; readonly registrar: null };
}> = Object.freeze({
  testnet: Object.freeze({
    stage: testnetPublic.stage,
    name: testnetPublic.name,
    chainId: testnetPublic.chainId,
    enabled: testnetPublic.enabled,
    configKey: "CENTRAL_TESTNET_CONFIGURATION",
    // Verified safe readback on MegaETH testnet 6343 (2027-01-01):
    // revision 10, totalLimit 1,000,000, validUntil 2112969986.
    registrar: Object.freeze({
      revision: Number(testnetPublic.sharedRegistrarRevision),
      totalLimit: testnetPublic.registrarTotalLimit,
      validUntil: testnetPublic.registrarValidUntil,
    }),
    resources: stageResources(testnetPublic.name),
  }),
  mainnet: Object.freeze({
    stage: mainnetPublic.stage,
    name: mainnetPublic.name,
    chainId: mainnetPublic.chainId,
    enabled: mainnetPublic.enabled,
    configKey: "CENTRAL_MAINNET_CONFIGURATION",
    registrar: null,
    resources: stageResources(mainnetPublic.name),
  }),
});

export type NetworkStage = keyof typeof networks;

export function selectedNetwork(stage: string): ActiveNetworkProfile {
  if (stage === "testnet" && networks.testnet.enabled && typeof networks.testnet.chainId === "number") {
    return networks.testnet;
  }
  throw new Error("central_network_disabled");
}
