import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { insist } from "../../packages/community/common.ts";
import {
  createCommunitySpeechCredential,
  type CommunitySpeechCredential,
  type SpeechProbeTransport,
} from "./community-speech-credential.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import type { createManagedKeyClient } from "./managed-key-channel.ts";
import { verifyRecord } from "./installed-records.ts";
import type { Web2RuntimeBindingInputs } from "./web2-runtime-binding.ts";
import { communitySpeechService } from "./community-speech-service.ts";
import { listenCommunitySpeech } from "./community-speech-socket.ts";

/** Packaged construction of the community speech-provider (ElevenLabs) vault
 * for the Linux Web2 backend's wizard and launcher. Mirrors
 * community-media-bootstrap.ts: the backend owns the key channel, operation
 * lease, and installation identity, while this module owns the mode-0700
 * directory convention under the installation's private state root. */
export async function openCommunitySpeechVault(input: {
  stateRoot: string;
  lease: OperationLease;
  channel: Awaited<ReturnType<typeof createManagedKeyClient>>;
  keyRef: string;
  keyGeneration: number;
  installationId: string;
  send?: SpeechProbeTransport;
}): Promise<CommunitySpeechCredential> {
  const root = resolve(input.stateRoot);
  await privateDirectory(root);
  const directory = resolve(root, "community-speech-vault");
  await mkdir(directory, { mode: 0o700, recursive: false }).catch(
    (error: { code?: string }) => {
      if (error?.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(directory);
  return createCommunitySpeechCredential({
    directory,
    lease: input.lease,
    channel: input.channel,
    keyRef: input.keyRef,
    keyGeneration: input.keyGeneration,
    installationId: input.installationId,
    ...(input.send ? { send: input.send } : {}),
  });
}

export interface CommunityPackageSpeech {
  channel: Awaited<ReturnType<typeof createManagedKeyClient>>;
  keyRef: string;
  keyGeneration: number;
  upstreamOrigin?: string;
  send?: SpeechProbeTransport;
}

/** Opens the host speech vault AND binds the private Unix-domain speech
 * proxy socket consumed by the installed Worker's COMMUNITY_SPEECH_SERVICE
 * binding. Mirrors openInstalledCommunityStorage in community-release-bootstrap.ts. */
export async function openInstalledCommunitySpeech(
  stateRoot: string,
  binding: Pick<Web2RuntimeBindingInputs, "policy" | "trust" | "lease">,
  speech: CommunityPackageSpeech,
) {
  const policy = verifyRecord(binding.policy, binding.trust);
  const { installationId } = policy;
  insist(
    binding.lease.installationId === installationId,
    "community_speech_installation_changed",
    403,
  );
  const vault = await openCommunitySpeechVault({
    stateRoot,
    lease: binding.lease,
    channel: speech.channel,
    keyRef: speech.keyRef,
    keyGeneration: speech.keyGeneration,
    installationId,
    ...(speech.send ? { send: speech.send } : {}),
  });
  try {
    const listener = await listenCommunitySpeech(
      policy.graph.readbackKeyFile,
      communitySpeechService({
        vault,
        ...(speech.upstreamOrigin ? { upstreamOrigin: speech.upstreamOrigin } : {}),
        ...(speech.send ? { send: speech.send } : {}),
      }),
      () => binding.lease.assertHeld(),
    );
    return {
      vault,
      socketPath: listener.socketPath,
      async close() {
        await listener.close();
      },
    };
  } catch (error) {
    throw error;
  }
}
