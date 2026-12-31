/** What the managed service signed for the updater fixture's community. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { serializeTransaction, type Hex } from "viem";
import { signRecord, type SignedRecord } from "../../deploy/linux/installed-records.ts";
import type { InstalledWeb2ManagedServiceInputs } from "../../deploy/linux/web2-managed-service-inputs.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { planDocument } from "../../packages/community/hosted-enrollment.ts";
import type { Web2PublishingActivation } from "../../packages/community/web2-publishing-activation.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { siteCollectorSelection } from "../../services/linux-recognition-confirmation.ts";
import type { DualActivePostG4Gen1 } from "./web2-post-g4-activation.ts";
import { createInstalledBootEntry } from "./web2-upgrade-boot-entry.ts";
import type { createDisposableInstallationFixture } from "./web2-upgrade-installation.ts";

type Fixture = Awaited<ReturnType<typeof createDisposableInstallationFixture>>;

/** The registration's own bytes, as the managed service keeps them. */
async function sentRegistration(f: Fixture) {
  const hash = f.gen1OriginalPlanBody.draft.enrollment.operations.find(op => op.kind === "registration")!.transactionHash as Hex;
  const tx = await f.hosted.client.getTransaction({ hash });
  assert(tx.type === "eip1559");
  return { transactionHash: hash, rawTransaction: serializeTransaction({ type: "eip1559", chainId: tx.chainId, nonce: tx.nonce, gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, to: tx.to, value: tx.value, data: tx.input,
    accessList: tx.accessList }, { r: tx.r, s: tx.s, v: tx.v }) };
}

/** The managed inputs and the boot entry that the service on this server has. */
export async function collectorManagedService(f: Fixture, site: DualActivePostG4Gen1) {
  const sign = <T>(body: T) => signRecord(body, f.trust, f.signingKey);
  const activation = (JSON.parse(await readFile(join(dirname(site.priorPolicy.body.currentAdmissionFile),
    "web2-publishing-activation.json"), "utf8")) as SignedRecord<Web2PublishingActivation>).body;
  const { scope, grant, admissionReference } = activation.attachment.selection;
  const custody = { ...site.priorPolicy.body.publisherCustody!, installationId: f.installationId };
  const registration = sign<ManagedPublishingRegistration>({ schema: "pirate.managed-publishing-registration/1", issuerKeyId: f.trust.keyId,
    admissionReference, serviceOrigin: f.deployment.managedOrigin, scope, grant, deployment: f.deployment,
    configurationSha256: hashJson(f.input.config),
    registrationOriginal: { plan: planDocument(f.prepared.e.plan), ...await sentRegistration(f) },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "service-auth", generation: 1, sha256: hashText("updater fixture credential") },
    moderation: { budgetPeriod: "updater-fixture", requestCap: 8 } });
  const original = siteCollectorSelection(f.input.config);
  const slots = { original: sign(original), practice: sign({ ...original, configurationSha256: site.ppBody.configurationSha256 }) };
  const inputs = sign<InstalledWeb2ManagedServiceInputs>({ schema: "pirate.linux-web2-managed-service-inputs/1",
    installationId: f.installationId, serviceTrust: f.trust, registration, publisherPolicy: f.policyDoc, collector: slots,
    managedProfileHash: activation.managedProfileHash, managedProfileGeneration: activation.managedProfileGeneration });
  const boot = await createInstalledBootEntry({ ...f, priorPolicy: site.priorPolicy }, site.wizardDir);
  await writeFile(boot.gen1BackendConfigObj.managedInputsFile, JSON.stringify(inputs) + "\n", { mode: 0o600 });
  return { boot, serviceConfigurationFile: boot.serviceConfigPath, serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    managed: { managedTrust: f.trust, managedProfileHash: activation.managedProfileHash,
      managedProfileGeneration: activation.managedProfileGeneration, registration, slots } };
}
