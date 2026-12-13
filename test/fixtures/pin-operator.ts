import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import type { Web2PublishingAttachment } from "../../deploy/linux/web2-operator-inputs.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import type { openCommunityMediaVault } from "../../deploy/linux/community-media-bootstrap.ts";
import { reconcileInstalledPin } from "../../deploy/linux/web2-reconcile-pin.ts";

export async function operatorCheck(
  root: string,
  host: Pick<
    Parameters<typeof openCommunityMediaVault>[0],
    "lease" | "channel" | "send"
  >,
  installationId: string,
  draft: { configuration: { app: { origin: string } }; deployment: unknown },
  attachment: Web2PublishingAttachment,
  postId: string,
) {
  const keys = generateKeyPairSync("ed25519");
  const trust = {
    keyId: "pin-operator-test",
    spki: keys.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64"),
  };
  const sign = <T>(body: T) =>
    signRecord(
      body,
      trust,
      keys.privateKey.export({ type: "pkcs8", format: "der" }),
    );
  const save = async (file: string, body: unknown) => {
    const path = join(root, file);
    await writeFile(path, JSON.stringify(body), { mode: 0o600 });
    return path;
  };
  const origin = draft.configuration.app.origin;
  const policy = sign({
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    origin,
    bindingDirectory: root,
    currentAdmissionFile: join(root, "admission"),
    hostFingerprint: "fixture-host",
    graph: { durableScope: "fixture-state" },
  } as Web2RuntimeBindingPolicy);
  await save(
    "web2-original.json",
    sign({
      schema: "pirate.linux-web2-install-plan/1",
      installationId,
      draft: { ...draft, origin },
      hostFingerprint: "fixture-host",
      durableScope: "fixture-state",
      publishingAttachmentDigest: attachment.digest,
    }),
  );
  await save("web2-binding-intent.json", { publishingAttachment: attachment });
  return async (id = postId) =>
    reconcileInstalledPin(
      root,
      {
        policy,
        trust,
        lease: host.lease,
      },
      {
        channel: host.channel,
        send: host.send,
        keyRef: "community-media",
        keyGeneration: 1,
      },
      await save("target.json", { postId: id, role: "video" }),
    );
}
