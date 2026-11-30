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
