/** A site that came back posts a song. The copy, the return, the key agent, the
 * delivery of the publishing credential, the site's own pin service and the posts
 * contract on a local chain are the real ones. The managed service is a stand-in
 * that knows the credential; Filebase and the recognition provider are too.
 * Ways to fail: the return leaves out what the key agent asks for, so the site
 * starts and nobody can post; the credential is given out without the approval;
 * a packet that nobody had approved comes back alone and shuts out every later one;
 * a grant with the largest limits of an older release no longer posts. */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import { readPublicKey } from "../deploy/linux/community-copy-format.ts";
import { writeCommunityCopy } from "../deploy/linux/community-copy.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { canonicalPublicKeyIdentity, readPrivateJSON, signRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import { acceptImport, attendedCommand, firstImport, type AttendedReceiver } from "../deploy/linux/web2-attended-import.ts";
import { createWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import type { Web2PublishingAttachment } from "../deploy/linux/web2-operator-inputs.ts";
import { createKey, openCopy } from "../harness/community-copy.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { planDocument, policyDocument, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { OLD_LARGEST_LIMITS } from "./fixtures/old-publishing-limits.ts";
import { siteAddresses, siteKeys } from "./fixtures/site-keys.ts";
import { web2Publisher } from "./fixtures/web2-first-song-chain.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const PUBLISHER = "11".repeat(32); // The public test key of the song fixture.
const APPROVAL = ["request", "proof"].map((name) => `service/service-secrets/managed-inputs.json.attended-${name}`);

/** The site that posts songs is lost after its first installation and comes back.
 * Without `approved` the copy is made before the owner approved the staged packet. */
async function returnedSite(t: TestContext, { approved = true } = {}) {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true, limits: OLD_LARGEST_LIMITS });
  t.after(f.close);
  const root = await realpath(await mkdtemp(join(tmpdir(), "back-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const at = (...path: string[]) => join(root, ...path);
  const put = async (path: string, value: string | Uint8Array | object) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, typeof value === "string" || value instanceof Uint8Array ? value : JSON.stringify(value), { mode: 0o600 });
  };
  const { chain } = f, { env, deployment } = f.application;
  const { selection } = JSON.parse(env.WEB2_PUBLISHING_ATTACHMENT_JSON!) as Web2PublishingAttachment;
  const installationId = selection.scope.hostInstallationId, managedInputsFile = at("state/service/service-secrets/managed-inputs.json");

  // What setup made on the first server.
  const pair = generateKeyPairSync("ed25519"), issuer = pair.privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = { keyId: "returned-site", spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const credential = randomBytes(32).toString("base64url");
  for (const [path, value] of Object.entries(siteKeys)) await put(at(path), value);
  await put(at("keys/roles/publisher.bin"), Buffer.from(PUBLISHER, "hex"));
  await put(at("state/inputs/publisher.hex"), "0x" + PUBLISHER);
  await put(at("keys/roles/service-auth.txt"), credential);
  await put(at("keys/issuer/issuer-ed25519.pkcs8.der"), issuer);
  await put(at("keys/issuer/issuer-public.json"), { trust, issuerDigest: canonicalPublicKeyIdentity(trust) });
  await put(at("state/inputs/upstream-ca.crt"), "certificate");
  await put(at("state/wizard/web2-wizard-original.json"), { schema: "pirate.web2-wizard-original/1", revision: 1, phase: "running",
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] } });
  await put(at("setup/public/identities.json"), { addresses: { ...siteAddresses, publisher: web2Publisher.address.toLowerCase() } });
  await put(at("setup/public/host-0123456789abcdef/provision.json"), {});
  await mkdir(at("state/data/db"), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(at("state/data/db/community.sqlite"));
  db.exec("CREATE TABLE native_application_original(id); CREATE TABLE application_identity(id)");
  db.close();
  await chmod(at("state/data/db/community.sqlite"), 0o600);

  // The agent of one server, as setup configures it for the publishing credential.
  const openAgent = async (name: string) => {
    const [operation, directory] = [at(name, "op"), at(name, "a")];
    for (const path of [operation, directory]) await mkdir(path, { recursive: true, mode: 0o700 });
    const lease = await acquireOperation(operation, "returned-site", installationId, { purpose: name }, (await processIdentity(process.pid))!.pidNamespace);
    const authenticationKey = randomBytes(32), socket = join(directory, "k.sock");
    const agent = await startManagedKeyAgent({ socket, directory, installationId, authenticationKey, lease, keys: [
      { ref: "publisher", generation: 1, path: at("keys/roles/publisher.bin"), bytes: 32 },
      { ref: "service-auth", generation: 1, path: at("keys/roles/service-auth.txt"), bytes: 43, attended: { managedInputsFile, inputsTrust: trust } },
    ], signingKeyFile: at("keys/issuer/issuer-ed25519.pkcs8.der"), trust, permittedProfileDigests: new Set(), capturedRoots: [at("state")] });
    const channel = await createManagedKeyClient({ socket, installationId, authenticationKey, lease });
    return { lease, channel, close: async () => { channel.dispose(); await agent.close(); } };
  };

  // The operator delivered the publishing inputs, and the first server took them.
  const custody = { keyReference: "publisher", generation: 1, installationId, publisher: selection.scope.publisher };
  const { plan, rawTransaction, transactionHash } = chain.original;
  const registration: ManagedPublishingRegistration = { schema: "pirate.managed-publishing-registration/1", issuerKeyId: trust.keyId,
    admissionReference: selection.admissionReference, serviceOrigin: deployment.managedOrigin, scope: selection.scope, grant: selection.grant,
    deployment, configurationSha256: hashJson(f.application.configuration()),
    registrationOriginal: { plan: planDocument(plan), rawTransaction, transactionHash },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "service-auth", generation: 1, sha256: hashText(credential) },
    moderation: { budgetPeriod: "returned-site", requestCap: 8 } };
  const { directory, directoryCodeHash, directoryAbiSha256, sourceCommit, deploymentBlock } = chain.profile;
  const policy: HostedPolicy = { schema: "pirate.hosted-enrollment-policy/1", pilotId: "returned-site", serviceOrigin: "https://enrollment.example",
    deployment: { schema: "pirate.web2-directory/3", chainId: 6343, directory, directoryCodeHash, directoryAbiSha256, sourceCommit, deploymentBlock },
    registrar: plan.registrar, funder: plan.registrar, registrarRevision: "1", noticeSha256: hashText("notice"),
    inviteMaxSeconds: 1800, challengeSeconds: 600, maxSafeBlockAgeSeconds: 600, broadcastRetrySeconds: 10, maxBroadcastAttempts: 2,
    registrationGas: "3000000", topupGas: "50000", maxFeePerGas: "2000000000", maxPriorityFeePerGas: "1000000", extraFeeCeiling: "0", extraFeeField: "none",
    globalCeiling: "1000000000000000000", communityCeiling: "500000000000000000", recipientCeiling: "200000000000000000",
    controllerInitialWei: "10000000000000000", publisherInitialWei: "10000000000000000" };
  const record = signRecord<InstalledWeb2ManagedServiceInputs>({ schema: "pirate.linux-web2-managed-service-inputs/1", installationId, serviceTrust: trust,
    registration: signRecord(registration, trust, issuer), publisherPolicy: policyDocument(policy),
    managedProfileHash: hashText("profile"), managedProfileGeneration: 1 }, trust, issuer);
  const packet = { commitment: hashText("install"), initialized: hashText("initialized"), record }, sealDigest = hashJson(packet);
  const receiver: AttendedReceiver = { schema: "pirate.attended-managed-import/1", installationId, inputsTrust: trust, managedInputsFile,
    credential: registration.credential, planDigest: "a".repeat(64), registrationHash: transactionHash, sealDigest };
  const gate = { managedInputsFile, inputsTrust: trust }, sealed = at("sealed.json");
  await put(sealed, canonical(packet));
  await mkdir(dirname(managedInputsFile), { recursive: true, mode: 0o700 });
  const first = await openAgent("one");
  await attendedCommand("stage-attended", receiver, hashJson(receiver), sealed, sealDigest);
  const accept = async (agent: typeof first) =>
    acceptImport((await firstImport(gate, installationId))!, agent.lease, agent.channel.attestImport);
  if (approved) await accept(first);
  await first.close();

  // The server is lost. Its copy goes to a new one, in the same folders.
  const { privateKey, publicKey } = await createKey(at("copy-key")), copy = at("a.copy"), opened = at("opened");
  await writeCommunityCopy({ site: "returned-site", publicKey: readPublicKey(await readFile(publicKey)), out: createWriteStream(copy),
    state: at("state"), keys: at("keys"), setup: at("setup"), steps: Buffer.from("{}"), policy: { keys: [], tokens: [] },
    readSpace: async () => ({ device: 1, free: 2 ** 50 }) });
  for (const name of ["state", "keys", "setup"]) await rm(at(name), { recursive: true });
  await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
  for (const path of ["state/maintenance", "state/data", "state/plans", "state/wizard", "state/service/service-secrets", "state/inputs", "keys", "setup/public"])
    await mkdir(at(path), { recursive: true, mode: 0o700 });
  await chmod(at("setup"), 0o755); // As setup makes it.
  await placeCommunityReturn({ opened, copySha256: "a".repeat(64), state: at("state"), keys: at("keys"), setup: at("setup") });

  // Before each file of a post the site asks the managed service, with the credential, if it may still publish.
  const second = await openAgent("two");
  t.after(second.close);
  if (!approved) {
    // The new server has another plan, so the operator delivers a packet for that one.
    const next = { ...receiver, planDigest: "b".repeat(64) };
    await attendedCommand("stage-attended", next, hashJson(next), sealed, sealDigest);
    await accept(second);
  }
  const installed = () => readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(managedInputsFile);
  const { managedGrant } = await createWeb2ManagedServiceInputs({ record: await installed(), trust, key: second.channel, lease: second.lease,
    now: () => Math.floor(Date.now() / 1000), currentInstalled: installed, transport: async (request) => {
      if (request.headers.get("authorization") !== "Bearer " + credential) return new Response(null, { status: 401 });
      return new Response(canonical({ selectionDigest: selection.selectionDigest, grantDigest: selection.grant.sha256,
        admissionReference: selection.admissionReference, state: "attached" }), { headers: { "content-type": "application/json" } });
    } });
  const asked: string[] = [];
  f.pinner.grantCheck = async () => {
    try { asked.push((await managedGrant.reconcile(selection.selectionDigest)).state); }
    catch (error) { asked.push((error as Error).message); throw error; }
  };
  return { f, asked, at };
}

test("a site that came back posts with the credential of its own key agent", { timeout: 240_000 }, async (t) => {
  const { f, asked } = await returnedSite(t);
  const song = await f.publish(await f.login());
  assert.equal(song.job.phase, "published");
  await f.assertPublicSong(song);
  assert(asked.length > 0 && asked.every((state) => state === "attached"), JSON.stringify(asked));
  assert.equal(f.chain.broadcastTransactions.length, 1);
  // The song was charged to the numbers that the owner had signed.
  const { results } = await f.application.db.prepare("SELECT asset,ceiling FROM spending_budgets WHERE scope LIKE 'owner:%'").all<{ asset: string; ceiling: string }>();
  assert.deepEqual(Object.fromEntries(results.map((row) => [row.asset, row.ceiling])), { songs: "100000", pin_adds: "1000000",
    pin_bytes: "109951162777600", recognition_requests: "1000000", post_fee_wei: "10000000000000000000" });
});

test("a site whose copy has a packet without an approval takes the next packet and posts", { timeout: 240_000 }, async (t) => {
  const { f, asked, at } = await returnedSite(t, { approved: false });
  const request = JSON.parse(await readFile(at("state/returned/state", APPROVAL[0]!), "utf8")) as { receiver: AttendedReceiver };
  assert.equal(request.receiver.planDigest, "a".repeat(64), "the old packet is only kept");
  assert.equal((await f.publish(await f.login())).job.phase, "published");
  assert(asked.length > 0 && asked.every((state) => state === "attached"), JSON.stringify(asked));
});

test("without the approval beside the inputs the key agent keeps the credential, and nothing is posted", { timeout: 240_000 }, async (t) => {
  const { f, asked, at } = await returnedSite(t);
  // Where a return left them before.
  for (const path of APPROVAL) {
    await mkdir(dirname(at("state/returned/state", path)), { recursive: true, mode: 0o700 });
    await rename(at("state", path), at("state/returned/state", path));
  }
  // The site tries again and again. Three refusals are enough here.
  const deliver = async (_: string, run: () => Promise<void>) => {
    await run();
    if (asked.length >= 3) throw new Error("refused three times");
  };
  await assert.rejects(f.publish(await f.login(), { deliver }), /refused three times/);
  assert(asked.length > 0 && asked.every((state) => /install_handover_required/.test(state)), JSON.stringify(asked));
  assert.deepEqual([f.effects.pinAdds, f.chain.broadcastTransactions.length], [0, 0]);
});
