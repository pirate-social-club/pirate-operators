import assert from "node:assert/strict";
import type { Web2SetupInputs } from "../../apps/community-wizard/server/web2-setup.ts";
import { hashText } from "../../packages/community/common.ts";
import { a, h, web2DirectoryFixture } from "./web2-directory.ts";

export async function wizardInputs(): Promise<Web2SetupInputs> {
  const { config, profile } = await web2DirectoryFixture();
  const { communityKey, communityId, installationId, ...deployment } = profile;
  const notice = "Local startup test";
  return {
    notice, hostInstallationId: "test-host",
    policy: {
      schema: "pirate.hosted-enrollment-policy/1", pilotId: "startup", serviceOrigin: "https://hosted.example",
      deployment: { ...deployment, chainId: 6343 }, registrar: a("1"), funder: a("2"), registrarRevision: "3",
      noticeSha256: hashText(notice), inviteMaxSeconds: 900, challengeSeconds: 900, maxSafeBlockAgeSeconds: 600,
      broadcastRetrySeconds: 10, maxBroadcastAttempts: 3, registrationGas: "100000", topupGas: "21000",
      maxFeePerGas: "1", maxPriorityFeePerGas: "0", extraFeeCeiling: "0", extraFeeField: "none",
      globalCeiling: "0", communityCeiling: "0", recipientCeiling: "0", controllerInitialWei: "0", publisherInitialWei: "0",
    },
    deployment: { postingPeriod: "60", rpcUrl: "https://rpc.example", ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://hosted.example", posts: { address: a("3"), runtimeCodeHash: h("4"), deploymentBlock: "1" },
      freshness: { maxSafeBlockAgeSeconds: "600" } },
    configuration: { operatorPayments: config.operatorPayments, signingKeyId: config.feed.signingKeyId, policies: config.policies },
    async pinConfiguration() { assert.fail("unexpected pin"); },
    async transport() { assert.fail("unexpected hosted request"); },
  };
}
