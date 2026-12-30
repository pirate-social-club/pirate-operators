import { dirname, join } from "node:path";
import { bytesToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CommunityError, hashJson, insist } from "../../packages/community/common.ts";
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
  readWeb2InstallationDirectory,
  type Web2InstallPlan,
} from "./web2-profile-authority.ts";
import type { InstalledArtifactVerificationScope } from "./installed-release.ts";
import type { Web2RuntimeBindingInputs } from "./web2-runtime-binding.ts";
import { readVerifiedCompletedWeb2Upgrade } from "./web2-state-preserving-upgrade.ts";
import type { Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { openCommunityMediaVault } from "./community-media-bootstrap.ts";
import { openCommunityPinExecutor } from "./community-publication-pins.ts";
import { communityReleaseService } from "./community-release-service.ts";
import { listenCommunityRelease } from "./community-release-socket.ts";
import { ensRenewalOverdue } from "./community-ens-overdue.ts";
import { backupCopyOverdue } from "./community-copy-status.ts";
import { phoneCertificateLateAt } from "./phone-certificate.ts";
import { createProgramWatch } from "./program-watch.ts";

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
  /** The release files the service start has read. Without it, every request
   * on an upgraded site reads all of them, several times. */
  verificationScope?: InstalledArtifactVerificationScope,
) {
  const policy = verifyRecord(binding.policy, binding.trust),
    { installationId, ingress } = policy;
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
  const appContainer = policy.target.containers.find((c) => c.key === "application")?.name;
  const programWatch = createProgramWatch({
    writerBeside: policy.ingress?.writer !== undefined,
    dockerSocket: policy.target.socket,
    applicationContainer: appContainer,
  });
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
          const upgraded = await readVerifiedCompletedWeb2Upgrade({
            policy: binding.policy,
            bootstrap: binding.bootstrap,
            trust: binding.trust,
            verificationScope,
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
          const view = await readWeb2InstallationDirectory(
            { ...chain, initialSetup: false },
            parseWeb2ProfileDocument(d.directoryProfile),
          );
          if (view.eligibility.status !== "available") {
            const error = new CommunityError(
              view.eligibility.reason === "safe_block_stale"
                ? "web2_safe_block_stale"
                : "community_authority_unavailable",
              503,
            );
            error.cause = view.eligibility;
            throw error;
          }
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
      () => binding.lease.assertHeld(),
      policy.graph.stateRoots.objects,
      policy.ingress?.writer !== undefined,
      undefined,
      policy.target.stateRoot,
      policy.ensMirrorAdmissionSha256 === undefined ? undefined
        : () => ensRenewalOverdue(join(policy.target.stateRoot, "wizard/ens-mirror")),
      () => backupCopyOverdue(policy.target.stateRoot),
      () => pins.storagePlanFull(),
      () => pins.storageWaiting(),
      ingress?.phone && (() => phoneCertificateLateAt(ingress.dataDirectory, ingress.phone!.ipv4)),
      () => programWatch.active(),
    );
    return {
      vault,
      async close() {
        programWatch.close();
        await listener.close();
        await pins.close();
        vault.dispose();
      },
    };
  } catch (error) {
    programWatch.close();
    await pins.close();
    vault.dispose();
    throw error;
  }
}
