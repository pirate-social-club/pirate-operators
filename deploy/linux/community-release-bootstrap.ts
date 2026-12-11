import { dirname, join } from "node:path";
import { bytesToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hashJson, insist } from "../../packages/community/common.ts";
import { readWeb2Community } from "../../packages/community/web2-directory-reader.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import {
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import {
  readWeb2HostAdmission,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { web2TargetDigest, type Web2RuntimeBindingInputs } from "./web2-runtime-binding.ts";
import { readVerifiedCompletedWeb2Upgrade } from "./web2-state-preserving-upgrade.ts";
import type { Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { openCommunityMediaVault } from "./community-media-bootstrap.ts";
import { openCommunityPinExecutor } from "./community-publication-pins.ts";
import { communityReleaseService } from "./community-release-service.ts";
import { listenCommunityRelease } from "./community-release-socket.ts";

type VaultInputs = Parameters<typeof openCommunityMediaVault>[0];
export interface CommunityPackageStorage
  extends Pick<VaultInputs, "channel" | "keyRef" | "keyGeneration" | "send"> {
  publisherKey: { reference: string; generation: number };
  /** Reads the recovered registration and the paired wizard's live publishing journal. */
  registeredAttachment?(): Promise<Web2PublishingAttachment>;
  /** Transport to the canonical HTTPS application, injectable in qualification. */
  canonicalTransport?: (request: Request) => Promise<Response>;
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
          const targetDigest = web2TargetDigest(
            policy.target,
            publicIngressFrom(policy.ingress),
            policy.nativeRuntimeDirectory,
          );
          const upgraded = await readVerifiedCompletedWeb2Upgrade({
            policy: binding.policy,
            bootstrap: binding.bootstrap,
            trust: binding.trust,
            targetDigest,
          });
          const activePlan = upgraded ? upgraded.upgradePlan : plan;
          await readWeb2HostAdmission({
            path: policy.currentAdmissionFile,
            trust: binding.trust,
            now: binding.now,
            installationId,
            draft: activePlan.draft,
            releaseArtifactDigest: activePlan.releaseArtifactDigest,
            targetDigest: activePlan.targetDigest,
            hostFingerprint: activePlan.hostFingerprint,
            minimumGeneration: Math.max(policy.generation, activePlan.generation),
            planId: activePlan.planId,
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
          const activationPath = join(dirname(policy.currentAdmissionFile), "web2-publishing-activation.json");
          const activation = await readPrivateText(activationPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return "";
            throw error;
          });
          if (activation) {
            const body = verifyRecord(JSON.parse(activation) as SignedRecord<unknown>, binding.trust);
            const attached = web2PublishingActivationBody(body, plan).attachment;
            insist(storage.registeredAttachment, "community_pin_registration_unavailable", 503);
            const registered = await storage.registeredAttachment();
            insist(hashJson(registered) === hashJson(attached), "community_pin_grant_changed", 403);
            return attached;
          }
          insist(plan.publishingAttachmentDigest, "community_pin_grant_inactive", 403);
          const intent = await readPrivateJSON<{
            publishingAttachment?: Web2PublishingAttachment;
          }>(
            join(policy.bindingDirectory, "web2-binding-intent.json"),
            16 * 1024 ** 2,
          );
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
            chain.cache,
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
              ipfs: communityIpfsTransport(d, chain.send),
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
