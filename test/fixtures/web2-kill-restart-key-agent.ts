/** The managed key agent for the kill and restart test, as the separate process
 * a packaged host runs.
 *
 * The process is the shipped `web2-host-agent-cli.ts --action serve`, with no
 * loader and nothing replaced, so its lease, socket and key channel are real.
 * The one stand-in is its policy generation: the installation started at
 * generation 4, and the agent accepts a later generation only with a
 * generation 1 original behind it. The same policy is therefore signed again
 * as generation 1 for the agent alone. Nothing here asks the agent to sign. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import type { OperationLease } from "../../deploy/linux/backend-state.ts";
import { openCommunityMediaVault } from "../../deploy/linux/community-media-bootstrap.ts";
import { openCommunitySpeechVault } from "../../deploy/linux/community-speech-bootstrap.ts";
import {
  canonicalPublicKeyIdentity,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import { createManagedKeyClient } from "../../deploy/linux/managed-key-channel.ts";
import type { Web2HostAgentConfig } from "../../deploy/linux/web2-host-agent.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import type { IpfsTransport } from "../../packages/community/ipfs.ts";

const SPEECH_KEY = { ref: "speech-vault-v1", generation: 1 };
const MEDIA_KEY = { ref: "media-vault", generation: 1 };

/** Private files and directories for one agent, outside every captured root. */
export async function prepareKeyAgent(input: {
  root: string;
  trust: TrustAnchor;
  signingKey: Uint8Array;
  bootstrap: SignedRecord<Web2BootstrapRelease>;
  policy: Web2RuntimeBindingPolicy;
  registrationAuthority: Web2HostAgentConfig["registrationAuthority"];
  keyAuthenticationFile: string;
  publisherKeyFile: string;
}) {
  const { policy, trust } = input;
  const directory = join(input.root, "agent");
  const secrets = join(directory, "secrets");
  const controlDirectory = join(directory, "control");
  const agentDirectory = join(directory, "channel");
  const web2SigningDirectory = join(directory, "signing");
  for (const path of [
    directory,
    secrets,
    controlDirectory,
    agentDirectory,
    web2SigningDirectory,
  ])
    await mkdir(path, { mode: 0o700 });
  const secret = async (name: string, value: string | Uint8Array) => {
    const path = join(secrets, name);
    await writeFile(path, value, { mode: 0o600, flag: "wx" });
    return path;
  };

  const { publisherCustody } = policy;
  const configuration: Web2HostAgentConfig = {
    schema: "pirate.linux-web2-host-agent/1",
    installationId: policy.installationId,
    trust,
    issuerDigest: canonicalPublicKeyIdentity(trust),
    controlDirectory,
    agentDirectory,
    socket: join(agentDirectory, "key.sock"),
    web2SigningDirectory,
    keyAuthenticationFile: input.keyAuthenticationFile,
    signingKeyFile: await secret("issuer.pkcs8", input.signingKey),
    bootstrapFile: await secret(
      "bootstrap.json",
      JSON.stringify(input.bootstrap) + "\n",
    ),
    bindingPolicyFile: await secret(
      "policy.json",
      JSON.stringify(
        signRecord({ ...policy, generation: 1 }, trust, input.signingKey),
      ) + "\n",
    ),
    registrationAuthority: input.registrationAuthority,
    keys: [
      {
        ...SPEECH_KEY,
        path: await secret("speech-vault.key", randomBytes(32)),
        bytes: 32,
      },
      {
        ...MEDIA_KEY,
        path: await secret("media-vault.key", randomBytes(32)),
        bytes: 32,
      },
      ...(publisherCustody
        ? [
            {
              ref: publisherCustody.keyReference,
              generation: publisherCustody.generation,
              path: input.publisherKeyFile,
              bytes: (await lstat(input.publisherKeyFile)).size,
            },
          ]
        : []),
    ],
  };
  return {
    configFile: await secret(
      "agent.json",
      JSON.stringify(configuration) + "\n",
    ),
    configuration,
    lockFile: join(controlDirectory, "active-web2-service.json"),
  };
}

/** Whether a live process accepts connections here. A leftover path does not. */
export async function keyAgentListening(socket: string) {
  try {
    const info = await lstat(socket);
    // The agent narrows the mode just after it binds, and clients require it.
    if (!info.isSocket() || info.mode & 0o077) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return new Promise<boolean>((resolve) => {
    const connection = connect(socket);
    connection.once("connect", () => {
      connection.destroy();
      resolve(true);
    });
    connection.once("error", () => resolve(false));
  });
}

/** Save a throwaway provider key while no service is running, encrypted under
 * the agent's vault key by the shipped vault. Provider replies are made here,
 * so nothing leaves this process. */
export const saveSpeechCredential = (input: VaultOwner) =>
  withVaultKey(input, async (common) => {
    const vault = await openCommunitySpeechVault({
      ...common,
      keyRef: SPEECH_KEY.ref,
      keyGeneration: SPEECH_KEY.generation,
      send: async () => Response.json({ token: "fixture" }),
    });
    const saved = await vault.checkAndSave({
      requestId: randomBytes(16).toString("hex"),
      apiKey: "fixture-" + randomBytes(16).toString("hex"),
      baseGeneration: null,
    });
    assert.equal(saved.state, "saved");
  });

/** The same for the storage provider's token. */
export const saveMediaCredential = (input: VaultOwner & { send: IpfsTransport }) =>
  withVaultKey(input, async (common) => {
    const vault = await openCommunityMediaVault({
      ...common,
      keyRef: MEDIA_KEY.ref,
      keyGeneration: MEDIA_KEY.generation,
      send: input.send,
    });
    const saved = await vault.checkAndSave({
      requestId: randomBytes(16).toString("hex"),
      token: "fixture-" + randomBytes(16).toString("hex"),
      baseGeneration: null,
    });
    assert.equal(saved.state, "saved");
    vault.dispose();
  });

interface VaultOwner {
  configuration: Web2HostAgentConfig;
  serviceControlDirectory: string;
  stateRoot: string;
}
async function withVaultKey(
  input: VaultOwner,
  save: (common: {
    stateRoot: string;
    lease: OperationLease;
    channel: Awaited<ReturnType<typeof createManagedKeyClient>>;
    installationId: string;
  }) => Promise<void>,
) {
  const { installationId, keyAuthenticationFile, socket } = input.configuration;
  const control = await acquireWeb2ServiceControl(
    input.serviceControlDirectory,
    installationId,
  );
  try {
    const channel = await createManagedKeyClient({
      socket,
      installationId,
      authenticationKey: await readFile(keyAuthenticationFile),
      lease: control.lease,
    });
    try {
      await save({
        stateRoot: input.stateRoot,
        lease: control.lease,
        channel,
        installationId,
      });
    } finally {
      channel.dispose();
    }
  } finally {
    await control.closeControl();
  }
}
