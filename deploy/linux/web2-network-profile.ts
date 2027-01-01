/** Host-side network profile aligned with central/network.ts without importing
 * central/* into the shipped VPS closure (enforced by vps-inputs.ts). */
export const WEB2_NETWORKS = {
  testnet: {
    stage: "testnet",
    name: "pirate-central-testnet",
    chainId: 6343,
    enabled: true,
    label: "MegaETH testnet",
    faucetUrl: "https://testnet.megaeth.com",
    sharedRegistrarRevision: "10",
    registrarValidUntil: 2112969986,
  },
  mainnet: {
    stage: "mainnet",
    name: "pirate-central-mainnet",
    chainId: null,
    enabled: false,
    label: "MegaETH mainnet",
    faucetUrl: null,
    sharedRegistrarRevision: null,
    registrarValidUntil: null,
  },
} as const;

export type Web2NetworkStage = keyof typeof WEB2_NETWORKS;
export type EnabledWeb2Network = typeof WEB2_NETWORKS.testnet;

export function selectedWeb2Network(stage: string): EnabledWeb2Network {
  if (stage !== "testnet") throw new Error("central_network_disabled");
  return WEB2_NETWORKS.testnet;
}

export function web2NetworkByChainId(chainId: number): EnabledWeb2Network {
  if (chainId !== WEB2_NETWORKS.testnet.chainId) {
    throw new Error("central_network_disabled");
  }
  return WEB2_NETWORKS.testnet;
}
