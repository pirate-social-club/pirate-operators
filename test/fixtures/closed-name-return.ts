// A simulated opened copy. Only the registrar, chain replies and release inputs
// are fixtures. Setup creates the identity and checks the leaf. A disposable issuer signs the policy.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { createServer as tlsServer } from "node:tls";
import { hash } from "../../deploy/linux/backend-state.ts";
import { canonicalDigest, signRecord } from "../../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import { createPhoneKey } from "../../deploy/linux/phone-address.ts";
import { acceptPrimaryApproval, primaryAdmission } from "../../deploy/linux/primary-admission.ts";
import { composeHost, type HostFacts } from "../../deploy/linux/web2-host-compose.ts";
import { hostEnsName } from "../../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../../deploy/linux/web2-host-ens-setup.ts";
import { readWeb2HostIssuerPublic } from "../../deploy/linux/web2-host-issuer.ts";
import { createHostIdentities, createRedirectLeaf, type HostIdentities } from "../../deploy/linux/web2-host-keys.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import { issue } from "./primary-service-key.ts";
import { recordRelease } from "./returned-community.ts";
import { siteIssuer } from "./site-keys.ts";
import { standInMember } from "./stand-in-member.ts";
import { a, h, web2DirectoryFixture } from "./web2-directory.ts";
import { hostServicesFixture } from "./web2-host-setup.ts";
import { loadMigrationAndSchemaPlan } from "./web2-upgrade-installation.ts";

const installationId = "community-example", serverIpv4 = "192.0.2.11";

export async function freshPrimary(t: TestContext, profile: "ordinary" | "private" | "legacy", phones = false) {
  // Phones need a public address. Nothing listens on this one.
  const oldServer = phones ? "192.0.2.10" : "127.0.0.2";
  const privateLive = profile !== "ordinary";
  const root = await mkdtemp(join(tmpdir(), "closed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const opened = join(root, "opened"), target = join(root, "new");
  const put = async (path: string, value: unknown) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, typeof value === "string" || value instanceof Uint8Array ? value : JSON.stringify(value), { mode: 0o600 });
  };
  for (const path of ["setup/public", "keys/roles", "keys/redirect", "state/inputs", "state/wizard", "state/data/db"])
    await mkdir(join(opened, path), { recursive: true, mode: 0o700 });
  for (const path of ["setup/public", "keys", "state/maintenance", "state/data", "state/wizard", "state/plans", "state/service"])
    await mkdir(join(target, path), { recursive: true, mode: 0o700 });
  const keys = siteIssuer();
  for (const [path, value] of Object.entries(keys)) await put(join(opened, path), value);
  const issuer = await readWeb2HostIssuerPublic(join(opened, "keys/issuer"));
  const sign = (body: object) => signRecord(body, issuer.trust, keys["keys/issuer/issuer-ed25519.pkcs8.der"]);
  const hostname = "community.example";
  const readIdentity = (base: string, serviceHash = "2".repeat(64)) => createHostIdentities({ hostname, communityKey: h("d"),
    ...(profile === "private" && { serviceHash }),
    record: join(base, "setup/public"), inputs: join(base, "state/inputs"), roles: join(base, "keys/roles") });
  const original = await readIdentity(opened);
  const leaf = await createRedirectLeaf(join(opened, "keys/redirect"), hostname);
  const plan = await loadMigrationAndSchemaPlan("f".repeat(64),
    { privateDance: true, studyGraderV5: true, liveAfterStudy: true, livePaid: true });
  const migrationPlan = join(root, "migration-plan.json");
  await put(migrationPlan, plan);
  for (const tool of ["docker", "caddy", "ca"]) await put(join(root, tool), tool);
  const sourceHead = "a".repeat(40);
  const release = join(root, "release"), member = phones ? await standInMember(release, sourceHead) : undefined;
  const files: Record<string, string> = Object.fromEntries([...plan.migrations.map(m => ["sql/" + m.name, m.sha256]),
    ["migration-plan.json", hash(JSON.stringify(plan))], ...["application.mjs", "source/services/community-application.ts"]
      .map(name => [name, hash(name)]),
    ...(member ? [["member/inventory.json", member.inventorySha256], ["member/pack-member.mjs", member.packerSha256]] : [])]);
  const bootstrap = { schema: "pirate.linux-web2-bootstrap-release/1", root: release, sourceHead, sourceTree: "b".repeat(40), files,
    artifactDigest: phones ? "0x" + canonicalDigest(files) : h("1"), sourceDigest: h("2"), imageId: "sha256:" + "3".repeat(64) } as unknown as Web2BootstrapRelease;
  const features: HostFacts["features"] = privateLive ? ["live"] : [];
  const services = { ...await hostServicesFixture(original.communityId, features),
    ...(privateLive && { live: { hostWallet: a("9"), gnosisRpcUrls: ["https://one-rpc.example", "https://two-rpc.example"] } }) };
  const factsFor = (base: string, identities: HostIdentities, primary: typeof leaf, ip: string): HostFacts => ({
    schema: "pirate.web2-host-facts/1", installationId, hostname, serverIpv4: ip, primary,
    serviceUser: "pirate", features, ...(base === target && { returning: true as const }),
    paths: { state: join(base, "state"), plans: join(base, "state/plans"), keys: join(base, "keys"),
      runtime: join(base, "runtime"), issuer: join(base, "keys/issuer"), signed: join(base, "keys/signed"),
      systemd: join(base, "units"), canonicalCa: join(root, "ca"), caddy: join(root, "caddy"),
      docker: join(root, "docker"), dockerSocket: join(base, "docker.sock"), tools: root },
    ports: { front: 8789, inner: 8790, upstream: 31443 }, units: { web: "web.service", agent: "agent.service" },
    containerName: "community", network: "a".repeat(64), daemonId: "ENGINE", containerConfig: { User: "1000:1000" },
    ...(privateLive && { playback: { writerHost: "writer.example", gatewayHost: "gateway.example", paidOwner: a("7"),
      privateWriter: { serviceIP: ip, serviceHash: identities.swarmTokenSha256, feedOwner: identities.addresses["live-feed"],
        playbackHash: "3".repeat(64), probeReference: "5".repeat(64), probeSha256: "6".repeat(64) } } }),
  });
  // The first server's page, as setup makes it after the owner's review.
  let page: Pick<HostFacts, "ensMirrorAdmissionFile" | "ensMirrorAdmissionSha256" | "ensMirrorRootCid" | "memberSha256"> = {};
  if (member) {
    const ensName = "community-test.eth", communityId = original.communityId;
    const approved = { schema: "pirate.member-install/1", installationId, canonicalOrigin: "https://" + hostname,
      expectedCommunityId: communityId, ens: ensName, generation: 2, ...member,
      phone: { ipv4: oldServer, publicKey: await createPhoneKey(join(opened, "state/ingress-data")), revision: 2,
        origins: ["https://" + ensName, "https://" + ensName + ".limo"] } };
    await put(join(root, "bootstrap.json"), bootstrap);
    await mkdir(join(opened, "keys/ens"), { mode: 0o700 });
    const made = await prepareHostEns({ installationId, hostname, ensName, communityId, release, hostnameMode: "hns-primary",
      bootstrap: join(root, "bootstrap.json"), issuerDir: join(opened, "keys/issuer"), directory: join(opened, "keys/ens"),
      member: sign(approved) }, request => hostEnsName(request, async () => ({ kind: "none" })));
    assert(made.state === "ready");
    page = { ensMirrorAdmissionFile: made.admissionFile, ensMirrorAdmissionSha256: hash(await readFile(made.admissionFile)),
      ensMirrorRootCid: made.rootCid, memberSha256: canonicalDigest(approved) };
  }
  const inputs = { services, issuer, bootstrap, now: Date.now(), firstSetup: privateLive };
  const fresh = { ...inputs, facts: { ...factsFor(opened, original, leaf, oldServer), ...page }, identities: original };
  const replacement = (primary: typeof leaf, identities: HostIdentities) =>
    ({ ...inputs, identities, facts: factsFor(target, identities, primary, serverIpv4) });
  return { fresh, replacement, opened, target, put, sign, hostname, leaf, plan, migrationPlan, sourceHead, readIdentity,
    oldServer, bootstrap, bootstrapFile: join(root, "bootstrap.json") };
}

export async function closedCopy(t: TestContext, privateLive: boolean, phones = false) {
  const { fresh, replacement, opened, target, put, sign, hostname, leaf, plan, migrationPlan, sourceHead, readIdentity,
    oldServer, bootstrap, bootstrapFile } = await freshPrimary(t, privateLive ? "private" : "ordinary", phones);
  const { identities: original, issuer } = fresh;
  const { provision } = await composeHost(fresh);
  const policy = provision.bindingPolicyBody;
  await put(join(opened, "state/service/service-secrets/backend.json"), { bindingPolicy: sign(policy),
    ...(phones && { ensMirrorAdmissionFile: fresh.facts.ensMirrorAdmissionFile }) });
  await put(join(opened, "state/service/web2-local-installation.json"), { release: phones ? sign(bootstrap) : { body: { sourceHead } } });

  // As in community-copy, keep the signed native original so the final
  // transaction check runs against the same community as placement.
  const { config, profile, records } = await web2DirectoryFixture(1, "", undefined,
    { chainId: 6343, controller: a("8"), publisher: original.addresses.publisher as `0x${string}` });
  const directoryProfile = web2ProfileDocument(profile), origin = config.app.origin, name = config.app.label;
  const ids = { communityId: directoryProfile.communityId, installationId: directoryProfile.installationId, enrollmentId: h("9") };
  assert.equal(ids.communityId, original.communityId);
  assert.equal(origin, policy.origin);
  const approval = { schema: "pirate.hns-primary-approval/1", origin, ...ids, ipv4: oldServer, ipv6: null,
    hostFingerprint: policy.hostFingerprint, spkiSha256: leaf.allowedSpkiSha256[0], issuedAt: 1700000000, sequence: 4 };
  await acceptPrimaryApproval(policy.ingress, ids, issue(approval));
  assert.equal(await primaryAdmission(policy.ingress, ids, true), null);
  const transactionHash = h("8");
  const draft = linuxWeb2DraftFrom({ schema: "pirate.linux-web2-draft/1", name, origin, configuration: config,
    deployment: { schema: "pirate.community-deployment/2", name, origin, directoryProfile,
      planId: "b".repeat(64), postingPeriod: "60", rpcUrl: "https://rpc.example", ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://hosted.example", posts: { address: config.postsContract, runtimeCodeHash: h("4"), deploymentBlock: "1" },
      freshness: { maxSafeBlockAgeSeconds: "600" } },
    enrollment: { schema: "pirate.hosted-enrollment-status/1", ...ids, profile: directoryProfile,
      configurationUri: records[0]!.pin.uri, operations: [{ kind: "registration", state: "consumed", transactionHash, receipt: null }] } });
  await put(join(opened, "state/wizard/web2-wizard-original.json"),
    { schema: "pirate.web2-wizard-original/1", revision: 1, enrollment: draft.enrollment });
  const durableScope = original.durableScope;
  const native = (hostFingerprint: string) => ({
    schema: "pirate.web2-native-application-original/1", durableScope, trust: issuer.trust,
    record: sign({ schema: "pirate.linux-web2-install-plan/1", planId: "web2-" + ids.enrollmentId.slice(2),
      installationId, durableScope, generation: 1, draft, hostFingerprint, targetDigest: "3".repeat(64),
      releaseArtifactDigest: h("1"), releaseSourceDigest: h("2"),
      enrollment: { schema: "pirate.linux-web2-enrollment-evidence/1", transactionHash, registrationBlock: "51",
        registrationBlockHash: h("7"), configurationRevision: 1, configurationSha256: "4".repeat(64) },
      registrationAuthority: { registrar: a("1"), registrarRevision: "3", maxSafeBlockAgeSeconds: "600" } }),
    release: sign({ schema: "pirate.complete-linux-web2-release/1", artifactDigest: h("1"), sourceDigest: h("2"),
      graph: { installationId, durableScope, directoryRuntimeBinding: nativeCanonical(draft.deployment) } }),
  });
  const saved = native(policy.hostFingerprint), originalDigest = nativeDigest(saved);
  const dbPath = join(opened, "state/data/db/community.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE application_identity(id INTEGER); CREATE TABLE native_application_original(singleton INTEGER,original_digest TEXT,original_json TEXT)");
    // Every installed database has this table since migration 0008. Without it the return marker is unreadable.
    db.exec("CREATE TABLE karaoke_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").run(originalDigest, nativeCanonical(saved));
    await recordRelease(db, plan);
  } finally { db.close(); }
  await chmod(dbPath, 0o600);

  const reads: string[] = [], methods: string[] = [];
  const rpc = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    methods.push(method);
    if (method === "eth_getTransactionCount") reads.push(params[0]);
    else assert.equal(method, "eth_chainId");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id, jsonrpc: "2.0", result: method === "eth_chainId" ? "0x" + (6343).toString(16) : "0x5" }));
  });
  rpc.listen(0, "127.0.0.1");
  await once(rpc, "listening");
  t.after(() => { rpc.close(); rpc.closeAllConnections(); });
  const address = rpc.address();
  assert(address && typeof address !== "string");
  const savedProvision = join(opened, "setup/public/host-0123456789abcdef/provision.json");
  await put(savedProvision,
    { ...provision, rpcTransportUrl: "http://127.0.0.1:" + address.port });
  const copySha256 = hash("simulated copy " + originalDigest);
  await put(join(opened, "copy-sha256"), copySha256);
  const prior = tlsServer({ key: await readFile(leaf.tlsKeyFile), cert: await readFile(leaf.tlsCertFile) });
  prior.listen(0, "127.0.0.2");
  await once(prior, "listening");
  t.after(() => { if (prior.listening) prior.close(); });
  const listener = prior.address();
  assert(listener && typeof listener !== "string");
  const look = { port: listener.port, ...(phones && { timeoutMs: 100 }), addresses: async () => assert.fail("no public lookup for a primary") };
  const request = { opened, hostname, oldServer, serverIpv4, copySha256, migrationPlan, sourceHead, machine: { daemonId: "ENGINE", installationId },
    keys: join(target, "keys"), setup: join(target, "setup"), state: join(target, "state") };
  return { request, look, prior, reads, methods, leaf, approval, ids, original, policy, plan, originalDigest, put,
    fresh, replacement, savedProvision, bootstrap, bootstrapFile,
    nativePlan: (fingerprint: string) => nativeCanonical(native(fingerprint)),
    sign,
    async moved(primary: typeof leaf, serviceHash?: string) {
      return replacement(primary, await readIdentity(target, serviceHash));
    } };
}
