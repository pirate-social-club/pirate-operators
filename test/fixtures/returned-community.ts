/** A site in the folders that setup gives it is lost, and its encrypted copy is
 * placed and permitted on a new server, with the real tools. */
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import dns from "node:dns/promises";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { writeCommunityCopy } from "../../deploy/linux/community-copy.ts";
import { readPublicKey } from "../../deploy/linux/community-copy-format.ts";
import type { CopiedLearning } from "../../deploy/linux/community-return-names.ts";
import type { ReturnMigrationPlan } from "../../deploy/linux/community-return-plan.ts";
import { selectWeb2PrivateDance, validateWeb2SchemaPlan } from "../../deploy/linux/web2-initialization.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, signRecord, type TrustAnchor } from "../../deploy/linux/installed-records.ts";
import { permitHostReturn, placeHostReturn } from "../../deploy/linux/web2-host-return.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { createKey, openCopy } from "../../harness/community-copy.ts";

/** Nobody has the site's hostname now. The service asks the system's resolver. */
export async function nobodyAnswers() {
  const server = createSocket("udp4", (query, from) => {
    const answer = Buffer.from(query);
    answer.writeUInt16BE(0x8183, 2); // No such name.
    server.send(answer, from.port, from.address);
  });
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  const resolvers = dns.getServers();
  dns.setServers([`127.0.0.1:${server.address().port}`]);
  return () => { dns.setServers(resolvers); server.close(); };
}

/** What a release writes about its tables into the community's database. */
export async function recordRelease(db: DatabaseSync, plan: ReturnMigrationPlan) {
  db.exec("CREATE TABLE _pirate_linux_migrations(ordinal INTEGER,name TEXT,sha256 TEXT); CREATE TABLE _pirate_web2_schema(singleton INTEGER,manifest_sha256 TEXT)");
  for (const [i, { name, sha256 }] of plan.migrations.entries()) db.prepare("INSERT INTO _pirate_linux_migrations VALUES(?,?,?)").run(i + 1, name, sha256);
  const { manifestSha256 } = await validateWeb2SchemaPlan(plan.web2Schema, { privateDance: selectWeb2PrivateDance(plan.migrations) });
  db.prepare("INSERT INTO _pirate_web2_schema VALUES(1,?)").run(manifestSha256);
}

/** The practice settings that setup's `composeHost` makes for a site that comes back. The services
 * file gives the same ones again, but the release and the window are new, unless the copy names others. */
export function composedPractice(policy: Web2RuntimeBindingPolicy, placed: { learning?: CopiedLearning }) {
  const composed = structuredClone(policy);
  for (const { learning } of [composed.privatePractice, composed.privatePracticeTemplate].filter((row) => row !== undefined))
    if (learning) {
      const from = Math.floor(Date.now() / 1000) - 60, until = from + 86_400;
      learning.releaseHash = placed.learning?.releaseHash ?? policy.bootstrapArtifactDigest;
      Object.assign(learning.karaokeOperator, { quoteValidFrom: from, quoteValidUntil: until, cutoff: until }, placed.learning?.window);
    }
  return composed;
}

const FOLDERS = ["data", "plans", "admission", "wizard", "inputs", "service"];

/** Returns the policy that setup makes on the new server. It names the new
 * machine; what the community chose stays. */
export async function returnToNewServer(site: {
  root: string; hostname: string; trust: TrustAnchor; rpcUrl: string;
  addresses: Record<"publisher" | "operator" | "live-feed", string>;
  policy: Web2RuntimeBindingPolicy;
  machine: Pick<Web2RuntimeBindingPolicy["target"], "daemonId" | "docker" | "dockerSha256" | "resourceDirectory" | "outputDirectory">;
}) {
  const { root, policy } = site, lost = (...path: string[]) => join(root, "lost", ...path);
  const put = async (path: string, value: unknown) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, typeof value === "string" || value instanceof Uint8Array ? value : JSON.stringify(value), { mode: 0o600 });
  };
  const probes = await readFile(policy.graph.probePlanFile, "utf8");
  await mkdir(lost("state"), { recursive: true, mode: 0o700 });
  for (const name of FOLDERS) await rename(join(root, name), lost("state", name));
  await rename(join(root, "keys"), lost("keys"));
  await promisify(execFile)("chmod", ["-R", "go-rwx", lost()]);
  const publisher = Buffer.from((await readFile(lost("state/inputs/publisher.hex"), "utf8")).slice(2), "hex");
  for (const [name, value] of [["keys/roles/channel.bin", Buffer.alloc(32, 1)], ["keys/roles/media.bin", Buffer.alloc(32, 2)],
    ["keys/roles/publisher.bin", publisher], ["state/inputs/upstream-ca.crt", "certificate"]] as const)
    await access(lost(name)).catch(() => put(lost(name), value));
  await put(lost("keys/issuer/issuer-public.json"), { schema: "pirate.web2-host-issuer-public/1", trust: site.trust,
    issuerDigest: canonicalPublicKeyIdentity(site.trust) });
  await put(lost("setup/public/identities.json"), { hostname: site.hostname, addresses: site.addresses,
    upstreamCaSha256: createHash("sha256").update(await readFile(lost("state/inputs/upstream-ca.crt"))).digest("hex") });
  await put(lost("setup/public/host-0123456789abcdef/provision.json"), { dns: { serverIpv4: "127.0.0.4" }, rpcTransportUrl: site.rpcUrl });
  await put(lost("state/service/service-secrets/backend.json"), { bindingPolicy: signRecord(policy, site.trust,
    await readFile(lost("keys/issuer/issuer-ed25519.pkcs8.der"))) });

  const { privateKey, publicKey } = await createKey(join(root, "copy-key")), copy = join(root, "a.copy"), opened = join(root, "opened");
  const written = await writeCommunityCopy({ site: policy.installationId, publicKey: readPublicKey(await readFile(publicKey)),
    out: createWriteStream(copy), state: lost("state"), keys: lost("keys"), setup: lost("setup"), steps: Buffer.from("{}"),
    policy: { keys: [], tokens: [] }, readSpace: async () => ({ device: 1, free: 2 ** 50 }) });
  assert.deepEqual(written.notComplete, []);
  await rm(lost(), { recursive: true });
  await openCopy({ copy, privateKeyFile: privateKey, folder: opened });

  // Setup on the new server.
  const target = { ...policy.target, ...site.machine }, { maintenanceDirectory, resourceDirectory, outputDirectory } = target;
  await rm(maintenanceDirectory, { recursive: true });
  for (const path of [...FOLDERS.map((name) => join(root, name)), join(root, "service/service-secrets"), join(root, "keys"), join(root, "setup/public"),
    maintenanceDirectory, resourceDirectory, outputDirectory, ...Object.values(policy.graph.stateRoots),
    ...["operator", "dance-renderer", "telegram"].map((name) => join(root, "data", name))])
    await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(join(root, "setup"), 0o755); // As setup makes it.
  await put(policy.graph.probePlanFile, probes);
  const copySha256 = "a".repeat(64);
  await put(join(opened, "copy-sha256"), copySha256 + "\n"); // The receiving script does it.
  const placed = await placeHostReturn({ opened, copySha256, state: root, keys: join(root, "keys"), setup: join(root, "setup"),
    hostname: site.hostname, serverIpv4: "127.0.0.9", oldServer: "127.0.0.4", migrationPlan: policy.graph.migrationPlanFile });
  assert("placed" in placed);
  const now = Date.now(), body: Web2RuntimeBindingPolicy = { ...composedPractice(policy, placed), target, issuedAt: now - 60_000, expiresAt: now + 86_400_000,
    hostFingerprint: canonicalDigest({ machineId: (await readFile("/etc/machine-id", "utf8")).trim(), daemonId: target.daemonId,
      installationId: policy.installationId, stateRoot: target.stateRoot }) };
  await put(join(root, "provision.json"), { bindingPolicyBody: body });
  await permitHostReturn({ state: root, plans: policy.bindingDirectory, issuerDir: join(root, "keys/issuer"), provision: join(root, "provision.json") });
  // Setup read the accounts some minutes before the owner is ready.
  const file = join(root, "returned/site.json"), read = JSON.parse(await readFile(file, "utf8"));
  await put(file, { ...read, readAt: read.readAt - 600_000 });
  return body;
}
