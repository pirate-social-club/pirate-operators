import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { AUTHORITATIVE_ANSWER, decode, encode, type Answer } from "@dnsquery/dns-packet";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse, type Request as MiniflareRequest } from "miniflare";
import type { Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { createProductionWeb2BootstrapInputs } from "../deploy/linux/web2-production-bootstrap.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { preparePin, publicGateways } from "../packages/community/ipfs.ts";
import { keccak256, serializeTransaction, type Hex } from "viem";
import { provisionWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { initializeWeb2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { authenticateWeb2InstallEnrollment, type Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { web2TargetDigest } from "../deploy/linux/web2-runtime-binding.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import type { InstalledTarget } from "../deploy/linux/local-target-controller.ts";
import type { Web2PublishingActivation } from "../packages/community/web2-publishing-activation.ts";
import { ownerGrantDigest } from "../packages/release/owner-grant.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

test("production paired setup recovers the registrar's original after a lost prepare reply", async (t) => {
  // Miniflare's optional Request.cf metadata download has no role in this local proof.
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "paired-proof-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence });
  let wizard: Awaited<ReturnType<typeof hostedWizardFixture>> | undefined;
  t.after(async () => {
    try { await wizard?.close(); } finally { await services.close(); }
  });
  const installed = await services.linuxInputs();
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const hostname = "wizard-community.example", ipv4 = "203.0.113.10";
  const socket = createSocket("udp4");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const txtName = "_pirate-challenge." + hostname;
  let txtValue = "unrelated TXT";
  const questions: string[] = [];
  socket.on("message", (wire, peer) => {
    const { id, questions: query } = decode(wire);
    const q = query?.[0];
    const answers: Answer[] = [];
    if (q) {
      questions.push(q.type + " " + q.name);
      if (q.type === "TXT" && q.name === txtName) answers.push({ ...q, type: "TXT", data: txtValue });
      if (q.type === "A" && q.name === hostname) answers.push({ ...q, type: "A", data: ipv4 });
    }
    socket.send(encode({ type: "response", flags: AUTHORITATIVE_ANSWER, id, questions: query, answers }), peer.port, peer.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  t.after(() => new Promise<void>((done) => socket.close(done)));
  resolver.setServers(["127.0.0.1:" + socket.address().port]);

  // Simulate only Filebase and its public gateway. The real registrar independently
  // retrieves the uploaded bytes via the local fixture's HTTP content gateway.
  const token = randomBytes(32).toString("hex"), added: string[] = [];
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (publicGateways.some(gateway => url.origin === gateway) && request.method === "GET") {
      assert.match(url.pathname, /^\/ipfs\/[a-z0-9]+$/);
      return fetch(services.chain.deployment.ipfsGateways[0] + url.pathname, { redirect: "error" });
    }
    assert.equal(url.origin, "https://rpc.filebase.io");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("authorization") === "Bearer " + token, true);
    if (url.pathname === "/api/v0/pin/ls")
      return Response.json({ Keys: Object.fromEntries(added.map(cid => [cid, { Type: "recursive" }])) });
    assert.equal(url.pathname, "/api/v0/add");
    const file = (await request.formData()).get("file");
    assert(file instanceof File);
    const bytes = new Uint8Array(await file.arrayBuffer()), pin = await preparePin(bytes, "application/json");
    const cid = pin.uri.slice(7);
    added.push(cid);
    services.chain.contents.set(cid, bytes);
    return Response.json({ Hash: cid });
  };

  const speechKey = "sk_fixture_production_speech_" + randomBytes(8).toString("hex");
  const speechTransport = async (request: Request) => {
    const url = new URL(request.url);
    assert.equal(url.origin, "https://api.elevenlabs.io");
    assert.equal(url.pathname, "/v1/user");
    assert.equal(request.method, "GET");
    if (request.headers.get("xi-api-key") !== speechKey)
      return new Response("refused", { status: 401 });
    return Response.json({ subscription: { tier: "starter" } });
  };
  let configPath: string | undefined;
  wizard = await hostedWizardFixture({
    observeInstallationAttempts: true,
    productionEntry: {
      hostInstallationId: installed.installationId, chain: services.chain, policy, notice: "explicit local fixture notice",
      async open({ directory, deployment, configuration, notice, transport }) {
        if (!configPath) {
          // Sign just the metadata consumed at factory startup. There is no executable
          // release, installer admission, or package signing in this setup-only proof.
          const artifactDigest = hashText("disposable bootstrap artifact reference");
          const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
          const controlDirectory = join(directory, "control");
          await mkdir(controlDirectory, { mode: 0o700 });
          configPath = join(directory, "backend.json");
          await writeFile(configPath, canonical({
            schema: "pirate.production-web2-bootstrap/1", installationId: installed.installationId, controlDirectory,
            trust: installed.trust, bootstrap: installed.provisionSigner({
              schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest,
            }),
            bindingPolicy: installed.provisionSigner({
              schema: "pirate.web2-runtime-binding-policy/1", bootstrapArtifactDigest: artifactDigest,
              bootstrapSourceDigest: sourceDigest, installationId: installed.installationId, generation: 1,
              graph: { installationId: installed.installationId }, origin: "https://" + hostname,
              currentAdmissionFile: join(directory, "admission.json"), bindingDirectory: directory,
            }),
            keyAuthenticationFile: installed.keyAuthenticationFile,
            keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: join(directory, "signing") },
            managedInputsFile: installed.installedInputsFile, managedInputsTrust: installed.trust,
            rpcTransportUrl: deployment.rpcUrl, signingOrigin: "https://signing.example", wizardDirectory: directory,
            media: { keyRef: "community-media", keyGeneration: 1 },
            speech: { keyRef: "community-speech", keyGeneration: 1 },
            dns: { serverIpv4: ipv4 },
            canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          }), { mode: 0o600, flag: "wx" });
        }
        return createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: transport, managedTransport: installed.transport, dnsResolver: resolver,
          pinTransport, contentTransport: pinTransport, speechTransport,
        });
      },
    },
  });
  const f = wizard;
  const denied = await f.raw("GET", "/api/web2/state", undefined, { pair: false });
  assert.equal(denied.status, 403);
  assert.equal((await f.raw("GET", "/api/web2/state", undefined, { host: hostname })).status, 403);
  assert.equal((await f.raw("POST", "/api/web2/dns-select", {}, { csrf: "incorrect" })).status, 403);
  const initial = await f.state();
  assert.equal(initial.phase, "empty");
  assert.equal(initial.dns?.control, "unstarted");
  assert.deepEqual(initial.serverPublisher, {
    address: services.registration.scope.publisher, custodyBindingDigest: services.registration.custody.custodyBindingDigest,
  });
  const selected = await f.send("dns-select", { name: f.communityName, hostname });
  const challenge = selected.dns?.challenge;
  assert(challenge && challenge.expiresAt > Date.now());
  assert.equal(challenge.txtName, txtName);
  assert.equal((await f.send("dns-check", {})).dns?.control, "mismatch");
  const refused = await f.prepareResponse();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "web2_dns_control_required");
  assert.equal(await f.preparationCount(), 0);
  txtValue = challenge.value;
  const verified = (await f.send("dns-check", {})).dns;
  assert.equal(verified?.control, "verified");
  assert.equal(verified.verifiedHostname, hostname);
  assert.deepEqual(verified.routingAddresses, [ipv4]);
  for (const question of ["A " + hostname, "AAAA " + hostname, "TXT " + txtName]) assert(questions.includes(question));

  const saved = await f.send("storage-save", { requestId: randomBytes(16).toString("hex"), token, baseGeneration: null });
  assert.equal(saved.mediaStorage?.state, "saved");
  const noSpeech = await f.prepareResponse();
  assert.equal(noSpeech.status, 409);
  assert.equal(noSpeech.body.code, "web2_speech_credential_required");
  assert.equal(await f.preparationCount(), 0);
  const savedSpeech = await f.send("speech-save", { requestId: randomBytes(16).toString("hex"), apiKey: speechKey, baseGeneration: null });
  assert.equal(savedSpeech.speechCredential?.state, "saved");
  assert(challenge.expiresAt > Date.now());
  f.dropPrepareReply();
  const lost = await f.prepare();
  assert.equal(lost.phase, "unknown");
  assert.equal(lost.challenge, null);
  assert(lost.selection);
  assert.equal(lost.selection.origin, "https://" + hostname);
  const durable = await f.preparationOriginal();
  assert(durable);
  const before = await readPrivateJSON<Journal>(f.journal);
  assert(before.plan);
  assert.equal(before.prepared, null);
  assert.deepEqual(before.plan, JSON.parse(durable.body).plan);
  assert.deepEqual(added, [lost.selection.configurationUri.slice(7)]);

  await f.restart();
  const reopened = await f.state();
  assert.equal(reopened.phase, "unknown");
  assert.deepEqual(reopened.dns, verified);
  assert.deepEqual(reopened.selection, lost.selection);
  assert(challenge.expiresAt > Date.now());
  const recovered = await f.send("resume-prepare", {});
  assert.equal(recovered.phase, "prepared");
  assert.deepEqual(recovered.selection, lost.selection);
  const after = await readPrivateJSON<Journal>(f.journal);
  assert.deepEqual(after.plan, before.plan);
  assert.deepEqual(after.prepared?.enrollment, JSON.parse(durable.body));
  assert.equal(after.prepared?.enrollmentId, durable.id);
  assert(recovered.challenge);
  assert.deepEqual(recovered.challenge, after.prepared.typedData);
  assert.deepEqual(await f.preparationOriginal(), durable);
  assert.equal(await f.preparationCount(), 1);
  assert.equal(added.length, 1);
  assert.equal(f.broadcasts(), 0);
  assert.equal(f.installationAttempts(), 0);

  const report = join(evidence, "paired-entry.json");
  await writeFile(report, JSON.stringify({
    scope: "Local paired setup through registrar preparation and restart", chainId: policy.deployment.chainId,
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    diffSha256: hashText(execFileSync("git", ["diff", "--no-ext-diff", "HEAD"], { encoding: "utf8" })),
    dnsQuestions: questions, verifiedHostname: verified.verifiedHostname, routingAnswers: verified.routingAddresses,
    phases: [initial.phase, lost.phase, reopened.phase, recovered.phase], selection: recovered.selection,
    enrollmentId: durable.id, requestHash: durable.request_hash, enrollmentSha256: hashText(durable.body),
    planCommitment: before.plan.commitment, prepareRows: await f.preparationCount(), pinAdds: added.length,
    setupBroadcasts: f.broadcasts(), installationAttempts: f.installationAttempts(),
  }, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(report);
});

test("paired prepare succeeds with managed record absent and late grant transport stays closed before consumption", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "paired-latebind-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence });
  let wizard: Awaited<ReturnType<typeof hostedWizardFixture>> | undefined;
  t.after(async () => {
    try { await wizard?.close(); } finally { await services.close(); }
  });
  const installed = await services.linuxInputs();
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const hostname = "wizard-latebind.example", ipv4 = "203.0.113.10";
  const socket = createSocket("udp4");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const txtName = "_pirate-challenge." + hostname;
  let txtValue = "unrelated TXT";
  socket.on("message", (wire, peer) => {
    const { id, questions: query } = decode(wire);
    const q = query?.[0];
    const answers: Answer[] = [];
    if (q) {
      if (q.type === "TXT" && q.name === txtName) answers.push({ ...q, type: "TXT", data: txtValue });
      if (q.type === "A" && q.name === hostname) answers.push({ ...q, type: "A", data: ipv4 });
    }
    socket.send(encode({ type: "response", flags: AUTHORITATIVE_ANSWER, id, questions: query, answers }), peer.port, peer.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  t.after(() => new Promise<void>((done) => socket.close(done)));
  resolver.setServers(["127.0.0.1:" + socket.address().port]);

  const token = randomBytes(32).toString("hex"), added: string[] = [];
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (publicGateways.some(gateway => url.origin === gateway) && request.method === "GET")
      return fetch(services.chain.deployment.ipfsGateways[0] + url.pathname, { redirect: "error" });
    assert.equal(url.origin, "https://rpc.filebase.io");
    if (url.pathname === "/api/v0/pin/ls")
      return Response.json({ Keys: Object.fromEntries(added.map(cid => [cid, { Type: "recursive" }])) });
    assert.equal(url.pathname, "/api/v0/add");
    const file = (await request.formData()).get("file");
    assert(file instanceof File);
    const bytes = new Uint8Array(await file.arrayBuffer()), pin = await preparePin(bytes, "application/json");
    const cid = pin.uri.slice(7);
    added.push(cid);
    services.chain.contents.set(cid, bytes);
    return Response.json({ Hash: cid });
  };

  let grantRequests = 0;
  const countingManagedTransport = async (request: Request) => {
    grantRequests++;
    return installed.transport(request);
  };
  // The signed managed inputs cannot exist before the original registration
  // transaction is produced inside the Wizard, so they are held away for startup.
  const heldInputs = installed.installedInputsFile + ".held";
  const originalInputBytes = await readFile(installed.installedInputsFile);
  await rename(installed.installedInputsFile, heldInputs);
  let capturedFactory: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;

  const speechKey = "sk_fixture_production_speech_" + randomBytes(8).toString("hex");
  const speechTransport = async (request: Request) => {
    const url = new URL(request.url);
    assert.equal(url.origin, "https://api.elevenlabs.io");
    assert.equal(url.pathname, "/v1/user");
    assert.equal(request.method, "GET");
    if (request.headers.get("xi-api-key") !== speechKey)
      return new Response("refused", { status: 401 });
    return Response.json({ subscription: { tier: "starter" } });
  };
  let configPath: string | undefined;
  wizard = await hostedWizardFixture({
    observeInstallationAttempts: true,
    productionEntry: {
      hostInstallationId: installed.installationId, chain: services.chain, policy, notice: "explicit local fixture notice",
      async open({ directory, deployment, configuration, notice, transport }) {
        if (!configPath) {
          const artifactDigest = hashText("disposable bootstrap artifact reference");
          const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
          const controlDirectory = join(directory, "control");
          await mkdir(controlDirectory, { mode: 0o700 });
          configPath = join(directory, "backend.json");
          const sourcePath = "node_modules/viem/_esm/accounts/privateKeyToAccount.js";
          const sourceSha256 = hashText("disposable packaged dependency");
          const backendConfiguration = {
            schema: "pirate.production-web2-bootstrap/1", installationId: installed.installationId, controlDirectory,
            trust: installed.trust, bootstrap: installed.provisionSigner({
              schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest,
              files: { ["source/" + sourcePath]: sourceSha256 },
              sourceHashes: { [sourcePath]: sourceSha256 },
            }),
            bindingPolicy: installed.provisionSigner({
              schema: "pirate.web2-runtime-binding-policy/1", bootstrapArtifactDigest: artifactDigest,
              bootstrapSourceDigest: sourceDigest, installationId: installed.installationId, generation: 1,
              graph: { installationId: installed.installationId }, origin: "https://" + hostname,
              publisherCustody: { keyReference: services.registration.custody.keyReference,
                generation: services.registration.custody.generation, publisher: services.registration.custody.publisher },
              currentAdmissionFile: join(directory, "admission.json"), bindingDirectory: directory,
            }),
            keyAuthenticationFile: installed.keyAuthenticationFile,
            keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: join(directory, "signing") },
            managedInputsFile: installed.installedInputsFile, managedInputsTrust: installed.trust,
            rpcTransportUrl: deployment.rpcUrl, signingOrigin: "https://signing.example", wizardDirectory: directory,
            media: { keyRef: "community-media", keyGeneration: 1 },
            speech: { keyRef: "community-speech", keyGeneration: 1 },
            dns: { serverIpv4: ipv4 },
            canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          };
          await writeFile(configPath, canonical({
            ...backendConfiguration,
            wizard: { ...backendConfiguration.wizard, issuerPrivateKey: "disposable forbidden field" },
          }), { mode: 0o600, flag: "wx" });
          await assert.rejects(createProductionWeb2BootstrapInputs(configPath), /production_issuer_private_key_refused/);
          await writeFile(configPath, canonical(backendConfiguration), { mode: 0o600 });
        }
        capturedFactory = await createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: transport, managedTransport: countingManagedTransport, dnsResolver: resolver,
          pinTransport, contentTransport: pinTransport,
          speechTransport: async (request: Request) =>
            request.headers.get("xi-api-key") === "sk_fixture_speech_ok"
              ? Response.json({ subscription: { tier: "starter" } })
              : new Response("refused", { status: 401 }),
        }); return capturedFactory;
      },
    },
  });
  const f = wizard;
  const initial = await f.state();
  assert.equal(initial.phase, "empty");
  assert.deepEqual(initial.serverPublisher, {
    address: services.registration.scope.publisher, custodyBindingDigest: services.registration.custody.custodyBindingDigest,
  });
  const selected = await f.send("dns-select", { name: f.communityName, hostname });
  txtValue = selected.dns?.challenge?.value ?? "";
  assert(txtValue);
  assert.equal((await f.send("dns-check", {})).dns?.control, "verified");
  const saved = await f.send("storage-save", { requestId: randomBytes(16).toString("hex"), token, baseGeneration: null });
  assert.equal(saved.mediaStorage?.state, "saved");
  const savedSpeech = await f.send("speech-save", { requestId: randomBytes(16).toString("hex"), apiKey: "sk_fixture_speech_ok", baseGeneration: null });
  assert.equal(savedSpeech.speechCredential?.state, "saved");
  const prepared = await f.prepare();
  assert.equal(prepared.phase, "prepared");
  assert.equal(await f.preparationCount(), 1);

  assert(capturedFactory);
  const grants = capturedFactory.binding.publishing!.grants;
  const scope = structuredClone(services.registration.scope);
  const unavailable = await grants.prepare(structuredClone(scope)).then(
    () => ({ code: "unexpected-success" as string }), (error) => ({ code: (error as { message?: string }).message ?? "unknown" }));
  assert.equal(unavailable.code, "managed_inputs_unavailable");
  await services.mutateCustodyGeneration();
  const mismatched = await grants.prepare(structuredClone(scope)).then(
    () => ({ code: "unexpected-success" as string }), (error) => ({ code: (error as { message?: string }).message ?? "unknown" }));
  assert.equal(mismatched.code, "managed_installed_custody_changed");
  await writeFile(installed.installedInputsFile, originalInputBytes, { mode: 0o600 });
  const preConsumption = await grants.prepare(structuredClone(scope)).then(
    () => ({ code: "unexpected-success" as string }), (error) => ({ code: (error as { message?: string }).message ?? "unknown" }));
  assert.equal(preConsumption.code, "web2_publishing_registration_required");
  assert.equal(grantRequests, 0);

  const report = join(evidence, "paired-latebind.json");
  await writeFile(report, JSON.stringify({
    scope: "Paired prepare with managed inputs absent, late grant refusal and pre-consumption gate",
    phases: [initial.phase, prepared.phase], enrollmentPrepareRows: await f.preparationCount(),
    unavailableRefusal: unavailable.code, mismatchedRefusal: mismatched.code,
    preConsumptionRefusal: preConsumption.code, grantRequests,
    setupBroadcasts: f.broadcasts(),
  }, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(report);
});

test("production paired wizard drives consumed registration through managed attach activation and replay", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "paired-positive-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence, deferredOriginal: true });
  let wizard: Awaited<ReturnType<typeof hostedWizardFixture>> | undefined;
  t.after(async () => {
    try { await wizard?.close(); } finally { await services.close(); }
  });
  const signingDirectory = join(evidence, "signing");
  const bindingDirectory = join(evidence, "binding");
  const installPlanFile = join(bindingDirectory, "web2-original.json");
  const activationFile = join(bindingDirectory, "web2-publishing-activation.json");
  await mkdir(signingDirectory, { mode: 0o700 });
  await mkdir(bindingDirectory, { mode: 0o700 });
  const installed = await services.linuxInputs({ directory: signingDirectory, installPlanFile });
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const hostname = "wizard-positive.example", ipv4 = "203.0.113.10";
  const origin = "https://" + hostname;
  const artifactDigest = hashText("disposable bootstrap artifact reference");
  const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
  const durableScope = canonicalDigest({ fixture: "ordinary Wizard managed attach", installationId: installed.installationId });
  const nativeRuntimeDirectory = join(evidence, "native");
  const hostFingerprint = "fixture-installation";
  const target: InstalledTarget = {
    installationId: installed.installationId, daemonId: "fixture", docker: "/fixture/docker",
    dockerSha256: "1".repeat(64), socket: "/fixture/docker.sock", dockerConfig: join(evidence, "docker"),
    stateRoot: evidence, maintenanceDirectory: join(evidence, "maintenance"), resourceDirectory: join(evidence, "resources"),
    outputDirectory: join(evidence, "output"), cwd: evidence, environment: {},
    containers: [], hostWriters: [], allowedReadOnlyRoots: [], allowedWritableRoots: [],
  };
  const ingress = publicIngressFrom({
    schema: "pirate.linux-public-ingress/1", origin, upstream: "https://127.0.0.1:43443",
    upstreamServerName: "upstream.example", upstreamCaFile: join(evidence, "ca.pem"), upstreamCaSha256: "2".repeat(64),
    executable: "/fixture/caddy", executableSha256: "3".repeat(64), configurationFile: join(evidence, "Caddyfile"),
    dataDirectory: join(evidence, "ingress"), httpPort: 80, httpsPort: 443,
    tls: { kind: "local-fixture-ca" },
  });
  const targetDigest = web2TargetDigest(target, ingress, nativeRuntimeDirectory);
  const socket = createSocket("udp4");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const txtName = "_pirate-challenge." + hostname;
  let txtValue = "unrelated TXT";
  socket.on("message", (wire, peer) => {
    const { id, questions: query } = decode(wire);
    const q = query?.[0];
    const answers: Answer[] = [];
    if (q) {
      if (q.type === "TXT" && q.name === txtName) answers.push({ ...q, type: "TXT", data: txtValue });
      if (q.type === "A" && q.name === hostname) answers.push({ ...q, type: "A", data: ipv4 });
    }
    socket.send(encode({ type: "response", flags: AUTHORITATIVE_ANSWER, id, questions: query, answers }), peer.port, peer.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  t.after(() => new Promise<void>((done) => socket.close(done)));
  resolver.setServers(["127.0.0.1:" + socket.address().port]);

  const token = randomBytes(32).toString("hex"), added: string[] = [];
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (publicGateways.some(gateway => url.origin === gateway) && request.method === "GET")
      return fetch(services.chain.deployment.ipfsGateways[0] + url.pathname, { redirect: "error" });
    assert.equal(url.origin, "https://rpc.filebase.io");
    if (url.pathname === "/api/v0/pin/ls")
      return Response.json({ Keys: Object.fromEntries(added.map(cid => [cid, { Type: "recursive" }])) });
    assert.equal(url.pathname, "/api/v0/add");
    const file = (await request.formData()).get("file");
    assert(file instanceof File);
    const bytes = new Uint8Array(await file.arrayBuffer()), pin = await preparePin(bytes, "application/json");
    const cid = pin.uri.slice(7);
    added.push(cid);
    services.chain.contents.set(cid, bytes);
    return Response.json({ Hash: cid });
  };

  let grantRequests = 0;
  const countingManagedTransport = async (request: Request) => {
    grantRequests++;
    return installed.transport(request);
  };

  const speechKey = "sk_fixture_production_speech_" + randomBytes(8).toString("hex");
  const speechTransport = async (request: Request) => {
    const url = new URL(request.url);
    assert.equal(url.origin, "https://api.elevenlabs.io");
    assert.equal(url.pathname, "/v1/user");
    assert.equal(request.method, "GET");
    if (request.headers.get("xi-api-key") !== speechKey)
      return new Response("refused", { status: 401 });
    return Response.json({ subscription: { tier: "starter" } });
  };
  let configPath: string | undefined;
  let factory: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;
  const authority = {
    client: services.chain.client, send: pinTransport, now: () => BigInt(Math.floor(Date.now() / 1000)),
    deployment: policyDocument(policy).deployment, registrar: policy.registrar,
    registrarRevision: BigInt(policy.registrarRevision), maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
  };
  wizard = await hostedWizardFixture({
    scriptedInstallation: true,
    productionEntry: {
      hostInstallationId: installed.installationId, chain: services.chain, policy, notice: "explicit local fixture notice",
      async retainInstallPlan(draft, scripted) {
        const plan: Web2InstallPlan = {
          schema: "pirate.linux-web2-install-plan/1", planId: scripted.planId,
          installationId: installed.installationId, generation: 1, durableScope, draft,
          releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest,
          targetDigest, hostFingerprint, enrollment: await authenticateWeb2InstallEnrollment(authority, draft),
          registrationAuthority: {
            registrar: authority.registrar, registrarRevision: String(authority.registrarRevision),
            maxSafeBlockAgeSeconds: String(authority.maxSafeBlockAgeSeconds),
          },
        };
        await writeFile(installPlanFile, canonical(installed.provisionSigner(plan)), { flag: "wx", mode: 0o600 });
        await writeFile(activationFile, "", { flag: "wx", mode: 0o600 });
        return {
          ...scripted, planDigest: canonicalDigest(plan),
          binding: {
            generation: plan.generation, planId: plan.planId, durableScope, targetDigest, hostFingerprint,
            releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest,
          },
        };
      },
      async open({ directory, deployment, configuration, notice, transport }) {
        if (!configPath) {
          const controlDirectory = join(directory, "control");
          await mkdir(controlDirectory, { mode: 0o700 });
          configPath = join(directory, "backend.json");
          await writeFile(configPath, canonical({
            schema: "pirate.production-web2-bootstrap/1", installationId: installed.installationId, controlDirectory,
            trust: installed.trust, bootstrap: installed.provisionSigner({
              schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest,
            }),
            bindingPolicy: installed.provisionSigner({
              schema: "pirate.web2-runtime-binding-policy/1", bootstrapArtifactDigest: artifactDigest,
              bootstrapSourceDigest: sourceDigest, installationId: installed.installationId, generation: 1,
              graph: { installationId: installed.installationId, durableScope },
              origin, target, ingress, nativeRuntimeDirectory, hostFingerprint,
              publisherCustody: { keyReference: services.registration.custody.keyReference,
                generation: services.registration.custody.generation, publisher: services.registration.custody.publisher },
              currentAdmissionFile: join(bindingDirectory, "admission.json"), bindingDirectory,
            }),
            keyAuthenticationFile: installed.keyAuthenticationFile,
            keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: signingDirectory },
            managedInputsFile: installed.installedInputsFile, managedInputsTrust: installed.trust,
            rpcTransportUrl: deployment.rpcUrl, signingOrigin: "https://signing.example", wizardDirectory: directory,
            media: { keyRef: "community-media", keyGeneration: 1 },
            speech: { keyRef: "community-speech", keyGeneration: 1 },
            dns: { serverIpv4: ipv4 },
            canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          }), { mode: 0o600, flag: "wx" });
        }
        factory = await createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: transport, managedTransport: countingManagedTransport, dnsResolver: resolver,
          pinTransport, contentTransport: pinTransport,
          speechTransport: async (request: Request) =>
            request.headers.get("xi-api-key") === "sk_fixture_speech_ok"
              ? Response.json({ subscription: { tier: "starter" } })
              : new Response("refused", { status: 401 }),
        });
        return factory;
      },
    },
  });
  const f = wizard;
  let view = await f.send("dns-select", { name: f.communityName, hostname });
  txtValue = view.dns?.challenge?.value ?? "";
  assert(txtValue);
  assert.equal((await f.send("dns-check", {})).dns?.control, "verified");
  const saved = await f.send("storage-save", { requestId: randomBytes(16).toString("hex"), token, baseGeneration: null });
  assert.equal(saved.mediaStorage?.state, "saved");
  const savedSpeech = await f.send("speech-save", { requestId: randomBytes(16).toString("hex"), apiKey: "sk_fixture_speech_ok", baseGeneration: null });
  assert.equal(savedSpeech.speechCredential?.state, "saved");
  view = await f.prepare();
  assert.equal(view.phase, "prepared");
  view = await f.send("authorize", { signature: await f.sign(view.challenge) });
  await f.install();
  await f.mine();
  view = await f.send("reconcile", {});
  const consumed = view.enrollment?.operations.some(
    (operation) => operation.kind === "registration" && operation.state === "consumed");
  assert.equal(consumed, true);
  const registrationOperation = view.enrollment?.operations.find(
    (operation) => operation.kind === "registration" && operation.state === "consumed");
  assert(registrationOperation?.transactionHash);
  assert(factory?.binding.publishing);
  const grants = factory.binding.publishing.grants;
  const requestsBeforeRefusal = grantRequests;
  await assert.rejects(grants.prepare(services.registration.scope),
    /web2_publishing_original_transaction_changed/);
  assert.equal(grantRequests, requestsBeforeRefusal);

  // Derive the synthetic managed registration from the actual consumed registrar
  // operation: reconstruct the raw transaction exactly as the profile authority does,
  // bind it to the Wizard-retained prepared enrollment plan, then seed the service
  // and write the installed inputs through the real provisioning producers.
  const expectedHash = registrationOperation.transactionHash as Hex;
  const tx = await services.chain.client.getTransaction({ hash: expectedHash });
  assert(tx.type === "eip1559" && tx.to !== null && tx.blockHash !== null);
  const raw = serializeTransaction({
    type: "eip1559", chainId: tx.chainId, nonce: tx.nonce, gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    to: tx.to, value: tx.value, data: tx.input, accessList: tx.accessList,
  }, { r: tx.r, s: tx.s, v: tx.v });
  assert.equal(keccak256(raw), expectedHash);
  const wizardOriginal = await readPrivateJSON<Journal>(f.journal);
  assert(view.enrollment && wizardOriginal.plan && wizardOriginal.installDraft);
  const { configuration, deployment } = wizardOriginal.installDraft;
  const derived = structuredClone(services.registration);
  Object.assign(derived.scope, {
    enrollmentId: view.enrollment.enrollmentId,
    installationId: configuration.installationId,
    deploymentDigest: hashJson(deployment),
    communityId: configuration.communityId,
    origin: configuration.app.origin,
    controller: configuration.controller,
    publisher: configuration.publisher,
    postsContract: configuration.postsContract,
    policy: configuration.policies.admission,
  });
  Object.assign(derived.grant, {
    communityId: configuration.communityId,
    communityOrigin: configuration.app.origin,
    policy: configuration.policies.admission,
    destination: { chainId: configuration.chainId, postsContract: configuration.postsContract, publisher: configuration.publisher },
  });
  derived.grant.sha256 = ownerGrantDigest(derived.grant);
  derived.deployment = deployment;
  derived.configurationSha256 = hashJson(configuration);
  derived.registrationOriginal = { plan: wizardOriginal.plan, rawTransaction: raw, transactionHash: expectedHash };
  const derivedSigned = installed.provisionSigner(derived);
  await services.admitDerivedRegistration(derivedSigned);
  const derivedInputsBody = { schema: "pirate.linux-web2-managed-service-inputs/1" as const, installationId: installed.installationId,
    serviceTrust: installed.trust, registration: derivedSigned, publisherPolicy: installed.record.body.publisherPolicy,
    managedProfileHash: hashText("managed fixture profile"), managedProfileGeneration: 1 };
  const derivedInputs = await provisionWeb2ManagedServiceInputs({ body: derivedInputsBody, trust: installed.trust,
    signing: installed.key, keyReference: "host-issuer", generation: 1 });
  await writeFile(installed.installedInputsFile, canonical(derivedInputs), { mode: 0o600 });

  // Exercise the chain-first order through the same grant port used by the
  // binder, first before it has a plan and then after its signed plan has
  // been retained but its response has not reached the Wizard.
  const initialWizard = await readFile(f.journal);
  const initialPlan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(installPlanFile);
  const registeredDraft = linuxWeb2DraftFrom({
    ...wizardOriginal.installDraft, enrollment: view.enrollment,
  });
  const registeredPlan = installed.provisionSigner({
    ...verifyRecord(initialPlan, installed.trust),
    draft: registeredDraft,
    enrollment: await authenticateWeb2InstallEnrollment(authority, registeredDraft),
  });
  const heldPlanFile = installPlanFile + ".fixture-held";
  const advancedEnrollment = {
    ...registeredDraft.enrollment,
    operations: [...registeredDraft.enrollment.operations, {
      kind: "topup", state: "planned", transactionHash: null, receipt: null,
    }],
  };
  await rename(installPlanFile, heldPlanFile);
  try {
    const beforePlan = {
      ...wizardOriginal, enrollment: advancedEnrollment,
      installPlan: null, installDraft: null, observation: null, pending: null,
    };
    await writeFile(f.journal, canonical(beforePlan));
    const selection = await grants.prepare(derived.scope, registeredDraft);
    await writeFile(installPlanFile, canonical(registeredPlan), { flag: "wx", mode: 0o600 });
    await writeFile(f.journal, canonical({
      ...beforePlan, installDraft: registeredDraft, pending: "installation-prepare",
    }));
    assert.equal((await grants.prepare(derived.scope, registeredDraft)).selectionDigest, selection.selectionDigest);
  } finally {
    await rename(heldPlanFile, installPlanFile);
    await writeFile(f.journal, initialWizard);
  }

  const grantsBefore = grantRequests;
  view = await f.send("publishing-prepare", { ownerWallet: services.registration.scope.ownerWallet, rolesReviewed: true });
  assert(view.publishing);
  assert(grantRequests > grantsBefore);
  view = await f.send("publishing-authorize", {
    signature: await f.sign(view.publishing.typedData),
    requestDigest: view.publishing.requestDigest,
    reviewed: true,
  });
  view = await f.send("publishing-attach", {});
  assert.equal(view.publishing?.attached, true);
  const activation = await readPrivateJSON<SignedRecord<Web2PublishingActivation>>(activationFile);
  const original = verifyRecord(activation, installed.trust);
  assert.equal(original.installationId, installed.installationId);
  assert.equal(original.attachment.selection.scope.enrollmentId, view.enrollment?.enrollmentId);
  assert.equal(original.managedProfileHash, hashText("managed fixture profile"));
  assert.equal(original.managedProfileGeneration, 1);
  const plan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(installPlanFile);
  const finalPlan = verifyRecord(plan, installed.trust);
  const nativeOriginal = canonical({
    schema: "pirate.web2-native-application-original/1", trust: installed.trust,
    durableScope: finalPlan.durableScope, record: plan,
    release: installed.provisionSigner({
      schema: "pirate.complete-linux-web2-release/1",
      artifactDigest: finalPlan.releaseArtifactDigest, sourceDigest: finalPlan.releaseSourceDigest,
      graph: { installationId: finalPlan.installationId, durableScope: finalPlan.durableScope,
        directoryRuntimeBinding: JSON.stringify(finalPlan.draft.deployment) },
    }),
  });
  // Restart the actual Linux Worker against one persistent D1 store. Read the
  // signed activation file on each boot as native workerd's text embed does.
  const app = await build({ entryPoints: ["services/linux-community.ts"], bundle: true, write: false,
    format: "esm", platform: "browser", external: ["node:*"], logLevel: "silent" });
  const sessionToken = randomBytes(32).toString("hex"), csrf = randomBytes(32).toString("hex");
  async function checkPublication(ready: boolean, initialize = false) {
    const worker = new Miniflare({
      name: "linux-publication-profile", modules: true, script: app.outputFiles[0]!.text,
      compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "paired-application" }, d1Persist: join(evidence, "application-d1"),
      r2Buckets: ["MEDIA"],
      bindings: {
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginal,
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
        WEB2_PUBLISHING_ACTIVATION_JSON: await readFile(activationFile, "utf8"),
        RECOGNITION_PROFILE_JSON: JSON.stringify(configuration.policies.recognition),
        COMMUNITY_PUBLISHER_PRIVATE_KEY: "0x" + Buffer.from(services.publisherKey).toString("hex"),
      },
      serviceBindings: {
        COMMUNITY_PIN_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
        MANAGED_RELEASE_SERVICE: async (request: MiniflareRequest) =>
          services.health(Object.fromEntries(request.headers)),
      },
      outboundService: async (request: MiniflareRequest) => {
        const url = new URL(request.url);
        assert([new URL(deployment.rpcUrl).origin, ...deployment.ipfsGateways.map(gateway => new URL(gateway).origin)].includes(url.origin));
        const result = await fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers),
          body: request.method === "POST" ? await request.arrayBuffer() : undefined });
        return new MiniflareResponse(await result.arrayBuffer(), { status: result.status, headers: Object.fromEntries(result.headers) });
      },
    });
    try {
      if (initialize) {
        const db = await worker.getD1Database("DB");
        await db.batch([
          db.prepare("CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY, original_digest TEXT NOT NULL, original_json TEXT NOT NULL)"),
          db.prepare("CREATE TABLE native_binding_guards(id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid=1))"),
        ]);
        for (const name of ["0001_setup.sql", "0002_first_song.sql"]) {
          const migration = await readFile("apps/community-wizard/infra/migrations/" + name, "utf8");
          await db.batch(migration.split(";").map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
        }
        await initializeWeb2NativeOriginal(db, nativeOriginal);
        const now = Date.now();
        await db.batch([
          db.prepare("INSERT INTO community_accounts VALUES(?,?,?)").bind("owner", hashText("fixture owner author"), now),
          db.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)").bind("binding", "owner", derived.scope.ownerWallet, now),
          db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)").bind(
            hashText(sessionToken), configuration.communityId, origin, "owner", "binding", csrf, now + 600000),
        ]);
      }
      const response = await worker.dispatchFetch(origin + "/api/capabilities");
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json() as { publication: boolean }).publication, ready);
      // Invalid declaration allows the real owner route to show whether it
      // passed the managed-service gate without reserving a submission.
      const reserve = await worker.dispatchFetch(origin + "/api/uploads", {
        method: "POST", body: "{}", headers: {
          origin, cookie: "__Host-community_session=" + sessionToken,
          "x-csrf-token": csrf, "content-type": "application/json", "idempotency-key": sessionToken,
        },
      });
      assert.equal(reserve.status, ready ? 400 : 503, await reserve.clone().text());
      assert.deepEqual(await reserve.json(), { error: ready ? "invalid_fields" : "release_service_unavailable" });
    } finally {
      await worker.dispose();
    }
  }
  await checkPublication(true, true);
  const nextHash = hashText("managed fixture profile with another installation");
  await services.setManagedProfileHash(nextHash);
  await checkPublication(false);
  async function writeManagedProfile(managedProfileGeneration: number, managedProfileHash: Hex) {
    const signed = await provisionWeb2ManagedServiceInputs({ body: {
      ...derivedInputsBody, managedProfileGeneration, managedProfileHash,
    }, trust: installed.trust, signing: installed.key, keyReference: "host-issuer", generation: 1 });
    await writeFile(installed.installedInputsFile, canonical(signed), { mode: 0o600 });
  }
  await writeManagedProfile(1, nextHash);
  await assert.rejects(f.send("publishing-reconcile", {}), /web2_publishing_activation_changed/);
  assert.deepEqual(await readPrivateJSON(activationFile), activation);
  await writeFile(installed.installedInputsFile, canonical({
    ...derivedInputs, body: { ...derivedInputs.body, managedProfileHash: nextHash, managedProfileGeneration: 2 },
  }), { mode: 0o600 });
  await assert.rejects(f.send("publishing-reconcile", {}));
  assert.deepEqual(await readPrivateJSON(activationFile), activation);
  await writeManagedProfile(2, nextHash);
  view = await f.send("publishing-reconcile", {});
  assert.equal(view.publishing?.attached, true);
  const updated = await readPrivateJSON<SignedRecord<Web2PublishingActivation>>(activationFile);
  assert.deepEqual(verifyRecord(updated, installed.trust), {
    ...original, managedProfileGeneration: 2, managedProfileHash: nextHash,
  });
  assert.deepEqual(await readPrivateJSON(installPlanFile), plan);
  await checkPublication(true);
  await services.setManagedProfileHash(original.managedProfileHash);
  await checkPublication(false);
  await services.setManagedProfileHash(nextHash);
  await writeFile(installed.installedInputsFile, canonical(derivedInputs), { mode: 0o600 });
  await assert.rejects(f.send("publishing-reconcile", {}), /web2_publishing_activation_changed/);
  assert.deepEqual(await readPrivateJSON(activationFile), updated);
  await writeManagedProfile(2, nextHash);

  // Publisher and grant credentials stay available while the disposable issuer
  // file is absent. Replay must reuse the signed record without calling it.
  const issuerPath = join(dirname(installed.keyAgentSocket), "host-issuer");
  await rename(issuerPath, issuerPath + ".held");
  await f.restart();
  view = await f.send("publishing-reconcile", {});
  assert.equal(view.publishing?.attached, true);
  assert.deepEqual(await readPrivateJSON(activationFile), updated);
  assert.equal(f.broadcasts(), 1);

  const report = join(evidence, "paired-positive.json");
  await writeFile(report, JSON.stringify({
    scope: "Production paired wizard through consumed registration, managed grant attach and activation",
    consumedRegistration: consumed, transactionHash: registrationOperation?.transactionHash,
    grantRequests, publishingAttached: view.publishing?.attached, setupBroadcasts: f.broadcasts(),
    replayWithoutIssuer: true, recoveredChainFirstPlanAfterEnrollmentProgress: true,
    installedProfiles: { matching: true, mismatchRefused: true, updatedAfterRestart: true, oldHashRefused: true },
  }, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(report);
});
