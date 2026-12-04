import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AUTHORITATIVE_ANSWER, decode, encode, type Answer } from "@dnsquery/dns-packet";
import type { Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import {
  createWeb2EnsSetup,
  decodeIpnsContenthash,
  encodeIpnsContenthash,
} from "../apps/community-wizard/server/web2-ens-setup.ts";
import { createProductionWeb2BootstrapInputs } from "../deploy/linux/web2-production-bootstrap.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import { parsePolicyDocument } from "../packages/community/hosted-enrollment.ts";
import { preparePin, publicGateways } from "../packages/community/ipfs.ts";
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
            media: { keyRef: "community-media", keyGeneration: 1 }, dns: { serverIpv4: ipv4 },
            canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          }), { mode: 0o600, flag: "wx" });
        }
        return createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: transport, managedTransport: installed.transport, dnsResolver: resolver,
          pinTransport, contentTransport: pinTransport,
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

test("production ENS caller binds the trusted assignment and the current registrar fails closed", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "ens-caller-proof-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence });
  let wizard: Awaited<ReturnType<typeof hostedWizardFixture>> | undefined;
  t.after(async () => {
    try { await wizard?.close(); } finally { await services.close(); }
  });
  const installed = await services.linuxInputs();
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const smokeEnsName = process.env.PIRATE_ENS_READ_ONLY_SMOKE_NAME ?? "technohippies.eth";
  const assignedOrigin = "https://pilot-origin";
  const ipnsName = "k2k4r8jlbiy8gw3it0ymb8l5s4ws7ddidx8hjgdgpoj3cji7m0knh7gn";
  const expectedContenthash =
    "0xe501017212200707070707070707070707070707070707070707070707070707070707070707";
  assert.equal(encodeIpnsContenthash(ipnsName), expectedContenthash);
  assert.equal(decodeIpnsContenthash(expectedContenthash), ipnsName);
  const identityIpnsName = "k73ap3wtp70r7cd7idsfx06pkqm4k92xbtev81oyvfucq1u2cm8qpgr78u924fti8";
  const identityContenthash =
    "0xe501017200260024080112200102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
  assert.equal(encodeIpnsContenthash(identityIpnsName), identityContenthash);
  assert.equal(decodeIpnsContenthash(identityContenthash), identityIpnsName);
  assert.throws(() => encodeIpnsContenthash(ipnsName.toUpperCase()), (error) => (error as { code?: string }).code === "invalid_ipns_name");
  for (const [label, value, code] of [
    ["unsupported protocol", expectedContenthash.replace(/^0xe501/, "0xe301"), "unsupported_contenthash_protocol"],
    ["wrong CID codec", expectedContenthash.replace(/^0xe5010172/, "0xe5010170"), "invalid_ipns_name"],
    ["trailing bytes", expectedContenthash + "00", "invalid_ipns_name"],
  ] as const)
    assert.throws(() => decodeIpnsContenthash(value), (error) => (error as { code?: string }).code === code, label);

  const assignmentBody = {
    schema: "pirate.web2-ens-ipns-assignment/1" as const,
    installationId: installed.installationId,
    generation: 1,
    origin: assignedOrigin,
    ipnsName,
    issuedAt: Math.floor(Date.now() / 1000),
  };
  const assignment = installed.provisionSigner(assignmentBody);
  const foreign = installed.provisionSigner({ ...assignmentBody, installationId: "foreign-host" });
  const boundaryDirectory = await mkdtemp(join(tmpdir(), "ens-boundary-"));
  await assert.rejects(
    createWeb2EnsSetup({
      directory: boundaryDirectory,
      receipt: foreign,
      trust: installed.trust,
      hostInstallationId: installed.installationId,
      assignedOrigin,
    }),
    (error) => (error as { code?: string }).code === "web2_ens_assignment_foreign",
  );
  await assert.rejects(
    createWeb2EnsSetup({
      directory: boundaryDirectory,
      receipt: { ...assignment, body: { ...assignmentBody, generation: 2 } },
      trust: installed.trust,
      hostInstallationId: installed.installationId,
      assignedOrigin,
    }),
    (error) => (error as { code?: string }).code === "web2_ens_assignment_invalid",
  );
  await assert.rejects(
    createWeb2EnsSetup({
      directory: boundaryDirectory,
      receipt: assignment,
      trust: installed.trust,
      hostInstallationId: installed.installationId,
      assignedOrigin: "https://other-origin",
    }),
    (error) => (error as { code?: string }).code === "web2_ens_assignment_origin_mismatch",
  );

  const hostedPrepares: unknown[] = [];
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
          await writeFile(configPath, canonical({
            schema: "pirate.production-web2-bootstrap/1", installationId: installed.installationId, controlDirectory,
            trust: installed.trust, bootstrap: installed.provisionSigner({
              schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest,
            }),
            bindingPolicy: installed.provisionSigner({
              schema: "pirate.web2-runtime-binding-policy/1", bootstrapArtifactDigest: artifactDigest,
              bootstrapSourceDigest: sourceDigest, installationId: installed.installationId, generation: 1,
              graph: { installationId: installed.installationId }, origin: assignedOrigin,
              currentAdmissionFile: join(directory, "admission.json"), bindingDirectory: directory,
            }),
            keyAuthenticationFile: installed.keyAuthenticationFile,
            keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: join(directory, "signing") },
            managedInputsFile: installed.installedInputsFile, managedInputsTrust: installed.trust,
            rpcTransportUrl: deployment.rpcUrl, signingOrigin: "https://signing.example", wizardDirectory: directory,
            media: { keyRef: "community-media", keyGeneration: 1 }, dns: { serverIpv4: "203.0.113.10" },
            ens: { assignment },
            canonicalIngress: { port: 43230, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          }), { mode: 0o600, flag: "wx" });
        }
        const observingHostedTransport: typeof fetch = (input, init) => {
          if (String(input).endsWith("/prepare") && typeof init?.body === "string")
            hostedPrepares.push(JSON.parse(init.body));
          return transport(input, init);
        };
        return createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: observingHostedTransport, managedTransport: installed.transport,
          pinTransport, contentTransport: pinTransport,
        });
      },
    },
  });
  const f = wizard;
  const initial = await f.state();
  assert.equal(initial.phase, "empty");
  assert.equal(initial.ens?.state, "unselected");
  assert.equal(initial.ens?.assignedOrigin, assignedOrigin);
  assert.equal(initial.ens?.ipnsName, ipnsName);
  assert.equal(initial.ens?.expectedContenthash, expectedContenthash);
  assert.equal(initial.ens?.verificationRequest, null);

  const forged = await f.post("ens-select", {
    name: f.communityName,
    ensName: smokeEnsName,
    origin: "https://browser-chosen.invalid",
    ipnsName: "k2k4r8jlbiy8gw3it0ymb8l5s4ws7ddidx8hjgdgpoj3cji7m0knh7gn",
  });
  assert.equal(forged.status, 400);
  assert.equal(forged.body.code, "invalid_fields");

  const selected = await f.send("ens-select", { name: f.communityName, ensName: smokeEnsName });
  assert.equal(selected.ens?.state, "selected");
  assert.equal(selected.ens?.selection?.normalizedName, smokeEnsName.toLowerCase());
  assert.equal(selected.selection, null);
  assert.equal(selected.dns?.control, "unstarted");

  const saved = await f.send("storage-save", { requestId: randomBytes(16).toString("hex"), token, baseGeneration: null });
  assert.equal(saved.mediaStorage?.state, "saved");

  const refused = await f.prepareResponse();
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "hosted_request_refused", JSON.stringify(refused.body));
  assert.equal(hostedPrepares.length, 1);
  assert.equal(await f.preparationCount(), 0);
  assert.equal(added.length, 1);

  const wizardJournal = await readPrivateJSON<Journal>(f.journal);
  const ensJournal = JSON.parse(await readFile(join(f.directory, "ens-journal", "web2-ens-original.json"), "utf8"));
  assert(wizardJournal.plan);
  assert.equal(wizardJournal.prepared, null);
  assert.equal(wizardJournal.request?.origin, assignedOrigin);
  assert.equal(ensJournal.verificationRequest?.schema, "pirate.web2-ens-verification-request/1");
  assert.equal(ensJournal.verificationRequest.ensName, smokeEnsName.toLowerCase());
  assert.equal(ensJournal.verificationRequest.origin, assignedOrigin);
  assert.equal(ensJournal.verificationRequest.ipnsName, ipnsName);
  assert.equal(ensJournal.verificationRequest.expectedContenthash, expectedContenthash);
  assert.equal(ensJournal.verificationRequest.hostInstallationId, installed.installationId);
  assert.equal(ensJournal.verificationRequest.installationId, wizardJournal.plan.config.installationId);
  assert.equal(ensJournal.verificationRequest.communityId, wizardJournal.plan.config.communityId);
  assert.equal(ensJournal.verificationRequest.controller, wizardJournal.plan.config.controller);
  assert.equal(ensJournal.verificationRequest.commitment, wizardJournal.plan.commitment);
  assert.equal(ensJournal.verificationRequest.assignmentDigest, ensJournal.assignmentDigest);
  const wirePrepare = hostedPrepares[0] as { ensVerification?: Record<string, unknown> };
  assert.deepEqual(wirePrepare.ensVerification, ensJournal.verificationRequest);

  const changed = await f.post("ens-select", { name: f.communityName, ensName: "changed-name.eth" });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, "web2_original_selection_changed");

  await f.restart();
  const reopened = await f.state();
  assert.equal(reopened.phase, "unknown");
  assert.equal(reopened.ens?.state, "bound");
  assert.deepEqual(reopened.ens?.verificationRequest, ensJournal.verificationRequest);
  assert.equal(reopened.selection?.origin, assignedOrigin);
  const reopenedJournal = JSON.parse(await readFile(join(f.directory, "ens-journal", "web2-ens-original.json"), "utf8"));
  assert.deepEqual(reopenedJournal.verificationRequest, ensJournal.verificationRequest);
  assert.equal(await f.preparationCount(), 0);
  assert.equal(f.broadcasts(), 0);
  assert.equal(f.installationAttempts(), 0);

  const report = join(evidence, "ens-caller-boundary.json");
  await writeFile(report, JSON.stringify({
    scope: "Production-composed Wizard ENS caller through the current hosted prepare boundary; read-only smoke target configuration only",
    chainId: policy.deployment.chainId,
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    diffSha256: hashText(execFileSync("git", ["diff", "--no-ext-diff", "HEAD"], { encoding: "utf8" })),
    ensSmokeTarget: smokeEnsName,
    liveEnsReadPerformed: false,
    ensMainnetWritePerformed: false,
    androidChromePhysicalAcceptancePerformed: false,
    assignedOrigin,
    ipnsName,
    expectedContenthash,
    normalizedName: selected.ens?.selection?.normalizedName,
    prepareRefusal: refused.body.code,
    verificationDigest: hashText(canonical(ensJournal.verificationRequest)),
    assignmentDigest: ensJournal.assignmentDigest,
    commitment: wizardJournal.plan.commitment,
    prepareRows: await f.preparationCount(),
    pinAdds: added.length,
    setupBroadcasts: f.broadcasts(),
    installationAttempts: f.installationAttempts(),
    pendingSharedIntegration: [
      "production trusted assignment issuer admission",
      "production ENS RPC endpoint and trusted assignment anchor configuration",
      "external registrar database deployment or migration containing hosted_ens_proofs",
      "external registrar deployment of this source revision",
    ],
  }, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(report);
});
