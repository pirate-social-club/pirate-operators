// One installed first site on a primary Handshake name, as its service sees it.
// Records, files, TLS readback, listener and both application peers are real.
// The container and the application's own work are simulated.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createUnixServer, request as unixRequest } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { keccak256, stringToHex } from "viem";
import type { NativeGraph } from "../../deploy/linux/full-native-config.ts";
import { canonicalDigest, verifyRecord } from "../../deploy/linux/installed-records.ts";
import type { FullRelease } from "../../deploy/linux/installed-release.ts";
import { publicIngressFrom } from "../../deploy/linux/public-ingress.ts";
import { readCollectorInstallation } from "../../deploy/linux/web2-collector-installation.ts";
import type { CollectorEvidencePorts } from "../../deploy/linux/web2-collector-source.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "../../deploy/linux/web2-private-practice-release.ts";
import { authenticateWeb2InstallationAuthorization, type Web2HostAdmission, type Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import { applyWeb2PolicyFeatures, web2TargetDigest, type Web2RuntimeBindingInputs, type Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { installedCollection } from "../../deploy/linux/web2-service.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { bytes32, canonical } from "../../packages/community/common.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2ApplicationReleaseBody, web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBodyFor } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBodyFor } from "../../packages/community/web2-publishing-activation.ts";
import { collectorPost, collectorUrl, verifyCollectorProof } from "../../packages/recognition/collector-channel.ts";
import { privateCollectorRequest, siteStart, startupCollector } from "../../services/linux-collector-binding.ts";
import { linuxCollectorPeer } from "../../services/linux-collector-peer.ts";
import { collectorLoaded, type LinuxCommunityEnv } from "../../services/linux-community.ts";
import { siteCollectorSelection } from "../../services/linux-recognition-confirmation.ts";
import { registrationIngress } from "./origin-signer.ts";
import { sharedLeaf } from "./shared-ingress.ts";
import { h } from "./web2-directory.ts";
import { web2Publisher } from "./web2-first-song-chain.ts";
import { renewalInstallation } from "./web2-renewal-installation.ts";
import { renewalPractice } from "./web2-renewal-practice.ts";

const gateway = (await import(new URL("../../deploy/linux/full-gateway.worker.mjs", import.meta.url).href)).default;

export async function collectorHost(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "collector-host-")));
  const cleanup: Array<() => unknown> = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const step of cleanup) await step(); });
  const at = (...path: string[]) => join(root, ...path);
  for (const path of ["control", "inputs", "plans", "plans/wizard", "admission", "maintenance", "run"])
    await mkdir(at(path), { mode: 0o700 });

  const site = await renewalInstallation(true, 3600), { draft, authority, f: { host, service, scope } } = site;
  const { deployment, configuration, origin } = draft, { trust } = host, hostname = new URL(origin).hostname;
  const installationId = scope.hostInstallationId, durableScope = "2".repeat(64), hostFingerprint = "1".repeat(64);
  const readbackKey = randomBytes(32).toString("hex"), now = Date.now();
  const save = (path: string, value: unknown) => writeFile(at(path),
    typeof value === "string" ? value : canonical(value) + "\n", { mode: 0o600 });
  await save("inputs/readback.key", readbackKey);

  // The application's readback goes through the shipped gateway.
  const leaf = await sharedLeaf(root, "DNS:" + hostname, hostname), ca = await readFile(leaf.tlsCertFile);
  let answering: { env: LinuxCommunityEnv; bootId: string } | undefined;
  const readbacks: string[] = [];
  const server = createServer({ cert: ca, key: await readFile(leaf.tlsKeyFile) }, (req, res) => {
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    readbacks.push(req.url!);
    void (async () => {
      const reply: Response = await gateway.fetch(new Request(origin + req.url, { headers }), { READBACK_KEY: readbackKey,
        STARTUP: { fetch: async (url: string) => url.endsWith("/loaded")
          ? collectorLoaded.fetch(new Request(url), answering!.env)
          : Response.json({ initialized: true, bootId: answering!.bootId }) } });
      const body = Buffer.from(await reply.arrayBuffer());
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(body);
    })().catch(() => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.unshift(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address() as { port: number };

  const primary = registrationIngress(origin, true);
  const ingress = publicIngressFrom({ ...primary, upstream: "https://127.0.0.1:" + port, upstreamServerName: hostname,
    upstreamCaFile: leaf.tlsCertFile, upstreamCaSha256: leaf.tlsCertSha256,
    tls: { ...primary.tls, placement: { ipv4: "192.0.2.1", ipv6: null, hostFingerprint } } });
  const graph: Omit<NativeGraph, "directoryRuntimeBinding"> = {
    installationId, durableScope, releaseRoot: "/release", schemaPath: "/release/workerd.capnp",
    stateRoots: { configuration: "/plans", database: "/db", objects: "/objects", jobs: "/jobs",
      scheduler: "/scheduler", readiness: "/ready" }, socket: at("run/control.sock"),
    applicationBindings: [{ name: "RECOGNITION_PROFILE_JSON", text: canonical(configuration.policies.recognition) },
      { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: at("admission/web2-publishing-activation.json") }],
    actors: [], secretBindings: [], requiredRoles: ["application"], queueConfiguration: { scope: durableScope },
    maintenanceConfiguration: { scope: durableScope }, allowedOrigins: [origin],
    listenAddress: "127.0.0.1:" + port, tls: { keyFile: leaf.tlsKeyFile, certificateFile: leaf.tlsCertFile },
    migrationPlanFile: "/release/migration-plan.json", probePlanFile: at("inputs/probe-plan.json"),
    readbackKeyFile: at("inputs/readback.key"),
  };
  const inputs = at("inputs"), user = process.getuid!() + ":" + process.getgid!();
  const target: Web2RuntimeBindingPolicy["target"] = {
    installationId, daemonId: "fixture", docker: "/fixture/docker", dockerSha256: "b".repeat(64),
    socket: "/fixture/socket", dockerConfig: "/fixture/client", stateRoot: root, maintenanceDirectory: at("maintenance"),
    resourceDirectory: "/fixture/resources", outputDirectory: "/fixture/output", cwd: "/fixture", environment: {},
    hostWriters: [], allowedReadOnlyRoots: [inputs], allowedWritableRoots: [],
    containers: [{ key: "application", name: "fixture", imageId: "fixture", configurationDigest: "c".repeat(64), ingress: true,
      user, argv: [], roles: ["application"], network: "fixture",
      mounts: [{ source: inputs, target: inputs, readOnly: true }],
      ports: [{ ip: "127.0.0.1", host: port, container: 8443 }] }],
  };
  const template = renewalPractice(draft, root, false), currentAdmissionFile = at("admission/web2-host-admission.json");
  const artifactDigest = h("4"), sourceDigest = h("5");
  const policy = host.sign<Web2RuntimeBindingPolicy>({ schema: "pirate.web2-runtime-binding-policy/1", generation: 1, installationId,
    origin, hostFingerprint, ingress, graph, target, nativeRuntimeDirectory: at("run"), currentAdmissionFile,
    bindingDirectory: at("plans"), bootstrapArtifactDigest: artifactDigest, bootstrapSourceDigest: sourceDigest,
    issuedAt: now - 1000, expiresAt: now + 3600_000, privatePracticeTemplate: template, preassignedCommunityKey: configuration.communityKey });
  const targetDigest = web2TargetDigest(target, ingress, at("run"));
  const release = host.sign({ schema: "pirate.complete-linux-web2-release/1", root: graph.releaseRoot, artifactDigest, sourceDigest,
    graph: applyWeb2PolicyFeatures({ ...graph, directoryRuntimeBinding: canonical(deployment) }, policy.body, draft) } as FullRelease);
  const applicationRelease = host.sign(web2ApplicationReleaseBody(release.body));
  // The plan is signed before the registration, as the Wizard does it.
  const plan: Web2InstallPlan = { schema: "pirate.linux-web2-install-plan/1", generation: 1, installationId, durableScope,
    hostFingerprint, draft: structuredClone(draft), planId: "web2-" + scope.enrollmentId.slice(2), targetDigest,
    releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest,
    enrollment: await authenticateWeb2InstallationAuthorization(authority, draft),
    registrationAuthority: { registrar: authority.registrar, registrarRevision: String(authority.registrarRevision),
      maxSafeBlockAgeSeconds: String(authority.maxSafeBlockAgeSeconds) } };
  const record = host.sign(plan), planDigest = canonicalDigest(plan);
  site.register();
  const { directoryState } = site.f;
  const pin = await site.revisionTwo(template.learning!.contract), second = site.f.directoryRecords[1]!.c;

  const managedBody = verifyRecord(site.f.installed(site.A), trust);
  const slots = { original: service.sign(siteCollectorSelection(configuration)), practice: service.sign(siteCollectorSelection(second)) };
  const managed = { managedTrust: service.trust, managedProfileHash: bytes32(managedBody.managedProfileHash),
    managedProfileGeneration: managedBody.managedProfileGeneration!, registration: managedBody.registration, slots };
  const activation = host.sign(web2PublishingActivationBodyFor({ plan, attachment: site.first,
    managedProfileHash: managed.managedProfileHash, managedProfileGeneration: managed.managedProfileGeneration }));
  const practice = host.sign(web2PrivatePracticeActivationBodyFor({ plan, privatePractice: template, configurationRevision: 2,
    configurationUri: pin.uri, configurationSha256: pin.sha256, activationTransactionHash: keccak256(stringToHex("v3-config-1")) }));
  const admission: Web2HostAdmission = { schema: "pirate.linux-web2-host-admission/1", generation: 1, installationId,
    directoryInstallationId: scope.installationId, communityId: scope.communityId, hostFingerprint, issuedAt: now - 1000,
    expiresAt: now + 3600_000, targetDigest, draftDigest: canonicalDigest(draft), releaseArtifactDigest: artifactDigest, revokedPlanIds: [] };
  const container = { key: "application", id: "1".repeat(64), startedAt: new Date(now - 60_000).toISOString() };
  const activationText = canonical(activation) + "\n", practiceText = canonical(practice) + "\n";
  const files: Record<string, unknown> = {
    "plans/web2-original.json": record,
    "plans/web2-launch.json": { schema: "pirate.linux-web2-launch/1", trust, minimumGeneration: 1, release, applicationRelease,
      currentAdmissionFile, privateRuntimeDirectory: at("run"), maintenanceDirectory: at("maintenance") },
    "plans/web2-start-intent.json": { planId: plan.planId, planDigest, targetDigest, installationId },
    "admission/web2-host-admission.json": host.sign(admission),
    "admission/web2-publishing-activation.json": activationText,
    "admission/web2-private-practice-activation.json": practiceText,
    "plans/web2-publishing-activation-applied.json": { schema: "pirate.web2-publishing-activation-applied/1", planId: plan.planId,
      planDigest, activationDigest: canonicalDigest(activation.body),
      // Practice was applied by a later start of the same container.
      containers: [{ ...container, startedAt: new Date(now - 120_000).toISOString() }] },
    "plans/web2-private-practice-activation-applied.json": { schema: "pirate.web2-private-practice-activation-applied/1",
      planId: plan.planId, planDigest, activationDigest: canonicalDigest(practice.body), containers: [container],
      configurationRevision: 2, activationTransactionHash: practice.body.activationTransactionHash,
      learningRecords: practice.body.learningRecords, restartElapsedMs: 1000, publishingActivationDigest: canonicalDigest(activation.body) },
  };
  for (const [path, value] of Object.entries(files)) await save(path, value);

  // As the launcher builds it: from the files, in the order they were written.
  const saved = async (path: string) => JSON.parse(await readFile(at(path), "utf8"));
  const launch = await saved("plans/web2-launch.json");
  const original = JSON.stringify({ schema: "pirate.web2-native-application-original/1",
    record: await saved("plans/web2-original.json"), release: launch.applicationRelease, trust: launch.trust, durableScope }) + "\n";
  const profile = buildWeb2PrivatePracticeFromPolicy(deployment, durableScope, template)
    .applicationBindings.find(b => b.name === "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON")!.text!;
  // The application compares its original with the one row its setup stored.
  const stored = await web2NativeOriginal(original);
  const row = { original_digest: nativeDigest(stored), original_json: nativeCanonical(stored) };
  const DB = { withSession: () => ({ prepare: (sql: string) => sql,
    batch: async (reads: string[]) => reads.map(sql => ({ results: sql.includes("sqlite_schema") ? [] : [row] })) }) };
  const environment = (bootId: string) => ({ DB, NATIVE_APPLICATION_ORIGINAL_JSON: original,
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: canonical(deployment), WEB2_PUBLISHING_ACTIVATION_JSON: activationText,
    RECOGNITION_PROFILE_JSON: canonical(configuration.policies.recognition), COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: profile,
    NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest: canonicalDigest(practice.body) }),
  }) as unknown as LinuxCommunityEnv;

  // The managed service's side: one challenge, one valid signature for it.
  const challenges = new Set<string>(), selection = slots.practice.body, polls: string[] = [];
  async function managedSite(request: Request) {
    if (request.url === collectorUrl(selection, "/challenge/collect")) {
      const nonce = "0x" + randomBytes(32).toString("hex");
      challenges.add(nonce);
      return Response.json({ nonce, expiresAt: Date.now() + 5000 });
    }
    assert.equal(request.url, collectorUrl(selection, "/collect"));
    const proof = await verifyCollectorProof(selection, "/collect", request.headers);
    assert(proof && challenges.delete(proof.nonce));
    polls.push(proof.nonce);
    return new Response(null, { status: 204 });
  }
  const authorityCall = (input: Request) => new Promise<Response>((resolve, reject) => {
    unixRequest({ socketPath: at("inputs/collector.sock"), path: new URL(input.url).pathname, method: input.method,
      signal: input.signal, agent: false }, res => resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
      status: res.statusCode, headers: { "content-type": res.headers["content-type"]! } }))).on("error", reject).end();
  });
  /** One application start: its boot directory, its loaded texts and its socket. */
  async function boot() {
    const bootId = randomBytes(32).toString("hex"), directory = await mkdtemp(at("run/boot-"));
    await writeFile(join(directory, "web2-original.json"), original, { mode: 0o600 });
    const env = environment(bootId), ready = async () => ({ initialized: true, bootId });
    const startup = startupCollector(), peer = linuxCollectorPeer(true), jobs = new Set<Promise<void>>();
    const wait = (job: Promise<void>) => { jobs.add(job); void job.finally(() => jobs.delete(job)); };
    // Each entry passes the service's listener, as each step of a real poll does.
    const state = { env, bootId, directory, sessions: 0, entries: 0, open: false, pauseMs: 20 };
    const application = async (request: Request) => {
      const route = privateCollectorRequest(request, "application", authorityCall);
      assert(route);
      return peer(route.request, bootId, ready, async (id, signal) => {
        const grant = await route.verify("application", id, signal);
        return { ...grant, expectedStart: siteStart(id, grant.pins), async run(session) {
          state.sessions++;
          state.open = true;
          try {
            while (!session.signal.aborted) {
              await session.enter(async () => {
                state.entries++;
                const reply = await collectorPost(slots.practice.body, web2Publisher, managedSite, "/collect", { signal: session.signal });
                assert.equal(reply.status, 204);
              });
              await delay(state.pauseMs, undefined, { signal: session.signal }).catch(() => {});
            }
          } catch (error) {
            // The product's poll loop also ends quietly once it was revoked.
            if (!session.signal.aborted) throw error;
          } finally { state.open = false; }
        } };
      }, wait);
    };
    const socket = createUnixServer((req, res) => {
      const loss = new AbortController();
      res.once("close", () => loss.abort());
      const incoming = new Request("http://private" + req.url, { method: req.method, signal: loss.signal, duplex: "half",
        headers: { "content-type": req.headers["content-type"]! }, body: Readable.toWeb(req) as ReadableStream<Uint8Array> } as RequestInit);
      void startup(incoming, bootId, ready, application, undefined, wait, authorityCall).then(async reply => {
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.flushHeaders();
        res.end(await reply.text());
      }).catch(() => res.destroy());
    });
    socket.listen(join(directory, "serve.sock"));
    await once(socket, "listening");
    cleanup.unshift(async () => { socket.closeAllConnections(); socket.close(); await Promise.allSettled(jobs); });
    answering = state;
    return state;
  }

  const held = await acquireWeb2ServiceControl(at("control"), installationId, { ownerKind: "web2-service" });
  cleanup.unshift(held.closeControl);
  const evidence = { reads: 0, inspections: 0, alive: true, containers: [container], managed, pins: new Set<string>([pin.sha256,
    managed.registration.body.configurationSha256]), refusal: undefined as Error | undefined };
  const installation: CollectorEvidencePorts["installation"] = {
    async read() {
      evidence.reads++;
      if (evidence.refusal) throw evidence.refusal;
      return readCollectorInstallation({ planDirectory: at("plans"), wizardDirectory: at("plans/wizard"),
        maintenanceDirectory: at("maintenance"), currentAdmissionFile, trust });
    },
    async inspect() {
      evidence.inspections++;
      return { running: structuredClone(evidence.containers), alive: () => evidence.alive };
    },
  };
  // Every chain call waits here while the chain is told not to answer.
  const chain = { pending: 0, silence: undefined as Promise<void> | undefined };
  const client = new Proxy(authority.client, { get(target, name) {
    const call = Reflect.get(target, name) as unknown;
    return typeof call !== "function" ? call : async (...input: unknown[]) => {
      chain.pending++;
      try {
        await chain.silence;
        return await call.apply(target, input);
      } finally { chain.pending--; }
    };
  } });
  const binding = { policy, bootstrap: host.sign({ artifactDigest, sourceDigest }), trust, lease: held.lease,
    chain: { ...authority, client, initialSetup: true } } as unknown as Web2RuntimeBindingInputs;
  const reasons: string[] = [];
  /** The service's own wiring, as the launch calls it. */
  function collect(connected: boolean, times: { retryMs?: number; watchMs?: number; chainMs?: number; viewMs?: number } = {}) {
    const collection = installedCollection({ binding, collector: {
      managed: async () => structuredClone(evidence.managed),
      confirmedPins: async expected => expected.map(e => e.sha256).filter(sha256 => evidence.pins.has(sha256)),
    } }, t.signal, connected, { retryMs: 3600_000, watchMs: 25, chainMs: 250, report: reason => { reasons.push(reason); }, ...times });
    collection.attach(installation);
    cleanup.unshift(() => collection.close().catch(() => {}));
    return collection;
  }
  return { at, save, files, boot, collect, evidence, reasons, readbacks, polls, chain, host, service, site, slots, admission, container,
    activation, launch, managedB: verifyRecord(site.f.installed(site.B), trust), directoryState, socket: at("inputs/collector.sock") };
}
