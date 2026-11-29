import { join } from "node:path";
import { bytesToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hashJson, insist } from "../../packages/community/common.ts";
import { readWeb2Community } from "../../packages/community/web2-directory-reader.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import {
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import {
  readWeb2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import type { Web2RuntimeBindingInputs } from "./web2-runtime-binding.ts";
import type { Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import { openCommunityMediaVault } from "./community-media-bootstrap.ts";
import { openCommunityPinExecutor } from "./community-publication-pins.ts";
import { communityReleaseService } from "./community-release-service.ts";
import { listenCommunityRelease } from "./community-release-socket.ts";

type VaultInputs = Parameters<typeof openCommunityMediaVault>[0];
export interface CommunityPackageStorage
  extends Pick<VaultInputs, "channel" | "keyRef" | "keyGeneration" | "send"> {
  publisherKey: { reference: string; generation: number };
  /** Transport to the canonical HTTPS application, injectable in qualification. */
  canonicalTransport?: (request: Request) => Promise<Response>;
  /** When activation supersedes the install plan, the registration backend
   * authenticates the active attachment for this exact signed original. */
  activeAttachment?(plan: Web2InstallPlan): Promise<Web2PublishingAttachment>;
}

export async function openInstalledCommunityStorage(
  stateRoot: string,
  binding: Web2RuntimeBindingInputs,
  storage: CommunityPackageStorage,
) {
  const policy = verifyRecord(binding.policy, binding.trust),
    { installationId } = policy;
  insist(
    binding.lease.installationId === installationId,
    "community_pin_installation_changed",
    403,
  );
  const common = {
    stateRoot,
    installationId,
    lease: binding.lease,
    send: storage.send,
  };
  const vault = await openCommunityMediaVault({
    ...common,
    channel: storage.channel,
    keyRef: storage.keyRef,
    keyGeneration: storage.keyGeneration,
  });
  const pins = await openCommunityPinExecutor({ ...common, vault });
  try {
    const listener = await listenCommunityRelease(
      policy.graph.readbackKeyFile,
      policy.origin,
      async (request) => {
        const original = async () => {
          await binding.lease.assertHeld();
          const plan = verifyRecord(
            await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
              join(policy.bindingDirectory, "web2-original.json"),
            ),
            binding.trust,
          );
          insist(
            plan.schema === "pirate.linux-web2-install-plan/1" &&
              plan.installationId === installationId &&
              plan.draft.origin === policy.origin &&
              plan.hostFingerprint === policy.hostFingerprint &&
              plan.durableScope === policy.graph.durableScope,
            "community_pin_installation_changed",
            403,
          );
          await readWeb2HostAdmission({
            path: policy.currentAdmissionFile,
            trust: binding.trust,
            now: binding.now,
            installationId,
            draft: plan.draft,
            releaseArtifactDigest: plan.releaseArtifactDigest,
            targetDigest: plan.targetDigest,
            hostFingerprint: plan.hostFingerprint,
            minimumGeneration: Math.max(policy.generation, plan.generation),
            planId: plan.planId,
          });
          return plan;
        };
        const selected = await original(),
          d = selected.draft.deployment;
        const currentAttachment = async () => {
          const plan = await original();
          insist(
            hashJson(plan) === hashJson(selected),
            "community_pin_installation_changed",
            403,
          );
          if (storage.activeAttachment) return storage.activeAttachment(plan);
          const intent = await readPrivateJSON<{
            publishingAttachment?: Web2PublishingAttachment;
          }>(join(policy.bindingDirectory, "web2-binding-intent.json"));
          insist(
            plan.publishingAttachmentDigest &&
              intent.publishingAttachment?.digest ===
                plan.publishingAttachmentDigest,
            "community_pin_grant_inactive",
            403,
          );
          return intent.publishingAttachment;
        };
        const { chain, publishing } = binding;
        insist(publishing, "community_pin_grant_unavailable", 503);
        const currentConfiguration = async () => {
          const view = await readWeb2Community(
            chain.client,
            parseWeb2ProfileDocument(d.directoryProfile),
            chain,
            chain.send,
          );
          insist(
            view.eligibility.status === "available",
            "community_authority_unavailable",
            503,
          );
          return view.config;
        };
        const address = selected.draft.configuration.publisher;
        return communityReleaseService({
          installationId,
          deployment: d,
          pins,
          currentAttachment,
          currentConfiguration,
          managedGrant: publishing.grants,
          source: {
            transport: storage.canonicalTransport,
            signer: {
              address,
              signTypedData: (data) =>
                storage.channel.withKey(
                  storage.publisherKey.reference,
                  storage.publisherKey.generation,
                  async (key) => {
                    const signer = privateKeyToAccount(bytesToHex(key));
                    insist(
                      signer.address.toLowerCase() === address,
                      "community_publisher_changed",
                      403,
                    );
                    return signer.signTypedData(data);
                  },
                ),
            },
            chain: {
              client: chain.client,
              posts: {
                ...d.posts,
                deploymentBlock: BigInt(d.posts.deploymentBlock),
              },
              ipfs: communityIpfsTransport(d),
              ownerVerification: {
                client: chain.client,
                currentConfiguration,
                now: () => Number(chain.now()),
                maxSafeBlockAgeSeconds: chain.maxSafeBlockAgeSeconds,
              },
            },
          },
        })(request);
      },
    );
    return {
      vault,
      async close() {
        await listener.close();
        await pins.close();
        vault.dispose();
      },
    };
  } catch (error) {
    await pins.close();
    vault.dispose();
    throw error;
  }
}
