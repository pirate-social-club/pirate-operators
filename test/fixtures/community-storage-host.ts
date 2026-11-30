import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, generateKeyPairSync } from "node:crypto";

export async function communityStorageHost(installationId: string) {
  const root = await mkdtemp(join(tmpdir(), "pirate-pin-exec-"));

  for (const name of ["operation", "keys", "agent", "vault", "pins"])
    await mkdir(join(root, name), { mode: 0o700 });
  const { processIdentity, acquireOperation } = await import(
    "../../deploy/linux/backend-state.ts"
  );
  const frame = await processIdentity(process.pid);
  assert(frame);

  const lease = await acquireOperation(
    join(root, "operation"),
    "pin-executor-test",
    installationId,
    { purpose: "integration" },
    frame.pidNamespace,
  );
  const pair = generateKeyPairSync("ed25519");
  await writeFile(
    join(root, "keys", "issuer.der"),
    pair.privateKey.export({ format: "der", type: "pkcs8" }),
    { mode: 0o600 },
  );
  const master = randomBytes(32);
  await writeFile(join(root, "keys", "master"), master, { mode: 0o600 });
  const { startManagedKeyAgent, createManagedKeyClient } = await import(
    "../../deploy/linux/managed-key-channel.ts"
  );
  const authenticationKey = randomBytes(32);
  const agent = await startManagedKeyAgent({
    socket: join(root, "agent", "key.sock"),
    directory: join(root, "agent"),
    installationId,
    authenticationKey,
    lease,
    keys: [
      {
        ref: "community-media",
        generation: 1,
        path: join(root, "keys", "master"),
        bytes: 32,
      },
    ],
    signingKeyFile: join(root, "keys", "issuer.der"),
    trust: {
      keyId: "pin-executor-test-issuer",
      spki: pair.publicKey
        .export({ format: "der", type: "spki" })
        .toString("base64"),
    },
    permittedProfileDigests: new Set<string>(),
    capturedRoots: [],
  });
  const channel = await createManagedKeyClient({
    socket: join(root, "agent", "key.sock"),
    installationId,
    authenticationKey,
    lease,
  });
  return {
    root,
    channel,
    lease,
    async close() {
      channel.dispose();
      await agent.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
