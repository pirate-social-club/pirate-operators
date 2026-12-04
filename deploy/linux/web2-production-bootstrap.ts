/** Production Web2 bootstrap composition. Dynamic issuer signatures stay inside
 * the already installed managed key agent; absent admission fails closed. */
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createPublicClient, http } from "viem";
import { canonical } from "../../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../../packages/community/hosted-enrollment.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { web2PublishingActivationBody, web2PublishingActivationBodyFor } from "../../packages/community/web2-publishing-activation.ts";
import type { IpfsTransport } from "../../packages/community/ipfs.ts";
import { createWeb2DnsSetup, type DnsResolver } from "../../apps/community-wizard/server/web2-dns-setup.ts";
import { createWeb2EnsSetup } from "../../apps/community-wizard/server/web2-ens-setup.ts";
import { createWeb2WizardRuntime } from "../../apps/community-wizard/server/web2-runtime.ts";
import { createWeb2PublishingSetup } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import type { Web2SetupInputs } from "../../apps/community-wizard/server/web2-setup.ts";
import { readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { privateDirectory, privateFile } from "./backend-state.ts";
import { acquireWeb2ServiceControl } from "./web2-service-lease.ts";
import { createManagedKeyClient, type Web2SigningPurpose } from "./managed-key-channel.ts";
import { createWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { openCommunityMediaVault } from "./community-media-bootstrap.ts";
import { openWeb2ConfigurationPins } from "./web2-configuration-pins.ts";
import { authenticateWeb2InstallEnrollment, type Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import type { Web2BootstrapInputs } from "./web2-service.ts";

type KeyClient = Awaited<ReturnType<typeof createManagedKeyClient>>;
interface Configuration {
  schema: "pirate.production-web2-bootstrap/1";
  installationId: string;
  controlDirectory: string;
  bootstrap: Web2BootstrapInputs["binding"]["bootstrap"];
  trust: Web2BootstrapInputs["binding"]["trust"];
  bindingPolicy: Web2BootstrapInputs["binding"]["policy"];
  keyAuthenticationFile: string;
  keyAgent: { socket: string; web2SigningDirectory: string };
  managedInputsFile: string;
  managedInputsTrust: TrustAnchor;
  rpcTransportUrl: string;
  signingOrigin: string;
  wizardDirectory: string;
  media: { keyRef: string; keyGeneration: number };
  dns: { serverIpv4: string };
  ens?: { assignment: unknown };
  canonicalIngress: { port: number; caFile: string };
  wizard: Pick<Web2SetupInputs, "notice" | "deployment" | "configuration"> & { policy: unknown };
}

/** Disposable in-process test seam only. The installed factory never receives
 * it: production routing, DNS and provider egress remain the default network. */
export interface Web2ProductionProofSeam {
  managedTransport?: IpfsTransport;
  hostedTransport?: typeof fetch;
  contentTransport?: IpfsTransport;
  pinTransport?: IpfsTransport;
  dnsResolver?: DnsResolver;
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), "production_web2_configuration_keys_changed");
}

export async function createProductionWeb2BootstrapInputs(
  configurationFile: string,
  proofSeam: Web2ProductionProofSeam = {},
): Promise<Web2BootstrapInputs> {
  const cfg = await readPrivateJSON<Configuration>(configurationFile, 16 * 1024 ** 2);
  const configurationKeys = ["schema", "installationId", "controlDirectory", "bootstrap", "trust", "bindingPolicy",
    "keyAuthenticationFile", "keyAgent", "managedInputsFile", "managedInputsTrust", "rpcTransportUrl", "signingOrigin", "wizardDirectory",
    "media", "dns", "canonicalIngress", "wizard"];
  exactKeys(cfg as unknown as Record<string, unknown>, cfg.ens === undefined ? configurationKeys : [...configurationKeys, "ens"]);
  if (cfg.ens !== undefined)
    exactKeys(cfg.ens as unknown as Record<string, unknown>, ["assignment"]);
  assert(cfg.schema === "pirate.production-web2-bootstrap/1");
  assert(!/fixtureIssuerKey|issuerPrivateKey|privateKey/i.test(JSON.stringify(cfg)), "production_issuer_private_key_refused");
  exactKeys(cfg.keyAgent as unknown as Record<string, unknown>, ["socket", "web2SigningDirectory"]);
  assert(cfg.keyAgent.socket.startsWith("/") && cfg.keyAgent.web2SigningDirectory.startsWith("/") &&
    cfg.managedInputsFile.startsWith("/") && cfg.keyAuthenticationFile.startsWith("/"));
  const bootstrapBody = verifyRecord(cfg.bootstrap, cfg.trust),
    bindingPolicy = verifyRecord(cfg.bindingPolicy, cfg.trust);
  assert(bootstrapBody.schema === "pirate.linux-web2-bootstrap-release/1" &&
    bindingPolicy.schema === "pirate.web2-runtime-binding-policy/1" &&
    bindingPolicy.bootstrapArtifactDigest === bootstrapBody.artifactDigest &&
    bindingPolicy.bootstrapSourceDigest === bootstrapBody.sourceDigest &&
    bindingPolicy.installationId === cfg.installationId &&
    bindingPolicy.graph.installationId === cfg.installationId,
    "production_install_binding_changed");
  const policy = parsePolicyDocument(cfg.wizard.policy);
  assert(policy.deployment.chainId === 6343, "production_wrong_application_chain");
  const control = await acquireWeb2ServiceControl(cfg.controlDirectory, cfg.installationId), lease = control.lease;
  let authFile: Awaited<ReturnType<typeof privateFile>> | undefined, authentication: Buffer | undefined;
  let key: KeyClient | undefined, closed = false, closing: Promise<void> | undefined;
  const closeCallbacks: Array<() => Promise<void>> = [];
  async function closeOwned() {
    if (closed) return;
    closing ??= (async () => {
      const failures: unknown[] = [];
      authentication?.fill(0); authentication = undefined;
      for (const close of closeCallbacks.splice(0))
        try { await close(); } catch (error) { failures.push(error); }
      if (authFile) try { await authFile.close(); authFile = undefined; } catch (error) { failures.push(error); }
      if (key) try { key.dispose(); key = undefined; } catch (error) { failures.push(error); }
      try { await control.closeControl(); } catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, "production_web2_backend_cleanup_failed");
      closed = true;
    })().finally(() => { closing = undefined; });
    await closing;
  }
  try {
    authFile = await privateFile(cfg.keyAuthenticationFile, 32);
    authentication = await authFile.readFile(); assert.equal(authentication.length, 32);
    key = await createManagedKeyClient({ socket: cfg.keyAgent.socket, installationId: cfg.installationId, authenticationKey: authentication,
      lease, web2SigningDirectory: cfg.keyAgent.web2SigningDirectory });
    authentication.fill(0); authentication = undefined;
    await authFile.close(); authFile = undefined;
    const channel = key;
    const signDynamic = async <T>(purpose: Web2SigningPurpose, body: T, generation: number): Promise<SignedRecord<T>> => {
      const signed = await channel.signWeb2Record({ purpose, body: structuredClone(body), generation }) as SignedRecord<T>;
      assert.equal(canonical(verifyRecord(signed, cfg.trust)), canonical(body), "web2_dynamic_record_signer_changed_body");
      return signed;
    };
    const managedRecord = async () => readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(cfg.managedInputsFile, 16 * 1024 ** 2);
    const initialManagedRecord = await managedRecord();
    const managed = await createWeb2ManagedServiceInputs({ record: initialManagedRecord, trust: cfg.managedInputsTrust, key: channel, lease,
      now: () => Math.floor(Date.now() / 1000), currentInstalled: managedRecord,
      ...(proofSeam.managedTransport ? { transport: proofSeam.managedTransport } : {}) });
    const installedInputs = verifyRecord(initialManagedRecord, cfg.managedInputsTrust),
      managedRegistration = verifyRecord(installedInputs.registration, installedInputs.serviceTrust);
    const client = createPublicClient({ transport: http(cfg.rpcTransportUrl, { retryCount: 0 }), cacheTime: 0 });
    const chain = { client, send: proofSeam.contentTransport ?? ((request: Request) => fetch(request, { redirect: "manual" })),
      now: () => BigInt(Math.floor(Date.now() / 1000)), maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
      deployment: policyDocument(policy).deployment, registrar: policy.registrar, registrarRevision: BigInt(policy.registrarRevision) };
    const activationFile = join(dirname(cfg.bindingPolicy.body.currentAdmissionFile), "web2-publishing-activation.json");
    const originalPath = () => join(cfg.bindingPolicy.body.bindingDirectory, "web2-original.json");
    async function writeActivation(attachment: Web2PublishingAttachment) {
      const originalRecord = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath()),
        plan = verifyRecord(originalRecord, cfg.trust),
        body = web2PublishingActivationBodyFor({ plan, attachment }),
        signed = await signDynamic("publishing-activation", body, body.generation), bytes = canonical(signed) + "\n";
      let current = "";
      try { current = await readFile(activationFile, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (current) { assert.equal(current, bytes, "web2 publishing activation changed"); return; }
      const temporary = activationFile + ".tmp-" + process.pid;
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      await rename(temporary, activationFile);
    }
    const activate = async (attachment: Web2PublishingAttachment, draft: LinuxWeb2Draft) => {
      linuxWeb2DraftFrom(draft); await writeActivation(attachment);
    };
    const publishing = { chain, grants: managed.managedGrant, activate };
    const publishingReader = await createWeb2PublishingSetup(cfg.wizardDirectory, {
      hostInstallationId: cfg.installationId, publisher: managed.publisher,
      publishing: { chain, grants: managed.managedGrant }, now: () => Math.floor(Date.now() / 1000),
    });
    const currentAttachment = async () => {
      const originalRecord = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath()),
        plan = verifyRecord(originalRecord, cfg.trust), originalDraft = linuxWeb2DraftFrom(plan.draft),
        wizard = await readPrivateJSON<Record<string, unknown>>(join(cfg.wizardDirectory, "web2-wizard-original.json"));
      assert(wizard.installDraft && typeof wizard.installDraft === "object" && wizard.enrollment && typeof wizard.enrollment === "object",
        "web2_publishing_registration_required");
      const postReceipt = linuxWeb2DraftFrom({ ...(wizard.installDraft as Record<string, unknown>), enrollment: wizard.enrollment });
      assert.equal(canonical({ ...postReceipt, enrollment: originalDraft.enrollment }), canonical(originalDraft), "web2_post_receipt_draft_changed");
      const registration = postReceipt.enrollment.operations.find((op) => op.kind === "registration");
      assert(registration?.state === "consumed" && registration.transactionHash && registration.receipt !== null, "web2_publishing_registration_required");
      const authority = await authenticateWeb2InstallEnrollment(chain, postReceipt);
      assert.equal(authority.schema, "pirate.linux-web2-enrollment-evidence/1", "web2_publishing_registration_required");
      const activationRecord = await readPrivateJSON<SignedRecord<unknown>>(activationFile),
        activation = web2PublishingActivationBody(verifyRecord(activationRecord, cfg.trust), plan),
        attachment = await publishingReader.attachment(postReceipt);
      assert.equal(activation.attachmentDigest, attachment.digest, "web2_publishing_activation_attachment_changed");
      assert.equal(canonical(activation.attachment), canonical(attachment), "web2_publishing_activation_attachment_changed");
      assert.equal(activation.installationId === cfg.installationId && activation.generation === plan.generation, true,
        "web2_publishing_activation_generation_changed");
      return attachment;
    };
    return {
      communityStorage: { channel, keyRef: cfg.media.keyRef, keyGeneration: cfg.media.keyGeneration,
        ...(proofSeam.pinTransport ? { send: proofSeam.pinTransport } : {}),
        registeredAttachment: currentAttachment,
        canonicalTransport: async (request: Request) => {
          const url = new URL(request.url), ingress = cfg.canonicalIngress;
          assert.equal(url.origin, cfg.bindingPolicy.body.origin);
          assert.equal(url.pathname, "/api/internal/community-pin-source");
          assert.equal(request.method, "POST");
          const ca = await readFile(ingress.caFile), payload = Buffer.from(await request.arrayBuffer());
          return new Promise<Response>((resolve, reject) => {
            const call = httpsRequest({ hostname: "127.0.0.1", port: ingress.port, servername: url.hostname, ca, agent: false,
              method: request.method, path: url.pathname, headers: { ...Object.fromEntries(request.headers), host: url.host } }, (reply) => {
              const parts: Buffer[] = []; reply.on("error", reject); reply.on("data", (chunk) => parts.push(chunk));
              reply.on("end", () => { const headers = new Headers(); for (const [name, value] of Object.entries(reply.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(",") : value);
                resolve(new Response(new Uint8Array(Buffer.concat(parts)), { status: reply.statusCode!, headers })); });
            });
            call.setTimeout(30000, () => call.destroy(Error("canonical_readback_timeout"))); call.on("error", reject); call.end(payload);
          });
        },
        publisherKey: { reference: managedRegistration.custody.keyReference, generation: managedRegistration.custody.generation } },
      binding: { bootstrap: cfg.bootstrap, trust: cfg.trust, policy: cfg.bindingPolicy, lease, now: Date.now, chain,
        publishing: { directory: cfg.wizardDirectory, grants: managed.managedGrant, publisher: managed.publisher },
        signRelease: (body) => signDynamic("full-release", body, cfg.bindingPolicy.body.generation),
        signApplicationRelease: (body) => signDynamic("application-release", body, cfg.bindingPolicy.body.generation),
        signAdmission: (body) => signDynamic("host-admission", body, body.generation),
        signProfile: (body, generation) => signDynamic("install-plan", body, generation) },
      async createWizard(input) {
        await privateDirectory(input.directory);
        const dnsDirectory = join(input.directory, "dns-journal");
        await mkdir(dnsDirectory, { recursive: true, mode: 0o700 });
        await privateDirectory(dnsDirectory);
        const dns = await createWeb2DnsSetup({ directory: dnsDirectory, serverIpv4: cfg.dns.serverIpv4,
          ...(proofSeam.dnsResolver ? { resolver: proofSeam.dnsResolver } : {}) });
        let ens;
        if (cfg.ens) {
          const ensDirectory = join(input.directory, "ens-journal");
          await mkdir(ensDirectory, { recursive: true, mode: 0o700 });
          await privateDirectory(ensDirectory);
          ens = await createWeb2EnsSetup({
            directory: ensDirectory,
            receipt: cfg.ens.assignment,
            trust: cfg.trust,
            hostInstallationId: cfg.installationId,
            assignedOrigin: cfg.bindingPolicy.body.origin,
          });
        }
        const mediaStorage = input.mediaStorage ?? await openCommunityMediaVault({ stateRoot: input.directory, lease, channel,
          keyRef: cfg.media.keyRef, keyGeneration: cfg.media.keyGeneration, installationId: cfg.installationId,
          ...(proofSeam.pinTransport ? { send: proofSeam.pinTransport } : {}) });
        let pins: Awaited<ReturnType<typeof openWeb2ConfigurationPins>> | undefined;
        const runtime = await createWeb2WizardRuntime({ ...cfg.wizard, policy, ...input, mediaStorage, dns, ...(ens ? { ens } : {}), hostInstallationId: cfg.installationId,
          custody: { assertHeld: () => lease.assertHeld() }, publisherProof: managed.publisher, signingOrigin: cfg.signingOrigin, publishing,
          ...(proofSeam.hostedTransport ? { transport: proofSeam.hostedTransport } : {}),
          pinConfiguration: async (pin) => {
            if (!pins) {
              pins = await openWeb2ConfigurationPins({ stateRoot: input.directory, vault: mediaStorage, lease,
                installationId: cfg.installationId, ...(proofSeam.pinTransport ? { send: proofSeam.pinTransport } : {}) });
              const owned = pins;
              closeCallbacks.push(() => owned.close());
            }
            await pins.pin(pin);
          } });
        const closeRuntime = runtime.close.bind(runtime);
        runtime.close = async () => {
          const failures: unknown[] = [];
          try { await closeRuntime(); } catch (error) { failures.push(error); }
          if (failures.length) throw new AggregateError(failures, "production_web2_wizard_cleanup_failed");
        };
        return runtime;
      },
      closeControl: closeOwned,
    };
  } catch (error) {
    try { await closeOwned(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "production_web2_backend_initialization_and_cleanup_failed", { cause: error }); }
    throw error;
  }
}

export async function createWeb2BootstrapInputs(): Promise<Web2BootstrapInputs> {
  assert(process.argv[2]?.startsWith("/"), "installed_web2_service_configuration_required");
  return createProductionWeb2BootstrapInputs(join(dirname(process.argv[2]!), "service-secrets/backend.json"));
}
