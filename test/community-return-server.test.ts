/** A community comes back on a server where root runs setup and account 1000 runs its
 * commands, in the folders that setup makes. Ways to fail: a command refuses a folder
 * for its owner or its mode; the service account cannot read what root received; what
 * is placed is open to others or belongs to root, so the service or setup's own later
 * steps cannot use it; an opened copy that was refused once cannot be used again; a
 * copy of another release is placed, or the operator is not told which one it needs; the
 * Handshake name gets a new key, or one that the service cannot read. */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { readPublicKey } from "../deploy/linux/community-copy-format.ts";
import { writeCommunityCopy } from "../deploy/linux/community-copy.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { readWeb2HostIssuerPublic, withIssuerKey } from "../deploy/linux/web2-host-issuer.ts";
import { hostRedirect } from "../deploy/linux/web2-host-keys.ts";
import { createKey } from "../harness/community-copy.ts";
import { sendReturn } from "../harness/community-return.ts";
import { recordRelease } from "./fixtures/returned-community.ts";
import { loadMigrationAndSchemaPlan } from "./fixtures/web2-upgrade-installation.ts";

const checkout = join(import.meta.dirname, ".."), run = promisify(execFile);
const HOSTNAME = "community.example", SITE = "community-example", SERVICE = 1000, OLD = "203.0.113.5";

test("setup brings a copy back as root and the service account, in the folders that it makes", {
  timeout: 240_000, skip: process.getuid!() !== 0 && "needs root, as on the server",
}, async (t) => {
  const top = await mkdtemp("/var/tmp/community-return-"); // The service account cannot enter root's temporary folder.
  t.after(() => rm(top, { recursive: true, force: true }));
  await chmod(top, 0o755);
  // Nobody has the hostname now, and the chain knows the accounts.
  const names = createSocket("udp4", (query, from) => {
    const answer = Buffer.from(query);
    answer.writeUInt16BE(0x8183, 2); // No such name.
    names.send(answer, from.port, from.address);
  });
  names.bind(53, "127.0.0.77");
  await once(names, "listening");
  t.after(() => names.close());
  await writeFile(join(top, "resolv.conf"), "nameserver 127.0.0.77\n");
  let chain = 6343;
  const rpc = createServer(async (request, response) => {
    let text = "";
    for await (const part of request) text += part;
    const { id, method } = JSON.parse(text) as { id: number; method: string };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x" + (method === "eth_chainId" ? chain : 5).toString(16) }));
  });
  await new Promise<void>((done) => rpc.listen(0, "127.0.0.1", done));
  t.after(() => { rpc.close(); rpc.closeAllConnections(); });

  /** One server: its /var/lib stays between commands, and nothing else of the test host changes. */
  const server = async (name: string) => {
    const lib = join(top, name), enter = join(top, name + "-run");
    await mkdir(lib);
    await copyFile(process.execPath, join(lib, "node"));
    await chmod(join(lib, "node"), 0o755);
    await writeFile(enter, `#!/bin/bash
export COMMAND="\${@: -1}"
exec unshare --mount bash -ec '
  mount --bind ${checkout} /mnt
  mount --bind ${top}/resolv.conf /etc/resolv.conf
  mount --bind ${lib} /var/lib
  eval "\${COMMAND#sudo -n }"'
`, { mode: 0o700 });
    const setup = async (choices: object, ...more: string[]) => {
      await writeFile(join(lib, "choices.json"), JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: HOSTNAME,
        features: [], serviceUser: "pirate", shipment: { directory: "/var/lib/none", sha256: "1".repeat(64) }, ...choices }));
      const { stdout, stderr } = await run(enter, [["/usr/bin/python3 -I -B /mnt/test/fixtures/web2-return-server.py /var/lib/choices.json", ...more].join(" ")])
        .catch((error: { stdout: string; stderr: string }) => error);
      return JSON.parse((stderr.trim() || stdout.trim()).split("\n").at(-1)!) as Record<string, unknown>;
    };
    return { lib, enter, setup, state: join(lib, "pirate-web2", SITE), keys: join(lib, "pirate-web2-keys", SITE), root: join(lib, "pirate-web2-setup", SITE) };
  };
  const reached = { status: "reached_measure" };

  // The server that will be lost gets its keys from setup. The site's own work is added.
  const old = await server("old");
  assert.deepEqual(await old.setup({ serverIpv4: OLD }, "--without-comments"), reached);
  const identities = JSON.parse(await readFile(join(old.root, "public/identities.json"), "utf8"));
  const put = async (path: string, value: unknown) => {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, JSON.stringify(value));
  };
  await put(join(old.root, "public/host-0123456789abcdef/provision.json"), { dns: { serverIpv4: OLD },
    rpcTransportUrl: `http://127.0.0.1:${(rpc.address() as { port: number }).port}` });
  await put(join(old.state, "wizard/web2-wizard-original.json"), { schema: "pirate.web2-wizard-original/1", revision: 1,
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] } });
  await mkdir(join(old.state, "data/db/x"), { recursive: true });
  const db = new DatabaseSync(join(old.state, "data/db/x/community.sqlite"));
  db.exec("CREATE TABLE application_identity(id INTEGER); CREATE TABLE native_application_original(singleton INTEGER,original_digest TEXT,original_json TEXT)");
  db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").run("d".repeat(64),
    JSON.stringify({ record: { body: { draft: { enrollment: { communityId: identities.communityId } } } } }));
  const plan = await loadMigrationAndSchemaPlan("f".repeat(64), { privateDance: true });
  await recordRelease(db, plan);
  db.close();
  await put(join(old.state, "service/web2-local-installation.json"), { release: { body: { sourceHead: "4".repeat(40) } } });
  // Upgrades added the Handshake name and raised speech units, so only the signed policy tells them.
  const speechUnits = { speechDailyUnits: 90, speechGuestDailyUnits: 5 }, kept = { releaseHash: "0x" + "7".repeat(64),
    window: { quoteValidFrom: 1_700_000_000, quoteValidUntil: 2_000_000_000, cutoff: 2_000_000_000 } },
    learning = { releaseHash: kept.releaseHash, karaokeOperator: kept.window, speechBudget: { className: "SpeechBudget" },
    speechAdmission: { dailyUnits: 50, websiteStudyReservedUnits: 10, telegramTrialUnits: 0, perAccountDailyUnits: 5 } };
  execFileSync("chown", ["-R", "0:0", old.keys]);
  await mkdir(join(old.keys, "redirects"), { mode: 0o700 });
  const leaf = await hostRedirect(join(old.keys, "redirects"), "club.18p"), issuer = await readWeb2HostIssuerPublic(join(old.keys, "issuer"));
  await withIssuerKey(join(old.keys, "issuer"), issuer, (key) => put(join(old.state, "service/service-secrets/backend.json"), {
    bindingPolicy: signRecord({ installationId: SITE, origin: "https://" + HOSTNAME,
      ingress: { tls: { kind: "public-acme", directory: "https://acme.example/directory" }, hnsRedirect: leaf },
      privatePracticeTemplate: { learning }, ...speechUnits }, issuer.trust, key) }));
  // community-copy.test.ts copies as the service account. Here the test, as root, writes the copy.
  execFileSync("chown", ["-R", "0:0", old.state, old.keys]);
  const { privateKey, publicKey } = await createKey(join(top, "copy-key")), copy = join(top, "a.copy");
  await writeCommunityCopy({ site: SITE, publicKey: readPublicKey(await readFile(publicKey)), out: createWriteStream(copy),
    state: old.state, keys: old.keys, setup: old.root, steps: await readFile(join(old.root, "steps.json")),
    policy: { keys: ["publisher.hex", "operator.hex", "live-feed.hex", "readback.key", "server.key", "server.crt"].map((name) => join(old.state, "inputs", name)),
      tokens: [join(old.state, "inputs/swarm-auth.txt")] }, readSpace: async () => ({ device: 1, free: 2 ** 50 }) });
  await rm(old.lib, { recursive: true });

  const next = await server("new");
  const { returning, release } = await sendReturn({ copy, privateKeyFile: privateKey, work: join(top, "work"), server: "admin@server.example",
    site: SITE, ssh: next.enter });
  assert.equal(release, "4".repeat(40));
  const choices = { serverIpv4: "203.0.113.10", returning };
  // The files of the release that setup unpacks before it places anything.
  await put(join(next.root, "inbox/release-build-manifest.json"), { sourceHead: "5".repeat(40) });
  await chmod(next.root, 0o755);
  await writeFile(join(next.lib, "migration-plan.json"), JSON.stringify({ ...plan, migrations: plan.migrations.slice(0, -1) }));
  const { remedy, ...other } = await next.setup(choices, OLD);
  assert.deepEqual(other, { error: "return_other_release", copyRelease: "4".repeat(40), thisRelease: "5".repeat(40),
    deleteCopy: `sudo rm -rf -- /var/lib/pirate-web2-return/${SITE}` });
  assert.match(String(remedy), /every key of the community in the clear, is still on this server/);
  assert.deepEqual([await readdir(join(next.state, "maintenance")), await readdir(join(next.root, "public")), await readdir(join(next.keys, "roles"))], [[], [], []]);
  await writeFile(join(next.lib, "migration-plan.json"), JSON.stringify(plan));
  // Identical database tables, different release commit: still refused before anything is placed.
  const { remedy: sameTablesRemedy, ...sameTablesOther } = await next.setup(choices, OLD);
  assert.deepEqual(sameTablesOther, { error: "return_other_release", copyRelease: "4".repeat(40), thisRelease: "5".repeat(40),
    deleteCopy: `sudo rm -rf -- /var/lib/pirate-web2-return/${SITE}` });
  assert.match(String(sameTablesRemedy), /every key of the community in the clear, is still on this server/);
  assert.deepEqual([await readdir(join(next.state, "maintenance")), await readdir(join(next.root, "public")), await readdir(join(next.keys, "roles"))], [[], [], []]);
  await put(join(next.root, "inbox/release-build-manifest.json"), { sourceHead: "4".repeat(40) });
  const named = await next.setup({ ...choices, hnsHostname: "other.18p" }, OLD);
  assert.deepEqual([named.error, named.old, named.chosen], ["return_other_name", "club.18p", "other.18p"]);
  assert.deepEqual(await next.setup(choices, "203.0.113.6"),
    { error: "command_failed", command: "web2-host-compose-cli.ts", exit: 1, reason: "community_return_old_server_not_confirmed" });
  chain = 1;
  const chainStopped = await next.setup(choices, OLD);
  assert.equal(chainStopped.error, "return_chain_unreadable");
  assert.match(String(chainStopped.next), /6343.*opened copy was kept/);
  assert.deepEqual([await readdir(join(next.state, "maintenance")), await readdir(join(next.root, "public")), await readdir(join(next.keys, "roles"))], [[], [], []]);
  assert.deepEqual(await readdir(join(next.lib, "pirate-web2-return")), [SITE], "the opened copy stays when the chain provider fails");
  chain = 6343;
  assert.deepEqual(await next.setup(choices, OLD), reached, "the same opened copy, with the right address");
  assert.deepEqual(await readdir(join(next.lib, "pirate-web2-return")), [], "the opened copy is gone");

  // Setup's own later steps read the placed keys: the issuer and the identities are the community's.
  const steps = JSON.parse(await readFile(join(next.root, "steps.json"), "utf8"));
  assert.equal(steps.identities.identities.communityKey, identities.communityKey);
  assert.deepEqual(steps.identities.identities.addresses, identities.addresses);
  assert(!("redirect" in steps.identities), "no second key for the name");
  assert.deepEqual(steps.returned.names.hns.redirect.records, ["club.18p. A 203.0.113.10", "_443._tcp.club.18p. TLSA 3 1 1 " + leaf.allowedSpkiSha256[0]]);

  assert.deepEqual([steps.returned.speechUnits, steps.returned.learning], [speechUnits, kept]);

  // The permit is signed in the folder of the composed files.
  const host = join(next.root, "public/host-new");
  await put(join(host, "provision.json"), { bindingPolicyBody: { installationId: SITE, hostFingerprint: "1".repeat(64),
    graph: { durableScope: identities.durableScope } } });
  execFileSync("chown", ["-R", `${SERVICE}:${SERVICE}`, host]);
  execFileSync("chmod", ["-R", "go-rwx", host]);
  assert.equal((await next.setup(choices, "--permit")).originalDigest, "d".repeat(64));

  // Root keeps the folder that everyone may list. All the rest is the service account's alone.
  const root = await lstat(next.root);
  assert.deepEqual([root.uid, root.mode & 0o777], [0, 0o755]);
  const wrong: string[] = [];
  const look = async (path: string) => {
    const info = await lstat(path);
    if (info.uid !== SERVICE || info.gid !== SERVICE || info.mode & 0o077) wrong.push(`${path.slice(next.lib.length)} ${info.uid} ${(info.mode & 0o777).toString(8)}`);
    if (info.isDirectory()) for (const name of await readdir(path)) await look(join(path, name));
  };
  for (const path of [next.state, next.keys, join(next.root, "public")]) await look(path);
  assert.deepEqual(wrong, []);
});
