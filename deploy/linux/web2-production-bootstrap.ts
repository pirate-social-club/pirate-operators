/** Production Web2 bootstrap composition. Dynamic issuer signatures stay inside
 * the already installed managed key agent; absent admission fails closed. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createPublicClient, http } from "viem";
import { canonical } from "../../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../../packages/community/hosted-enrollment.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { web2PublishingActivationBody, web2PublishingActivationBodyFor } from "../../packages/community/web2-publishing-activation.ts";
import { createWeb2DnsSetup } from "../../apps/community-wizard/server/web2-dns-setup.ts";
import { createWeb2WizardRuntime } from "../../apps/community-wizard/server/web2-runtime.ts";
import { createWeb2PublishingSetup } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import type { Web2SetupInputs } from "../../apps/community-wizard/server/web2-setup.ts";
import { readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { privateFile } from "./backend-state.ts";
import { acquireWeb2ServiceControl } from "./web2-service-lease.ts";
import { createManagedKeyClient } from "./managed-key-channel.ts";
import { createWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { openCommunityMediaVault } from "./community-media-bootstrap.ts";
import { authenticateWeb2InstallEnrollment, type Web2InstallPlan } from "./web2-profile-authority.ts";
import type { ManagedOwnerGrantPort, Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import type { Web2BootstrapInputs } from "./web2-service.ts";
import type { createWeb2PublisherProofSigner } from "./web2-publisher-proof.ts";

type KeyClient = Awaited<ReturnType<typeof createManagedKeyClient>>;
interface Configuration {
  schema: "pirate.production-web2-bootstrap/1";
  installationId: string;
  controlDirectory: string;
  bootstrap: Web2BootstrapInputs["binding"]["bootstrap"];
  trust: Web2BootstrapInputs["binding"]["trust"];
  bindingPolicy: Web2BootstrapInputs["binding"]["policy"];
  keyAuthenticationFile: string;
  keyAgent: { socket: string };
  managedInputsFile: string;
  managedInputsTrust: TrustAnchor;
  rpcTransportUrl: string;
  signingOrigin: string;
  wizardDirectory: string;
  media: { keyRef: string; keyGeneration: number };
  dns: { serverIpv4: string };
  canonicalIngress: { port: number; caFile: string };
  dynamicRecordSchemas?: string[];
  localProof?: {
    schema: "pirate.web2-local-loopback-proof/1";
    routes: Array<{ origin: string; upstream: string }>;
  };
  wizard: Pick<Web2SetupInputs, "notice" | "deployment" | "configuration"> & { policy: unknown };
}

export interface ProductionCommunityPinHost {
  installationId: string;
  currentAttachment(): Promise<Web2PublishingAttachment>;
  managedGrant: Pick<ManagedOwnerGrantPort, "reconcile">;
  publisher: ReturnType<typeof createWeb2PublisherProofSigner>;
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), "production_web2_configuration_keys_changed");
}
function loopbackTransport(routes: Array<{ origin: string; upstream: string }> | undefined) {
  if (!routes) return undefined;
  const table = new Map(routes.map((row) => {
    const origin = new URL(row.origin), upstream = new URL(row.upstream);
    assert(["https:", "http:"].includes(origin.protocol) && upstream.protocol === "http:" &&
      upstream.hostname === "127.0.0.1" && upstream.port && !upstream.username && !upstream.password,
      "production_loopback_proof_route_invalid");
    return [origin.origin, upstream] as const;
  }));
  return async (request: Request) => {
    const url = new URL(request.url), upstream = table.get(url.origin);
    assert(upstream, "production_loopback_proof_route_unadmitted");
    const target = new URL(url.pathname + url.search, upstream);
    return fetch(new Request(target, request), { redirect: "manual" });
  };
}

export async function createProductionWeb2BootstrapInputs(configurationFile: string): Promise<Web2BootstrapInputs> {
  const cfg = await readPrivateJSON<Configuration>(configurationFile, 16 * 1024 ** 2);
  exactKeys(cfg as unknown as Record<string, unknown>, ["schema", "installationId", "controlDirectory", "bootstrap", "trust", "bindingPolicy",
    "keyAuthenticationFile", "keyAgent", "managedInputsFile", "managedInputsTrust", "rpcTransportUrl", "signingOrigin", "wizardDirectory",
    "media", "dns", "canonicalIngress", "dynamicRecordSchemas", "localProof", "wizard"].filter((key) => key !== "dynamicRecordSchemas" && key !== "localProof" || Object.hasOwn(cfg, key)));
  assert(cfg.schema === "pirate.production-web2-bootstrap/1");
  assert(!/fixtureIssuerKey|issuerPrivateKey|privateKey/i.test(JSON.stringify(cfg)), "production_issuer_private_key_refused");
  assert(cfg.keyAgent.socket.startsWith("/") && cfg.managedInputsFile.startsWith("/") && cfg.keyAuthenticationFile.startsWith("/"));
  assert(cfg.bindingPolicy.body.installationId === cfg.installationId && cfg.bindingPolicy.body.graph.installationId === cfg.installationId,
    "production_host_installation_changed");
  const policy = parsePolicyDocument(cfg.wizard.policy);
  assert(policy.deployment.chainId === 6343, "production_wrong_application_chain");
  const control = await acquireWeb2ServiceControl(cfg.controlDirectory, cfg.installationId), lease = control.lease;
  let authFile: Awaited<ReturnType<typeof privateFile>> | undefined, authentication: Buffer | undefined;
  let key: KeyClient | undefined, pinHostServer: ReturnType<typeof createServer> | undefined, closed = false, closing: Promise<void> | undefined;
  async function closeOwned() {
    if (closed) return;
    closing ??= (async () => {
      const failures: unknown[] = [];
      authentication?.fill(0); authentication = undefined;
      if (authFile) try { await authFile.close(); authFile = undefined; } catch (error) { failures.push(error); }
      if (pinHostServer?.listening) try { await new Promise<void>((resolve, reject) => pinHostServer!.close((error) => error ? reject(error) : resolve())); } catch (error) { failures.push(error); }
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
    key = await createManagedKeyClient({ socket: cfg.keyAgent.socket, installationId: cfg.installationId, authenticationKey: authentication, lease });
    authentication.fill(0); authentication = undefined;
    await authFile.close(); authFile = undefined;
    const channel = key;
    const admittedSchemas = new Set(cfg.dynamicRecordSchemas ?? []);
    const missingSigner = () => { throw new Error("web2_dynamic_record_signer_unavailable"); };
    const signDynamic = async <T extends { schema?: string; generation?: number }>(body: T): Promise<SignedRecord<T>> => {
      assert(typeof body.schema === "string" && admittedSchemas.has(body.schema), "web2_dynamic_record_signer_unavailable");
      const generation = typeof body.generation === "number" ? body.generation : 1;
      const signed = await channel.signWeb2Record(structuredClone(body), generation) as SignedRecord<T>;
      assert.equal(canonical(verifyRecord(signed, cfg.trust)), canonical(body), "web2_dynamic_record_signer_changed_body");
      return signed;
    };
    const managedTransport = loopbackTransport(cfg.localProof?.routes);
    const managedRecord = async () => readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(cfg.managedInputsFile, 16 * 1024 ** 2);
    const initialManagedRecord = await managedRecord();
    const managed = await createWeb2ManagedServiceInputs({ record: initialManagedRecord, trust: cfg.managedInputsTrust, key: channel, lease,
      now: () => Math.floor(Date.now() / 1000), currentInstalled: managedRecord,
      ...(managedTransport ? { transport: managedTransport } : {}) });
    const installedInputs = verifyRecord(initialManagedRecord, cfg.managedInputsTrust),
      managedRegistration = verifyRecord(installedInputs.registration, installedInputs.serviceTrust);
    const client = createPublicClient({ transport: http(cfg.rpcTransportUrl, { retryCount: 0 }), cacheTime: 0 });
    const chain = { client, send: (request: Request) => fetch(request, { redirect: "manual" }),
      now: () => BigInt(Math.floor(Date.now() / 1000)), maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
      deployment: policyDocument(policy).deployment, registrar: policy.registrar, registrarRevision: BigInt(policy.registrarRevision) };
    const activationFile = join(dirname(cfg.bindingPolicy.body.currentAdmissionFile), "web2-publishing-activation.json");
    async function writeActivation(attachment: Web2PublishingAttachment) {
      const originalPath = join(cfg.bindingPolicy.body.graph.stateRoots.configuration, "web2-original.json"),
        originalRecord = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(originalPath),
        plan = verifyRecord(originalRecord, cfg.trust),
        body = web2PublishingActivationBodyFor({ plan, attachment }),
        signed = await signDynamic(body), bytes = canonical(signed) + "\n";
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
      const originalRecord = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(join(cfg.bindingPolicy.body.graph.stateRoots.configuration, "web2-original.json")),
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
    const pinHostSocket = join(cfg.controlDirectory, "community-pin-host.sock");
    await unlink(pinHostSocket).catch((error) => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    pinHostServer = createServer((request, response) => void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const finish = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify(value));
      };
      try {
        assert.equal(request.method, "POST");
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        assert.equal(body.installationId, cfg.installationId);
        if (request.url === "/v1/community-pin-host/current-attachment") return finish(200, { attachment: await currentAttachment() });
        if (request.url === "/v1/community-pin-host/reconcile") return finish(200, { observation: await managed.managedGrant.reconcile(body.selectionDigest) });
        if (request.url === "/v1/community-pin-host/publisher-selected") return finish(200, { selected: await managed.publisher.selected() });
        return finish(404, { error: "not_found" });
      } catch (error) {
        return finish(error instanceof Error && error.message === "web2_publishing_registration_required" ? 409 : 503,
          { error: error instanceof Error ? error.message : "community_pin_host_unavailable" });
      }
    })().catch(() => { if (!response.headersSent) response.writeHead(503).end(); else response.destroy(); }));
    await new Promise<void>((resolve, reject) => { pinHostServer!.once("error", reject); pinHostServer!.listen(pinHostSocket, () => resolve()); });
    return {
      communityStorage: { channel, keyRef: cfg.media.keyRef, keyGeneration: cfg.media.keyGeneration,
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
        signRelease: signDynamic, signApplicationRelease: signDynamic, signAdmission: signDynamic, signProfile: signDynamic },
      async createWizard(input) {
        const dns = await createWeb2DnsSetup({ directory: join(input.directory, "dns-journal"), serverIpv4: cfg.dns.serverIpv4 });
        const mediaStorage = input.mediaStorage ?? await openCommunityMediaVault({ stateRoot: input.directory, lease, channel,
          keyRef: cfg.media.keyRef, keyGeneration: cfg.media.keyGeneration, installationId: cfg.installationId });
        return createWeb2WizardRuntime({ ...cfg.wizard, policy, ...input, mediaStorage, dns, hostInstallationId: cfg.installationId,
          custody: { assertHeld: () => lease.assertHeld() }, publisherProof: managed.publisher, signingOrigin: cfg.signingOrigin, publishing,
          pinConfiguration: async (pin) => {
            await mediaStorage.useToken(async (token) => {
              const { addPin } = await import("../../packages/community/ipfs.ts");
              await addPin({ uri: pin.uri, sha256: pin.sha256, byteLength: pin.bytes.length, mediaType: "application/json" }, pin.bytes, token,
                async () => {}, managedTransport ?? undefined);
            });
          } });
      },
      closeControl: closeOwned,
      communityPinHost: { installationId: cfg.installationId, currentAttachment, managedGrant: managed.managedGrant, publisher: managed.publisher },
    } as Web2BootstrapInputs & { communityPinHost: ProductionCommunityPinHost };
  } catch (error) {
    try { await closeOwned(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "production_web2_backend_initialization_and_cleanup_failed", { cause: error }); }
    throw error;
  }
}

assert(process.argv[2]?.startsWith("/"), "installed_web2_service_configuration_required");
export async function createWeb2BootstrapInputs(): Promise<Web2BootstrapInputs> {
  return createProductionWeb2BootstrapInputs(join(dirname(process.argv[2]!), "service-secrets/backend.json"));
}
