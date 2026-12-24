/** The operator's delivery of the publishing inputs with the real tools, for a
 * site whose managed service is a stand-in behind the same credential. */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { keccak256, serializeTransaction, type Hex, type PublicClient } from "viem";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import type { OperationLease } from "../../deploy/linux/backend-state.ts";
import { readPrivateJSON, signRecord, type SignedRecord, type TrustAnchor } from "../../deploy/linux/installed-records.ts";
import type { createManagedKeyClient } from "../../deploy/linux/managed-key-channel.ts";
import { acceptImport, attendedCommand, firstImport, type AttendedReceiver } from "../../deploy/linux/web2-attended-import.ts";
import { createWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "../../deploy/linux/web2-managed-service-inputs.ts";
import type { ManagedOwnerGrantPort, OwnerGrantScope, Web2PublishingAttachment } from "../../deploy/linux/web2-operator-inputs.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { policyDocument, type HostedPolicy } from "../../packages/community/hosted-enrollment.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";

type Channel = Awaited<ReturnType<typeof createManagedKeyClient>>;
interface Site {
  installationId: string; trust: TrustAnchor; managedInputsFile: string; credential: string;
}

/** Stages the packet for the community that the Wizard registered, and accepts it. */
export async function deliverPublishing(site: Site & {
  issuer: Uint8Array; wizard: string; policy: HostedPolicy; client: Pick<PublicClient, "getTransaction">; lease: OperationLease; channel: Channel;
}) {
  const { installationId, trust, issuer, managedInputsFile } = site;
  const journal = JSON.parse(await readFile(join(site.wizard, "web2-wizard-original.json"), "utf8")) as Journal;
  const { attachment } = JSON.parse(await readFile(join(site.wizard, "web2-signing-sidecar.json"), "utf8")) as { attachment: Web2PublishingAttachment };
  const { selection } = attachment, draft = journal.installDraft;
  assert(draft && journal.plan && journal.installPlan);
  const sent = journal.enrollment!.operations.find((row) => row.kind === "registration" && row.state === "consumed")!.transactionHash as Hex;
  const tx = await site.client.getTransaction({ hash: sent });
  assert(tx.type === "eip1559");
  const rawTransaction = serializeTransaction({ type: "eip1559", chainId: tx.chainId, nonce: tx.nonce, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas, to: tx.to, value: tx.value, data: tx.input, accessList: tx.accessList }, { r: tx.r, s: tx.s, v: tx.v });
  assert.equal(keccak256(rawTransaction), sent);
  const custody = { keyReference: "publisher", generation: 1, installationId, publisher: selection.scope.publisher };
  const registration: ManagedPublishingRegistration = { schema: "pirate.managed-publishing-registration/1", issuerKeyId: trust.keyId,
    admissionReference: selection.admissionReference, serviceOrigin: draft.deployment.managedOrigin, scope: selection.scope, grant: selection.grant,
    deployment: draft.deployment, configurationSha256: hashJson(draft.configuration),
    registrationOriginal: { plan: journal.plan, rawTransaction, transactionHash: sent },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "service-auth", generation: 1, sha256: hashText(site.credential) },
    moderation: { budgetPeriod: "returned-site", requestCap: 8 } };
  const record = signRecord<InstalledWeb2ManagedServiceInputs>({ schema: "pirate.linux-web2-managed-service-inputs/1", installationId, serviceTrust: trust,
    registration: signRecord(registration, trust, issuer), publisherPolicy: policyDocument(site.policy),
    managedProfileHash: hashText("profile"), managedProfileGeneration: 1 }, trust, issuer);
  const packet = { commitment: hashText("install"), initialized: hashText("initialized"), record }, sealDigest = hashJson(packet);
  const receiver: AttendedReceiver = { schema: "pirate.attended-managed-import/1", installationId, inputsTrust: trust, managedInputsFile,
    credential: registration.credential, planDigest: journal.installPlan.planDigest, registrationHash: sent, sealDigest };
  const sealed = join(dirname(managedInputsFile), "..", "sealed.json");
  await mkdir(dirname(managedInputsFile), { recursive: true, mode: 0o700 });
  await writeFile(sealed, canonical(packet), { mode: 0o600 });
  await attendedCommand("stage-attended", receiver, hashJson(receiver), sealed, sealDigest);
  await acceptImport((await firstImport({ managedInputsFile, inputsTrust: trust }, installationId))!, site.lease, site.channel.attestImport);
}

/** Every call needs the credential from the key agent, as on an installed site. `service` answers only those that have it. */
export async function credentialedGrants(site: Site & { lease: OperationLease; channel: Channel; service: ManagedOwnerGrantPort }) {
  const installed = () => readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(site.managedInputsFile);
  const { managedGrant } = await createWeb2ManagedServiceInputs({ record: await installed(), trust: site.trust, key: site.channel, lease: site.lease,
    now: () => Math.floor(Date.now() / 1000), currentInstalled: installed, transport: async (request) => {
      if (request.headers.get("authorization") !== "Bearer " + site.credential) return new Response(null, { status: 401 });
      const body = await request.json() as { scope: OwnerGrantScope; selectionDigest: Hex }, { service } = site;
      const action = new URL(request.url).pathname.split("/").at(-1);
      assert(action === "prepare" || action === "attach" || action === "reconcile");
      const answer = action === "prepare" ? await service.prepare(body.scope) : await service[action](body.selectionDigest);
      return new Response(canonical(answer), { headers: { "content-type": "application/json" } });
    } });
  return managedGrant;
}
