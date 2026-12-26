/** Installed backend for the kill and restart test, imported by the real
 * service entry inside a disposable child.
 *
 * It takes the real control lease first and opens the real key channel, in the
 * order `web2-production-bootstrap.ts` does, then hands the service the real
 * storage, speech and Dance openers' inputs. Only two ports are stand-ins: the
 * managed grant reader, which answers from the attachment this installation
 * already signed, and the Wizard page behind the pairing listener. A restart
 * signs nothing, so every signer refuses. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createPublicClient, http } from "viem";
import {
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import { createManagedKeyClient } from "../../deploy/linux/managed-key-channel.ts";
import type { Web2PublishingAttachment } from "../../deploy/linux/web2-operator-inputs.ts";
import type { Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2BootstrapControl } from "../../deploy/linux/web2-service-lease.ts";
import type { Web2BootstrapInputs } from "../../deploy/linux/web2-service.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";

const MAX_RECORD_BYTES = 16 * 1024 ** 2;

interface BackendConfiguration {
  installationId: string;
  controlDirectory: string;
  bootstrap: SignedRecord<Web2BootstrapRelease>;
  trust: TrustAnchor;
  bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  keyAuthenticationFile: string;
  keyAgent: { socket: string; web2SigningDirectory: string };
  rpcTransportUrl: string;
  wizardDirectory: string;
  media: { keyRef: string; keyGeneration: number };
  speech: { keyRef: string; keyGeneration: number };
  wizard: { deployment: { ipfsGateways: string[] } };
}

const refuseSignature = async (): Promise<never> => {
  throw new Error("unexpected_sign_on_service_restart");
};

export async function createWeb2BootstrapInputs(
  backendFile: string,
  start?: { serviceStart: boolean },
): Promise<Web2BootstrapInputs> {
  const configuration = await readPrivateJSON<BackendConfiguration>(
    backendFile,
    MAX_RECORD_BYTES,
  );
  const policy = verifyRecord(configuration.bindingPolicy, configuration.trust);
  const { publisherCustody } = policy;
  assert(publisherCustody);

  const control = await acquireWeb2BootstrapControl(
    configuration.controlDirectory,
    configuration.installationId,
    policy.target.maintenanceDirectory,
    start,
  );
  let channel: Awaited<ReturnType<typeof createManagedKeyClient>> | undefined;
  const closeControl = async () => {
    channel?.dispose();
    await control.closeControl();
  };
  try {
    channel = await createManagedKeyClient({
      socket: configuration.keyAgent.socket,
      installationId: configuration.installationId,
      authenticationKey: await readFile(configuration.keyAuthenticationFile),
      lease: control.lease,
      web2SigningDirectory: configuration.keyAgent.web2SigningDirectory,
      ...(start?.serviceStart ? { reattach: { trust: configuration.trust } } : {}),
    });

    // Everything about the community comes from the records it was installed with.
    const plan = verifyRecord(
      await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
        join(policy.bindingDirectory, "web2-original.json"),
        MAX_RECORD_BYTES,
      ),
      configuration.trust,
    );
    const { publishingAttachment: attachment } = await readPrivateJSON<{
      publishingAttachment?: Web2PublishingAttachment;
    }>(
      join(policy.bindingDirectory, "web2-binding-intent.json"),
      MAX_RECORD_BYTES,
    );
    assert(attachment);
    const { selection } = attachment;
    const {
      communityId: _communityId,
      communityKey: _communityKey,
      installationId: _installationId,
      ...deployment
    } = plan.draft.enrollment.profile;
    const authority = plan.registrationAuthority;

    return {
      binding: {
        bootstrap: configuration.bootstrap,
        trust: configuration.trust,
        policy: configuration.bindingPolicy,
        lease: control.lease,
        now: Date.now,
        chain: {
          client: createPublicClient({
            transport: http(configuration.rpcTransportUrl, {
              retryCount: 0,
              // Longer than the test allows a stop to take, as on a stalled chain.
              timeout: 60_000,
            }),
            cacheTime: 0,
          }),
          send: communityIpfsTransport(plan.draft.deployment),
          now: () => BigInt(Math.floor(Date.now() / 1000)),
          maxSafeBlockAgeSeconds: BigInt(authority.maxSafeBlockAgeSeconds),
          deployment,
          registrar: authority.registrar,
          registrarRevision: BigInt(authority.registrarRevision),
        },
        publishing: {
          directory: configuration.wizardDirectory,
          publisher: {
            selected: async () => ({
              address: selection.scope.publisher,
              custodyBindingDigest: attachment.custodyBindingDigest,
            }),
            signEnrollment: refuseSignature,
          },
          grants: {
            prepare: async () => structuredClone(selection),
            attach: refuseSignature,
            reconcile: async (selectionDigest) => ({
              selectionDigest,
              grantDigest: selection.grant.sha256,
              admissionReference: selection.admissionReference,
              state: "attached",
            }),
          },
        },
        signRelease: refuseSignature,
        signApplicationRelease: refuseSignature,
        signAdmission: refuseSignature,
        signProfile: refuseSignature,
      },
      communityStorage: {
        channel,
        keyRef: configuration.media.keyRef,
        keyGeneration: configuration.media.keyGeneration,
        publisherKey: {
          reference: publisherCustody.keyReference,
          generation: publisherCustody.generation,
        },
      },
      communitySpeech: {
        channel,
        keyRef: configuration.speech.keyRef,
        keyGeneration: configuration.speech.keyGeneration,
        send: async (request) => {
          const url = new URL(request.url);
          assert.equal(url.pathname, "/v1/single-use-token/realtime_scribe");
          assert.match(
            request.headers.get("xi-api-key") ?? "",
            /^fixture-[0-9a-f]{32}$/,
          );
          return Response.json({ token: "fixture" });
        },
      },
      communityDanceRenderer: {
        ipfsGateways: configuration.wizard.deployment.ipfsGateways,
      },
      async createWizard() {
        const server = createServer((_request, response) => {
          response.writeHead(200).end("ok");
        });
        return {
          server,
          listen: (port) =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(port, "127.0.0.1", () => resolve());
            }),
          close: () =>
            new Promise<void>((resolve) => {
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        };
      },
      closeControl,
    };
  } catch (error) {
    await closeControl();
    throw error;
  }
}
