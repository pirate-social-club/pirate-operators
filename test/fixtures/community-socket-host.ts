/** One foreground host in its own process: the real dead-lease reclaim, then the
 * real socket owners in the order web2-service.ts opens them. Offline. The Dance
 * listener is opened directly because its supervisor needs pinned ffmpeg. */
import { generateKeyPairSync } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openInstalledCommunityStorage } from "../../deploy/linux/community-release-bootstrap.ts";
import { openInstalledCommunitySpeech } from "../../deploy/linux/community-speech-bootstrap.ts";
import { openInstalledCommunityTelegram } from "../../deploy/linux/community-telegram-bootstrap.ts";
import { listenCommunityDanceRenderer } from "../../deploy/linux/community-dance-renderer-socket.ts";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";

const root = process.argv[2]!;
const installationId = "socket-restart-fixture";
for (const name of ["control", "state", "objects"])
  await mkdir(join(root, name), { mode: 0o700, recursive: true });

const control = await acquireWeb2ServiceControl(join(root, "control"), installationId, {
  ownerKind: "web2-upgrade-cli",
  reclaimDeadOwnerKind: "web2-upgrade-cli",
});
const keys = generateKeyPairSync("ed25519");
const trust = {
  keyId: "socket-restart-fixture",
  spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
};
const readbackKeyFile = join(root, "readback.key");
const policy = signRecord(
  {
    installationId,
    origin: "https://fixture.test",
    target: { stateRoot: join(root, "state") },
    graph: { readbackKeyFile, stateRoots: { objects: join(root, "objects") } },
    telegram: {
      schema: "pirate.web2-telegram-policy/1",
      enabled: true,
      mode: "wizard-managed",
      stateRoot: join(root, "state"),
    },
  },
  trust,
  keys.privateKey.export({ format: "der", type: "pkcs8" }),
);
const binding = { policy, trust, lease: control.lease } as never;
const vault = {
  channel: {},
  keyRef: "fixture",
  keyGeneration: 1,
  send: async () => {
    throw new Error("offline_fixture");
  },
};
const state = join(root, "state");
const storage = await openInstalledCommunityStorage(state, binding, {
  ...vault,
  publisherKey: { reference: "fixture", generation: 1 },
} as never);
const speech = await openInstalledCommunitySpeech(state, binding, vault as never);
const telegram = await openInstalledCommunityTelegram(state, binding);
const dance = await listenCommunityDanceRenderer(
  readbackKeyFile,
  async () => new Response("ok"),
);
process.once("SIGTERM", () => {
  void (async () => {
    await dance.close();
    await telegram.close();
    await speech.close();
    await storage.close();
    await control.closeControl();
    process.exit(0);
  })();
});
process.stdout.write("ready\n");
