import type { Hex } from "viem";
import { join } from "node:path";
import { preflightDestination, readBytes, recordBytes, remember, retain } from "../deploy/linux/web2-managed-record.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { authenticateInstalledWeb2ManagedServiceInputs, provisionWeb2ManagedServiceInputs,
  type InstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { publishingAttachment } from "../deploy/linux/web2-publishing-attachment.ts";
import type { Web2PublishingActivation } from "../packages/community/web2-publishing-activation.ts";
import { canonical, hashJson, hashText, insist } from "../packages/community/common.ts";
import { managedDigest, selectionFor, type ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { requireOwnerGrantTime } from "../packages/release/owner-grant.ts";
import type { InstallConfig } from "./managed-install.ts";

export { remember };

export async function optional<T>(path: string) {
  try { return await readPrivateJSON<T>(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
}

interface Packet {
  commitment: Hex;
  initialized: Hex;
  record: SignedRecord<InstalledWeb2ManagedServiceInputs>;
}

export async function seal(config: InstallConfig, initialized: Hex, body: InstalledWeb2ManagedServiceInputs, signer?: string) {
  const path = join(config.stateDir, "sealed.json"), commitment = hashJson(config);
  let packet = await optional<Packet>(path);
  if (!packet) {
    insist(signer, "install_seal_required", 409);
    const record = await provisionWeb2ManagedServiceInputs({
      body, trust: config.inputsTrust, keyReference: config.inputsTrust.keyId, generation: 1,
      signing: { async withSecret(_ref, _generation, action) {
        const bytes = await readBytes(signer, 4096);
        try {
          requireOwnerGrantTime(body.registration.body.grant);
          return await action(bytes);
        } finally { bytes.fill(0); }
      } },
    });
    packet = { commitment, initialized, record };
    await remember(path, packet);
  }
  const actual = authenticateInstalledWeb2ManagedServiceInputs(packet.record, config.inputsTrust, config.installationId);
  insist(packet.commitment === commitment && packet.initialized === initialized &&
    canonical(actual.body) === canonical(body), "install_seal_changed", 409);
  return hashJson(packet);
}

export interface Recipient {
  installationId: string;
  inputsTrust: TrustAnchor;
  source: string;
  credentialFile: string;
  managedInputsFile: string;
  credential: ManagedPublishingRegistration["credential"];
  stopped: boolean;
  handbackFile: string;
  handbackDigest: Hex;
}

// Host-side only. The operator supplies the reviewed stop receipt digest, the
// private transferred packet and the separately provisioned agent role file.
export async function deliver(target: Recipient, file: string, expected: Hex) {
  const packet = await readPrivateJSON<Packet>(file);
  insist(target.stopped === true && hashJson(packet) === managedDigest(expected), "install_handover_required", 409);
  const handback = await readPrivateJSON<{schema: string; installationId: string; serviceStopped: boolean;
    leaseReleased: boolean; agentStopped: boolean; evidenceDigest: Hex}>(target.handbackFile);
  insist(hashJson(handback) === managedDigest(target.handbackDigest) &&
    handback.schema === "pirate.managed-install-handback/1" && handback.installationId === target.installationId &&
    handback.serviceStopped === true && handback.leaseReleased === true && handback.agentStopped === true,
    "install_handback_changed", 409);
  managedDigest(handback.evidenceDigest);
  const { r, body } = authenticateInstalledWeb2ManagedServiceInputs(packet.record, target.inputsTrust, target.installationId);
  insist(canonical(target.credential) === canonical(r.credential) && body.managedProfileGeneration === 1 &&
    target.credentialFile !== target.managedInputsFile, "install_role_changed", 409);
  requireOwnerGrantTime(r.grant);
  const bytes = await readBytes(target.source, 512);
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    insist(/^[A-Za-z0-9_-]{32,512}(?![\s\S])/.test(raw) && hashText(raw) === r.credential.sha256, "install_role_changed", 409);
    const inputs = recordBytes(packet.record);
    await preflightDestination(target.managedInputsFile, inputs);
    await preflightDestination(target.credentialFile, bytes);
    await retain(target.credentialFile, bytes);
    await retain(target.managedInputsFile, inputs);
    return { commitment: packet.commitment, sealDigest: expected, handbackDigest: target.handbackDigest,
      recordDigest: hashJson(packet.record), credentialDigest: hashJson(r.credential) };
  } finally { bytes.fill(0); }
}

/** Waits for reads that run at the same time. No read is left running after a
 * refusal, and the first refusal in the order given is the one reported. */
export async function every<const T extends readonly unknown[]>(reads: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const settled = await Promise.allSettled(reads);
  for (const read of settled) if (read.status === "rejected") throw read.reason;
  return settled.map(read => (read as PromiseFulfilledResult<unknown>).value) as { -readonly [K in keyof T]: Awaited<T[K]> };
}

export async function observeApproval(config: InstallConfig, r: ManagedPublishingRegistration, sealDigest: Hex) {
  const file = (name: string) => join(config.stateDir, name + ".json");
  const packet = await readPrivateJSON<Packet>(file("sealed"));
  const receipt = await readPrivateJSON<Awaited<ReturnType<typeof deliver>>>(file("delivery"));
  managedDigest(receipt.handbackDigest);
  insist(receipt.commitment === hashJson(config) && receipt.sealDigest === sealDigest &&
    receipt.recordDigest === hashJson(packet.record) && receipt.credentialDigest === hashJson(r.credential),
    "install_delivery_changed", 409);
  // The installed Wizard verifies MOSS and owns the only attach dispatch.
  const activation = verifyRecord(await readPrivateJSON<SignedRecord<Web2PublishingActivation>>(
    file("web2-publishing-activation")), config.hostTrust);
  const attachment = publishingAttachment(activation.attachment);
  insist(activation.schema === "pirate.web2-publishing-activation/1" && activation.installationId === config.installationId &&
    activation.generation === 1 && activation.planId === config.planId && activation.draftDigest === config.draftDigest &&
    activation.managedProfileHash === config.profileHash && activation.managedProfileGeneration === 1 &&
    activation.attachmentDigest === attachment.digest && attachment.custodyBindingDigest === r.custody.custodyBindingDigest &&
    canonical(attachment.selection) === canonical(selectionFor(r)), "install_activation_changed", 409);
  const applied = await readPrivateJSON<{ schema: string; planId: string; planDigest: string; activationDigest: string;
    containers: { id: string; key: string; startedAt: string }[] }>(file("web2-publishing-activation-applied"));
  insist(applied.schema === "pirate.web2-publishing-activation-applied/1" && applied.planId === config.planId &&
    applied.planDigest === config.planDigest && applied.activationDigest === canonicalDigest(activation) &&
    Array.isArray(applied.containers) && applied.containers.length > 0 &&
    applied.containers.every(c => c.key && c.id && Number.isFinite(Date.parse(c.startedAt))), "install_restart_unproved", 409);
  return { sealDigest, activationDigest: applied.activationDigest, handbackDigest: receipt.handbackDigest };
}
