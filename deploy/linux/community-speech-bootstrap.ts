import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  createCommunitySpeechCredential,
  type CommunitySpeechCredential,
  type SpeechProbeTransport,
} from "./community-speech-credential.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import type { createManagedKeyClient } from "./managed-key-channel.ts";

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
