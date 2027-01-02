import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { serviceInterfaceBytes } from "../deploy/linux/web2-service-interface.ts";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { hash } from "../deploy/linux/backend-state.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { composeHost, refusePlaceholders, type HostFacts } from "../deploy/linux/web2-host-compose.ts";
import { checkRecognitionBinding } from "../deploy/linux/web2-host-recognition.ts";
import { sharedSettings } from "../deploy/linux/web2-host-compose-shared.ts";
import { hostComposeError } from "../deploy/linux/web2-host-compose-cli.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import { applyWeb2TelegramToGraph } from "../deploy/linux/web2-telegram-release.ts";
import { evaluateProvisioningInputsPreflight, type ProvisioningInputsBundle } from "../deploy/linux/web2-provisioning-preflight.ts";
import { createDrawingSender, createHostIdentities, createServiceCredential } from "../deploy/linux/web2-host-keys.ts";
import { songEngagementScope } from "../services/song-verification.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { h, hostServicesFixture, recognitionBinding, recognitionKey, recognitionProfileFor } from "./fixtures/web2-host-setup.ts";

const run = promisify(execFile);
const supportsDrawing = existsSync(new URL("../deploy/linux/web2-drawing-key.ts", import.meta.url));
const repo = join(import.meta.dirname, "..");
const linux = join(repo, "deploy/linux");

async function root(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "host-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function folders(base: string, ...names: string[]) {
  for (const name of names) await mkdir(join(base, name), { recursive: true, mode: 0o700 });
}
/** The setup program and its parts, as a release lists them. */
async function setupProgramFiles() {
  const names = ["web2-host-setup-cli.py", ...(await readdir(join(linux, "web2-host-setup"))).map(name => "web2-host-setup/" + name)];
  return Object.fromEntries(await Promise.all(names.map(async name => ["source/deploy/linux/" + name, hash(await readFile(join(linux, name)))])));
}
const missing = (path: string) => assert.rejects(lstat(path), { code: "ENOENT" });

test("a drawing sender is created once, in the exact runtime form, and only its address is returned", async t => {
  const base = await root(t), directory = join(base, "drawing"), state = join(base, "state");
  await folders(base, "drawing", "state/drawing");
  const first = await createDrawingSender(directory, [state]);
  const text = await readFile(first.drawingKeyFile, "latin1");
  assert.match(text, /^0x[0-9a-f]{64}$/);
  assert.equal(text.length, 66);
  assert.equal((await lstat(first.drawingKeyFile)).mode & 0o777, 0o600);
  assert.equal(first.drawingWallet, privateKeyToAccount(text as Hex).address.toLowerCase());
  assert(!JSON.stringify(first).includes(text.slice(2)));
  assert.deepEqual(await createDrawingSender(directory, [state]), first);

  // Interrupted after the final name appeared: keep that key.
  await link(first.drawingKeyFile, first.drawingKeyFile + ".new");
  assert.deepEqual(await createDrawingSender(directory, [state]), first);
  assert.deepEqual(await readdir(directory), ["drawing.hex"]);
  // Another pending key is never swapped in, and nothing is removed.
  await writeFile(first.drawingKeyFile + ".new", "0x" + "1".repeat(64), { mode: 0o600 });
  await assert.rejects(createDrawingSender(directory, [state]), /host_setup_drawing_key_conflict/);
  await unlink(first.drawingKeyFile + ".new");
  // Interrupted before the final name appeared: the partial key was never used.
  await folders(base, "second");
  await writeFile(join(base, "second/drawing.hex.new"), "0x12", { mode: 0o600 });
  await createDrawingSender(join(base, "second"), [state]);

  for (const damage of [text + "\n", text.toUpperCase().replace("0X", "0x"), text.slice(0, 65)]) {
    await writeFile(first.drawingKeyFile, damage);
    await assert.rejects(createDrawingSender(directory, [state]));
    assert.equal(await readFile(first.drawingKeyFile, "latin1"), damage);
  }
  await writeFile(first.drawingKeyFile, text);
  await chmod(first.drawingKeyFile, 0o640);
  await assert.rejects(createDrawingSender(directory, [state]));
  await assert.rejects(createDrawingSender(join(state, "drawing"), [state]), /location_refused/);
  await missing(join(state, "drawing/drawing.hex"));
});

test("host identities use a chosen community key, repeat exactly and refuse a partial or changed set", async t => {
  const base = await root(t);
  await folders(base, "public", "inputs", "roles", "again/public");
  const input = { record: join(base, "public"), inputs: join(base, "inputs"), roles: join(base, "roles"),
    hostname: "a.community.example", communityKey: h("a") };
  const made = await createHostIdentities(input);
  // The ID needs only the public key, so contracts can be deployed before this.
  assert.equal(made.communityId, directoryInstanceId(6343, h("a")));
  assert.deepEqual(await createHostIdentities(input), made);
  const printed = JSON.stringify(made);
  for (const name of await readdir(input.inputs)) {
    if (name.endsWith(".crt")) continue;
    assert(!printed.includes((await readFile(join(input.inputs, name), "latin1")).replace(/^0x/, "")), name);
    assert.equal((await lstat(join(input.inputs, name))).mode & 0o777, 0o600);
  }
  assert.equal("0x" + (await readFile(join(input.roles, "publisher.bin"))).toString("hex"),
    await readFile(join(input.inputs, "publisher.hex"), "latin1"));
  await assert.rejects(createHostIdentities({ ...input, communityKey: h("b") }), /community_key_changed/);
  await assert.rejects(createHostIdentities({ ...input, hostname: "b.community.example" }), /hostname_changed/);
  // The same files without their record are an interrupted set.
  await assert.rejects(createHostIdentities({ ...input, record: join(base, "again/public") }), /identities_incomplete/);
  await writeFile(join(input.inputs, "operator.hex"), h("7"));
  await assert.rejects(createHostIdentities(input), /identities_changed/);

  const credential = await createServiceCredential(join(input.roles, "service-auth.txt"));
  assert.deepEqual(await createServiceCredential(join(input.roles, "service-auth.txt")), credential);
  assert.equal(credential.sha256, "0x" + hash(await readFile(join(input.roles, "service-auth.txt"))));
});

test("a drawing sender is refused before any key exists unless this release can use it", async t => {
  const base = await root(t);
  await folders(base, "public", "inputs", "roles", "drawing");
  const request = join(base, "request.json");
  await writeFile(request, JSON.stringify({ record: join(base, "public"), inputs: join(base, "inputs"), roles: join(base, "roles"),
    hostname: "a.example", drawing: { directory: join(base, "drawing"), stateRoots: [join(base, "state")] } }), { mode: 0o600 });
  const started = run(process.execPath, [join(linux, "web2-host-compose-cli.ts"), "--action", "identities", "--request", request]);
  if (supportsDrawing) {
    const { identities, drawing } = JSON.parse((await started).stdout);
    assert(!Object.values(identities.addresses).includes(drawing.drawingWallet));
    assert.equal(drawing.drawingWallet, privateKeyToAccount(await readFile(drawing.drawingKeyFile, "latin1") as Hex).address.toLowerCase());
    return;
  }
  await assert.rejects(started, { code: 1, stdout: "", stderr: '{"error":"host_setup_drawing_sender_unsupported_by_release"}\n' });
  for (const name of ["inputs", "roles", "drawing", "public"]) assert.deepEqual(await readdir(join(base, name)), []);
});

test("a release built without the drawing migration refuses a drawing sender before any folder or key", async t => {
  const base = await root(t), program = join(linux, "web2-host-setup-cli.py");
  const verify = async (drawingSender: boolean, files: object) => {
    await writeFile(join(base, "bootstrap-body.json"), JSON.stringify({ root: "/opt/release", files: {
      ...await setupProgramFiles(), ...files } }));
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, pathlib, sys
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
class Checked(m.Setup):
    def receiver(self, action, *args): return 0, "{}"
setup = Checked(m.Host(), {"hostname": "a.example", "drawingSender": sys.argv[3] == "true"})
setup.inbox = pathlib.Path(sys.argv[2])
try: print(json.dumps(setup.verify()))
except m.Stop as stop: print(json.dumps(stop.report))
`, program, base, String(drawingSender)]);
    return JSON.parse(stdout);
  };
  await writeFile(join(base, "release-build-manifest.json"), JSON.stringify({ oci: { planDirectory: "/site/plans" } }));
  const verified = { release: "/opt/release", plans: "/site/plans" };
  assert.deepEqual(await verify(true, {}), { error: "host_setup_drawing_sender_unsupported_by_release" });
  assert.deepEqual(await verify(true, { "sql/0032_drawing_sender.sql": "1".repeat(64) }), verified);
  assert.deepEqual(await verify(false, {}), verified);
  // The release must contain this program and every one of its parts.
  for (const path of Object.keys(await setupProgramFiles()))
    assert.deepEqual(await verify(false, { [path]: "1".repeat(64) }), { error: "setup_program_not_from_this_release" }, path);
});

async function composed(t: TestContext, features: HostFacts["features"], release: { livePaid?: true } = {}) {
  const base = await root(t);
  await folders(base, "public", "state/inputs", "state/plans", "keys/roles", "tools", "bin");
  const identities = await createHostIdentities({ record: join(base, "public"), inputs: join(base, "state/inputs"),
    roles: join(base, "keys/roles"), hostname: "a.community.example", communityKey: h("a") });
  for (const name of ["docker", "caddy", "ca"]) await writeFile(join(base, "bin", name), name);
  // The real migrations, split by the same program that the build uses.
  const directory = join(repo, "apps/community-wizard/infra/migrations");
  const names = communityMigrations(await readdir(directory), { rewards: true, ownerPublishing: true, v4: true, rewardClosure: true,
    media: true, dance: true, quicknet: true, privateDance: true, liveSwarm: true, studyGraderV5: true,
    ...(supportsDrawing ? { drawingSender: true } : {}), ...release });
  const { stdout } = await run("/usr/bin/python3", ["-B", join(linux, "split-migrations.py"), directory, JSON.stringify(names)],
    { maxBuffer: 64 * 1024 ** 2 });
  const migrations = JSON.parse(stdout) as { name: string; sha256: string }[];
  const plan = JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations });
  await writeFile(join(base, "tools/migration-plan.json"), plan);
  const files = Object.fromEntries([...migrations.map(row => ["sql/" + row.name, row.sha256]),
    ...["application.mjs", "operator.mjs", "dance-renderer.mjs", "source/services/community-application.ts"].map(n => [n, hash(n)]),
    ["migration-plan.json", hash(plan)], ["service-interface.json", hash(serviceInterfaceBytes)]]);
  const bootstrap = { root: join(base, "release"), sourceHead: "a".repeat(40), sourceTree: "b".repeat(40), files,
    artifactDigest: h("1"), sourceDigest: h("2"), imageId: "sha256:" + "3".repeat(64) } as unknown as Web2BootstrapRelease;
  const at = (path: string) => join(base, path);
  const facts: HostFacts = {
    schema: "pirate.web2-host-facts/1", installationId: "a-community-example", hostname: "a.community.example",
    serverIpv4: "203.0.113.10", serviceUser: "pirate", features,
    paths: { state: at("state"), plans: at("state/plans"), keys: at("keys"), runtime: "/run/pirate-test", issuer: at("keys/issuer"),
      signed: at("keys/signed"), systemd: "/etc/systemd/system", canonicalCa: at("bin/ca"), caddy: at("bin/caddy"),
      docker: at("bin/docker"), dockerSocket: "/run/docker.sock", tools: at("tools") },
    ports: { front: 8789, inner: 8790, upstream: 31443 }, units: { web: "web.service", agent: "agent.service" },
    containerName: "pirate-a", network: "n".repeat(64), daemonId: "ENGINE", containerConfig: { User: "1000:1000" },
  };
  const services = await hostServicesFixture(identities.communityId, features);
  const compose = (change: object = {}, other: Partial<HostFacts> = {}) => composeHost({ facts: { ...facts, ...other },
    services: { ...services, ...change }, identities, bootstrap, now: Date.now(),
    issuer: { issuerDigest: "4".repeat(64), trust: { keyId: "host", spki: "spki" } } });
  return { base, compose, services, identities, facts, bootstrap };
}

test("a disabled song profile binds only this community and adds no provider access", async t => {
  const { compose, identities, facts } = await composed(t, []);
  const songEngagement = { enabled: false, veryAppId: "offline-discussion" };
  const ordinary = (await compose()).provision.bindingPolicyBody.graph;
  const graph = (await compose({ songEngagement })).provision.bindingPolicyBody.graph;
  const name = "SONG_ENGAGEMENT_PROFILE_JSON";
  assert(!ordinary.applicationBindings.some(row => row.name === name));
  assert.deepEqual(graph.allowedOrigins, ordinary.allowedOrigins);
  assert.deepEqual(graph.secretBindings, ordinary.secretBindings);
  assert.deepEqual(graph.applicationBindings.filter(row => row.name !== name), ordinary.applicationBindings);
  const rows = graph.applicationBindings.filter(row => row.name === name);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0]!.text!), {
    schema: "pirate.song-engagement/1", purpose: "song-engagement", enabled: false,
    appId: songEngagement.veryAppId, communityId: identities.communityId, scope: songEngagementScope(identities.communityId),
  });
  for (const change of [{ enabled: true }, { enabled: 0 }, { veryAppId: "" }, { veryAppId: "bad id" },
    { scope: "1" }, { communityId: h("b") }, { membership: true }, { fetcher: "service" }])
    await assert.rejects(compose({ songEngagement: { ...songEngagement, ...change } }));
  await writeFile(join(facts.paths.tools, "migration-plan.json"), "{}");
  await assert.rejects(compose({ songEngagement }), /host_setup_song_engagement_migration_required/);
  const prizes = await composed(t, ["karaoke", "rewards"]);
  await prizes.compose({ songEngagement });
  await assert.rejects(prizes.compose({ songEngagement: { ...songEngagement, veryAppId: prizes.services.rewards!.veryAppId } }),
    /host_setup_song_engagement_invalid/);
});

test("every feature composes into files that pass the stock policy checks and contain no secret", async t => {
  const { base, compose, services, identities } = await composed(t, ["study", "karaoke", "dance", "live", "rewards"]);
  const files = await compose();
  // The Wizard refuses any wallet other than this one.
  assert.equal(files.provision.wizard.controller, services.controller);
  const policy = files.provision.bindingPolicyBody, all = JSON.stringify(files);
  for (const directory of ["state/inputs", "keys/roles"]) for (const name of await readdir(join(base, directory))) {
    if (name.endsWith(".crt")) continue;
    const bytes = await readFile(join(base, directory, name));
    for (const form of [bytes.toString("latin1").replace(/^0x/, ""), bytes.toString("hex")]) assert(!all.includes(form), name);
  }
  // The chosen port reaches both places that must agree.
  assert.equal(policy.target.containers[0]!.ports[0]!.host, 31443);
  assert.equal(policy.ingress!.upstream, "https://127.0.0.1:31443");
  assert.equal(policy.graph.stateRoots.configuration, files.provision.directories.bindingDirectory);
  assert.equal((policy.graph.maintenanceConfiguration as { intervalSeconds: number }).intervalSeconds, 60);
  for (const origin of ["https://writer.example", "https://api.drand.sh", "https://api2.drand.sh", "https://api3.drand.sh", "https://reward-rpc.example"])
    assert(policy.graph.allowedOrigins.includes(origin), origin);
  const template = policy.privatePracticeTemplate!;
  assert.equal(template.learning!.karaokeOperator.issuerAddress, identities.addresses.publisher);
  assert.equal(template.rewards!.profile.programId, identities.rewardsProgramId);
  // The services file, not the Wizard's manifest, sets the member's daily limit.
  assert.equal(template.learning!.speechAdmission.perAccountDailyUnits, 5);
  assert.deepEqual(files.lifetimes.danceOwnerWindow, services.dance!.ownerWindow);
  // A first installation starts from the current block while the safe one is behind.
  const now = Math.floor(Date.now() / 1000);
  const report = await evaluateProvisioningInputsPreflight(files.preflight as ProvisioningInputsBundle, { resolveDns: async () => [], staleSafeMaxWaitMs: 1,
    fetch: async (_url, init) => {
      const { method, params } = JSON.parse(String(init?.body ?? "{}"));
      const age = params?.[0] === "safe" ? 100_000 : 5;
      return Response.json({ jsonrpc: "2.0", id: 1, result: method === "eth_chainId" ? "0x18c7" : { timestamp: "0x" + (now - age).toString(16) } });
    } });
  assert.deepEqual(report.rows.filter(row => row.section === "rpc").map(row => row.status), ["PASS", "PASS"]);
});

// Ways this check can fail:
// 1. Setup refuses the choice, or accepts a misspelt one.
// 2. The state folder is missing, or appears on a site that did not choose Telegram.
test("setup accepts telegram as a choice and makes its state folder only then", async t => {
  const base = await root(t), file = join(base, "choices.json");
  const setup = async (features: string[]) => {
    await rm(join(base, "state"), { recursive: true, force: true });
    await writeFile(file, JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: "a.example", serverIpv4: "203.0.113.10",
      shipment: { directory: "/srv/shipment", sha256: "1".repeat(64) }, features, serviceUser: "pirate" }));
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
made = []
class Checked(m.Setup):
    def write(self, path, data, *args, **options): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data if type(data) is bytes else data.encode())
    def directory(self, path, *args, **options): made.append(str(path)); return Path(path)
    def claim(self): pass
class Machine(m.Host):
    setup = keys = library = tmpfiles = Path(sys.argv[2]); roots = ()
    def root(self, *args): pass
try:
    s = Checked(Machine(), m.load_choices(sys.argv[3]))
    s.recorded()
    s.place({"release": sys.argv[2] + "/release/r", "plans": sys.argv[2] + "/state/plans"})
    s.folders()
    print(json.dumps({"made": [path for path in made if path.startswith(str(s.state))], "state": str(s.state)}))
except m.Stop as stop: print(json.dumps(stop.report))
`, join(linux, "web2-host-setup-cli.py"), base, file]);
    return JSON.parse(stdout) as { made: string[]; state: string; error?: string };
  };
  const plain = await setup([]), chosen = await setup(["telegram"]);
  assert(plain.made.includes(join(plain.state, "data/readiness")));
  assert.deepEqual(chosen.made.filter(path => !plain.made.includes(path)), [join(chosen.state, "data/telegram")]);
  assert.deepEqual(await setup(["Telegram"]), { error: "choices_features_invalid" });
});

// Ways this check can fail:
// 1. Setup accepts Study or Karaoke without Dance, and the Wizard then stops
//    for good, after the community is registered.
// 2. It also refuses a selection that the Wizard can finish.
test("setup refuses Study or Karaoke without Dance when it reads the choices", async t => {
  const file = join(await root(t), "choices.json");
  const choose = async (features: string[]) => {
    await writeFile(file, JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: "a.example", serverIpv4: "203.0.113.10",
      shipment: { directory: "/srv/shipment", sha256: "1".repeat(64) }, features }));
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
try: print(json.dumps({"features": m.load_choices(sys.argv[2])["features"]}))
except m.Stop as stop: print(json.dumps(stop.report))
`, join(linux, "web2-host-setup-cli.py"), file]);
    return JSON.parse(stdout) as object;
  };
  for (const features of [["study"], ["karaoke"], ["study", "karaoke", "live", "rewards", "telegram"]])
    assert.deepEqual(await choose(features), { error: "study_and_karaoke_require_dance" });
  for (const features of [[], ["live"], ["dance"], ["study", "dance"], ["karaoke", "dance"], ["study", "karaoke", "dance", "live", "rewards", "telegram"]])
    assert.deepEqual(await choose(features), { features });
});

// Ways this check can fail:
// 1. The signed policy leaves Telegram out, so the Wizard never offers the step.
// 2. A site that did not choose it gets it.
// 3. The state folder is one that the container cannot write or that the graph refuses.
// 4. The unsigned graph already names Telegram, which the release refuses.
test("the composed policy has Wizard-managed Telegram only when it was chosen", async t => {
  const { base, compose } = await composed(t, ["study"]);
  const plain = (await compose()).provision.bindingPolicyBody;
  assert(!Object.hasOwn(plain, "telegram"));
  const policy = (await compose({}, { features: ["study", "telegram"] })).provision.bindingPolicyBody;
  const stateRoot = join(base, "state/data/telegram");
  assert.deepEqual(policy.telegram, { schema: "pirate.web2-telegram-policy/1", enabled: true, mode: "wizard-managed", stateRoot });
  assert.deepEqual(policy.graph.stateRoots, plain.graph.stateRoots);
  assert.deepEqual(policy.graph.requiredRoles, plain.graph.requiredRoles);
  assert(policy.target.containers[0]!.mounts.some(m => !m.readOnly && stateRoot.startsWith(m.target + "/")));
  const { graph } = applyWeb2TelegramToGraph(policy.graph as NativeGraph, policy.telegram);
  assert.equal(graph.stateRoots.telegram, stateRoot);
  assert(graph.requiredRoles.includes("telegram"));
});

// Ways this check can fail:
// 1. The address is chosen but does not reach the site, so nobody sees Report.
// 2. A site that chose none gets a row, and so a line that leads nowhere.
// 3. An address that the site would hide is accepted without a word.
test("the composed policy carries the address for reports only when it was chosen", async t => {
  const { compose } = await composed(t, []);
  const row = async (facts: Partial<HostFacts>) => (await compose({}, facts)).provision.bindingPolicyBody.graph.applicationBindings
    .filter(binding => binding.name === "PUBLIC_REPORT_URL");
  assert.deepEqual(await row({}), []);
  assert.deepEqual(await row({ reportUrl: "https://club.example/report" }), [{ name: "PUBLIC_REPORT_URL", text: "https://club.example/report" }]);
  for (const reportUrl of ["", "http://club.example/report", "https://203.0.113.10/report", "https://club.example/report?to=owner", "mailto:owner@club.example"])
    await assert.rejects(row({ reportUrl }), /host_setup_report_url_invalid/, reportUrl);
});

// Ways this check can fail:
// 1. A misspelt name is signed, and the community has no member limit.
// 2. An impossible value is signed, and activation refuses it when it is too late.
// 3. A good policy is changed on its way into the file to be signed.
test("speech limits that the services could not run are refused before there is anything to sign", async t => {
  const { compose, services } = await composed(t, ["study", "karaoke"]);
  const { perAccountDailyUnits: _, ...plain } = services.learning!.speechAdmission;
  const put = (speechAdmission: unknown) => compose({ learning: { ...services.learning!, speechAdmission } });
  for (const good of [plain, { ...plain, perAccountDailyUnits: 1 }, { ...plain, perAccountDailyUnits: plain.dailyUnits }]) {
    const files = await put(good);
    assert.deepEqual(files.provision.bindingPolicyBody.privatePracticeTemplate!.learning!.speechAdmission, good);
  }
  const { dailyUnits: _daily, ...incomplete } = plain;
  const refused: [string, unknown][] = [
    ...[0, -1, 1.5, plain.dailyUnits + 1, "5", null, true, [5]].map((value): [string, unknown] =>
      ["perAccountDailyUnits " + JSON.stringify(value), { ...plain, perAccountDailyUnits: value }]),
    ["misspelt limit", { ...plain, perAccountDailyUnit: 5 }],
    ["extra field", { ...plain, extraKey: 1 }],
    ["extra field beside a limit", { ...plain, perAccountDailyUnits: 5, extraKey: 1 }],
    ["community chosen in the file", { ...plain, communityId: services.communityId }],
    ["missing field", incomplete],
    ["misspelt required field", { ...incomplete, dailyUnit: 50 }],
    ["no daily units", { ...plain, dailyUnits: 0 }],
    ["trials over the shared part", { ...plain, telegramTrialUnits: plain.dailyUnits }],
    ["key generation", { ...plain, keyGeneration: "gen 1" }],
    ["text", JSON.stringify(plain)], ["list", [plain]], ["nothing", null],
  ];
  for (const [name, value] of refused)
    await assert.rejects(put(value), error => {
      // The code that the setup command prints.
      assert.equal(hostComposeError(error), "host_setup_speech_admission_invalid", name);
      return true;
    }, name);
});

// Ways this check can fail:
// 1. A returned community falls back to its first units, or to some of them.
// 2. The raise changes the signed limits, which the speech ledger then refuses for good.
// 3. A raise that does not fit this services file is signed, or one without practice stops setup.
test("speech units that upgrades had raised come back beside the signed limits", async t => {
  const { compose, services } = await composed(t, ["study", "dance"]);
  const raised = { speechDailyUnits: 90, speechMemberDailyUnits: 9, speechGuestDailyUnits: 20 };
  const policy = (await compose({}, { speechUnits: raised })).provision.bindingPolicyBody;
  assert.deepEqual({ ...policy, ...raised }, policy);
  assert.deepEqual(policy.privatePracticeTemplate!.learning!.speechAdmission, services.learning!.speechAdmission);
  const some = (await compose({}, { speechUnits: { speechMemberDailyUnits: 9 } })).provision.bindingPolicyBody;
  assert.deepEqual([some.speechMemberDailyUnits, "speechDailyUnits" in some], [9, false]);
  await assert.rejects(compose({}, { speechUnits: { speechDailyUnits: 49 } }), /web2_speech_units_invalid/);
  const plain = await composed(t, ["dance"]);
  assert(!("speechDailyUnits" in (await plain.compose({}, { speechUnits: raised })).provision.bindingPolicyBody));
});

// Ways to fail: lessons and Karaoke tickets of a returned site name a release or a window
// that its policy does not; a first setup gets another release than its own.
test("a returned site keeps what the lessons and takes of the lost one name", async t => {
  const { compose } = await composed(t, ["study", "karaoke", "dance"]);
  const window = { quoteValidFrom: 1_700_000_000, quoteValidUntil: 2_000_000_000, cutoff: 2_000_000_000 };
  const learning = async (facts: Partial<HostFacts>) =>
    (await compose({}, facts)).provision.bindingPolicyBody.privatePracticeTemplate!.learning!;
  const kept = await learning({ returning: true, learning: { releaseHash: h("7"), window } });
  assert.equal(kept.releaseHash, h("7"));
  assert.deepEqual({ ...kept.karaokeOperator, ...window }, kept.karaokeOperator);
  assert.equal((await learning({})).releaseHash, h("1"));
});

// Ways to fail: a used site must first refill the first amount; a return asks for more than
// a first setup did; a first setup asks for less than the services file says.
test("a return asks the publisher for enough to post, and a first setup for the first amount", async t => {
  const { compose } = await composed(t, []);
  const asked = async (publisherMinimumWei: string, facts = {}) => {
    const out = await compose({ funding: { publisherMinimumWei } }, facts);
    assert.equal(out.provision.publisherMinimumWei, out.funding.accounts[0]!.minimumWei);
    return out.funding.accounts[0]!.minimumWei;
  };
  assert.equal(await asked("10000000000000000"), "10000000000000000");
  assert.equal(await asked("10000000000000000", { returning: true }), "100000000000000");
  assert.equal(await asked("1000", { returning: true }), "1000");
});

test("a drawing sender composes with its key outside every state root", { skip: !supportsDrawing && "this release has no drawing sender" }, async t => {
  const { base, compose, services } = await composed(t, ["study", "karaoke", "rewards"]);
  await folders(base, "keys/drawing", "state/data/db");
  const drawing = await createDrawingSender(join(base, "keys/drawing"), [join(base, "state")]);
  const funding = { ...services.funding, drawingMinimumWei: "10000000000000000" };
  await assert.rejects(compose({}, { drawing }), /funding_invalid/);
  // The release's own check opens the key and compares its address and place.
  const files = await compose({ funding }, { drawing });
  const policy = files.provision.bindingPolicyBody;
  assert.equal((policy.privatePracticeTemplate!.rewards!.profile as { drawingWallet?: string }).drawingWallet, drawing.drawingWallet);
  assert(policy.target.containers[0]!.mounts.some(m => m.source === join(base, "keys/drawing") && m.readOnly));
  assert.deepEqual(files.funding.accounts.map(row => row.name), ["publisher", "drawing"]);
  assert(!JSON.stringify(files).includes((await readFile(drawing.drawingKeyFile, "latin1")).slice(2)));
  await assert.rejects(compose({ funding }, { drawing: { ...drawing, drawingWallet: "0x" + "9".repeat(40) } }), /drawing_key/);
  const inside = join(base, "state/data/db/drawing.hex");
  await writeFile(inside, await readFile(drawing.drawingKeyFile), { mode: 0o600 });
  await assert.rejects(compose({ funding }, { drawing: { ...drawing, drawingKeyFile: inside } }), /drawing_key/);
});

// Ways this check can fail:
// 1. A forgotten marker passes, because the field's own check allows any text.
// 2. The refusal quotes the text, which can hold something private.
// 3. Ordinary markup or a comparison sign is taken for a marker.
test("a template marker that nobody filled in is refused by field name before anything is composed", async t => {
  const { base, compose, services } = await composed(t, ["study", "karaoke", "dance", "rewards"]);
  type Row = Record<string, unknown>;
  /** The services file with one field replaced. */
  const put = (path: string, value: string) => {
    const changed = structuredClone(services) as unknown as Row, names = path.split(".");
    const last = names.pop()!;
    (names.reduce((row, name) => row[name] as Row, changed))[last] = value;
    return changed;
  };
  const before = await readdir(join(base, "state"), { recursive: true });
  const fields = {
    "managedInputsTrust.keyId": "managed_inputs_trust_key_id", "managedInputsTrust.spki": "managed_inputs_trust_spki",
    "publishingWindow.validFrom": "publishing_window_valid_from", "publishingWindow.expiresAt": "publishing_window_expires_at",
    "signing.closureSha256": "signing_closure_sha256", "dance.rulesDocument": "dance_rules_document",
    "dance.rubricText": "dance_rubric_text", "dance.consent.text": "dance_consent_text",
    "dance.consent.publicityText": "dance_consent_publicity_text", "dance.consent.version": "dance_consent_version",
    "dance.ownerWindow.validFromSeconds": "dance_owner_window_valid_from_seconds",
    "dance.ownerWindow.expiresAtSeconds": "dance_owner_window_expires_at_seconds",
    "deployment.ipfsGateways.1": "deployment_ipfs_gateways_1",
  };
  for (const [path, name] of Object.entries(fields))
    await assert.rejects(compose(put(path, "<SECRET_VALUE>")), { message: "host_setup_placeholder_in_" + name }, path);
  for (const marker of ["<REPLACE>", "<REPLACE with the reviewed text>", "Rules: <REPLACE_ME", "<KEY_ID>", "<KEY-ID>", "<A|B>",
    "<MADE_BY_STEP|STRING|the key id from step 4>", "<X|a b>", "Stay on rhythm. <RUBRIC_TEXT> Smile."])
    await assert.rejects(compose(put("dance.rubricText", marker)), { message: "host_setup_placeholder_in_dance_rubric_text" }, marker);
  assert.deepEqual(await readdir(join(base, "state"), { recursive: true }), before);

  for (const text of ["<b>Stay</b> on <p>rhythm</p>", '<a href="https://example.org/RULES">rules</a>', "<br/> <h1>One</h1>", "<!-- note -->",
    "a < b", "A < B and B > A", "<= 80", "< 5", "score <5 or >9", "A<B", "x <- y", "I <3 dance", "<", "<>", "MADE_BY_STEP|STRING"]) {
    const files = await compose(put("dance.rubricText", text));
    const template = files.provision.bindingPolicyBody.privatePracticeTemplate as unknown as { dance: { policy: { rubricText: string } } };
    assert.equal(template.dance.policy.rubricText, text);
  }

  // Every code is one that the command and setup can show.
  for (const [input, code] of [["<KEY_ID>", "services"], [{ "<KEY_ID>": 1 }, "services"], [{ a: { "<KEY_ID>": 1 } }, "a"],
    [{ a: { "Odd name": "<KEY_ID>" } }, "a"], [{ ["n".repeat(41)]: "<KEY_ID>" }, "services"],
    [{ ["a".repeat(40)]: { ["b".repeat(40)]: "<KEY_ID>" } }, "a".repeat(40)]] as const)
    assert.throws(() => refusePlaceholders(input), (error: Error) =>
      hostComposeError(error) === "host_setup_placeholder_in_" + code);
  refusePlaceholders(services);
});

test("a drawing sender that is also the controller is refused before anything is signed", { skip: !supportsDrawing && "this release has no drawing sender" }, async t => {
  const { base, compose, services } = await composed(t, ["study", "karaoke", "rewards"]);
  await folders(base, "keys/drawing");
  const drawing = await createDrawingSender(join(base, "keys/drawing"), [join(base, "state")]);
  const funding = { ...services.funding, drawingMinimumWei: "10000000000000000" };
  const lower = drawing.drawingWallet, mixed = privateKeyToAccount(await readFile(drawing.drawingKeyFile, "latin1") as Hex).address;
  assert.notEqual(mixed, lower);
  await t.test("a different controller composes", async () => {
    const files = await compose({ funding }, { drawing });
    assert.equal(files.provision.bindingPolicyBody.privatePracticeTemplate!.rewards!.profile.drawingWallet, lower);
  });
  for (const [name, controller, drawingWallet] of [["both lowercase", lower, lower],
    ["checksummed controller", mixed, lower], ["checksummed drawing wallet", lower, mixed]] as const)
    await t.test(name, () => assert.rejects(compose({ funding, controller }, { drawing: { ...drawing, drawingWallet } }), error => {
      // The code that the setup command prints.
      assert.equal(hostComposeError(error), "reward_drawing_wallet_role");
      return true;
    }));
});

test("the writer on this server fills in the Live values and joins the signed ingress", async t => {
  const { compose } = await composed(t, ["live"], { livePaid: true });
  const writer = { writerHost: "writer.example", gatewayHost: "gateway.example", paidOwner: "0x" + "7".repeat(40), siteNetwork: "172.18.0.0/16" };
  const live = { hostWallet: "0x" + "9".repeat(40), gnosisRpcUrls: ["https://gnosis-a.example", "https://gnosis-b.example"] };
  const policy = (await compose({ live }, { writer })).provision.bindingPolicyBody;
  assert.deepEqual(policy.ingress!.writer, { writerHost: writer.writerHost, gatewayHost: writer.gatewayHost,
    siteNetwork: writer.siteNetwork, siteIpv4: "203.0.113.10" });
  const selected = policy.live as unknown as Record<string, unknown>;
  assert.deepEqual([selected.swarmNodeUrl, selected.swarmGatewayUrl, selected.paidOwner],
    ["https://writer.example", "https://gateway.example", writer.paidOwner]);
  for (const origin of ["https://writer.example", ...live.gnosisRpcUrls]) assert(policy.graph.allowedOrigins.includes(origin), origin);
  // Two sources for one value could disagree, and without a writer nothing is guessed.
  await assert.rejects(compose({ live: { ...live, paidOwner: writer.paidOwner } }, { writer }));
  await assert.rejects(compose({ live }));
  assert.equal((await compose()).provision.bindingPolicyBody.ingress!.writer, undefined);
});

test("a services file for another community or feature selection is refused", async t => {
  const { compose, services, facts } = await composed(t, ["study", "karaoke", "dance", "rewards"]);
  await assert.rejects(compose({ communityId: h("b") }), /services_community_mismatch/);
  const other = await hostServicesFixture(h("b"), ["dance"]);
  await assert.rejects(compose({ dance: other.dance }), /dance_community_mismatch/);
  await assert.rejects(compose({ dance: undefined }));
  await assert.rejects(compose({}, { features: ["study", "karaoke", "rewards"] }), /dance_selection_mismatch/);
  await assert.rejects(compose({}, { features: ["study", "dance", "rewards"] }), /rewards_requires_karaoke/);
  await assert.rejects(compose({ rewards: { ...services.rewards!, token: "0x" + "5".repeat(40) } }), /rewards_token_mismatch/);
  await assert.rejects(compose({ enrollment: { ...services.enrollment, notice: "changed" } }), /notice_mismatch/);
  await assert.rejects(compose({ chainRpcUrl: "https://user:pass@rpc.example" }), /url_invalid/);
  await assert.rejects(compose({ hostname: facts.hostname }));
  await assert.rejects(compose({}, { features: ["study", "karaoke", "dance"], drawing: { drawingKeyFile: "/k", drawingWallet: "0x" } }));
});

/** Run the shipped command and keep everything that it could reveal. */
async function recognition(base: string, files: { binding: object; profile?: object; provision?: object },
  source: "env" | "fd:0" | "fd:3" | "file" | string, credentials: object | string, env: Record<string, string> = {}) {
  const at = (name: string) => join(base, name), put = (name: string, value: unknown) =>
    writeFile(at(name), typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  const input = files.provision ?? { recognition: files.profile };
  await put("input.json", input);
  await put("binding.json", files.binding);
  await put("key.json", credentials);
  await put("request.json", { [files.provision ? "provision" : "services"]: at("input.json"), binding: at("binding.json"),
    credentials: source === "file" ? "file:" + at("key.json") : source });
  const before = (await readdir(base)).sort();
  const args = [join(linux, "web2-host-compose-cli.ts"), "--action", "recognition", "--request", at("request.json")];
  const child = spawn(process.execPath, args, { cwd: base, env: { PATH: "/usr/bin:/bin", ...env }, stdio: ["pipe", "pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.on("data", data => stdout += data);
  child.stderr!.on("data", data => stderr += data);
  for (const [fd, stream] of [[0, child.stdin!], [3, child.stdio[3] as typeof child.stdin]] as const) {
    stream!.on("error", () => undefined); // The command may stop before it reads.
    stream!.end(source === "fd:" + fd ? await readFile(at("key.json")) : "");
  }
  const code = await new Promise<number | null>(resolve => child.on("close", resolve));
  const key = typeof credentials === "string" ? recognitionKey : (credentials as { accessKey?: string }).accessKey ?? recognitionKey;
  for (const form of [key, Buffer.from(key).toString("hex"), Buffer.from(key).toString("base64")])
    assert(!(stdout + stderr + args.join(" ")).includes(form), "secret in output");
  assert.deepEqual((await readdir(base)).sort(), before); // Read only.
  return { code, stdout, stderr, error: stderr ? JSON.parse(stderr).error as string : undefined };
}

test("the recognition check accepts the canonical key digest from each private source and prints only digests", async t => {
  const base = await root(t), binding = recognitionBinding(), profile = recognitionProfileFor(binding);
  const key = { accessKey: recognitionKey, host: binding.identifyHost };
  const expected = { schema: "pirate.web2-host-recognition-check/1", checkedSha256: hash(JSON.stringify({ recognition: profile })),
    profileSha256: profile.sha256, providerBindingSha256: hashJson(binding), accessKeySha256: hashJson({ accessKey: recognitionKey }),
    identifyHostChecked: true };
  for (const source of ["fd:0", "fd:3", "file"]) {
    const done = await recognition(base, { binding, profile }, source, key);
    assert.deepEqual([done.code, done.stderr], [0, ""], source);
    assert.deepEqual(JSON.parse(done.stdout), expected, source);
  }
  const env = await recognition(base, { binding, profile }, "env", {}, { ACRCLOUD_ACCESS_KEY: recognitionKey });
  assert.deepEqual(JSON.parse(env.stdout), { ...expected, identifyHostChecked: false });
  assert(![binding.projectId, binding.bucketId, binding.identifyHost].some(value => env.stdout.includes(`"${value}"`)));
});

test("the recognition check refuses a raw key digest without showing the key", async t => {
  const base = await root(t), key = { accessKey: recognitionKey };
  // Every other digest is consistent, so only the key can show the fault.
  const binding = recognitionBinding({ accessKeySha256: hashText(recognitionKey) });
  assert.equal(binding.accessKeySha256, "0x" + hash(recognitionKey));
  for (const [source, env] of [["fd:0", {}], ["file", {}], ["env", { ACRCLOUD_ACCESS_KEY: recognitionKey }]] as const) {
    const done = await recognition(base, { binding, profile: recognitionProfileFor(binding) }, source, key, env);
    assert.deepEqual([done.code, done.stdout, done.stderr],
      [1, "", '{"error":"host_setup_recognition_access_key_raw_sha256"}\n'], source);
  }
});

test("the recognition check refuses another key, host, profile or policy", async t => {
  const base = await root(t), binding = recognitionBinding(), profile = recognitionProfileFor(binding);
  const key = { accessKey: recognitionKey };
  const refused = async (reason: string, files: Parameters<typeof recognition>[1], credentials: object | string = key, source = "fd:0") => {
    const done = await recognition(base, files, source, credentials);
    assert.deepEqual([done.code, done.stdout, done.error], [1, "", reason]);
  };
  await refused("host_setup_recognition_access_key_mismatch", { binding, profile }, { accessKey: "another-invented-key" });
  await refused("host_setup_recognition_identify_host_mismatch", { binding, profile },
    { ...key, host: "identify-us-west-2.acrcloud.com" });
  await refused("host_setup_recognition_profile_mismatch", { binding, profile: recognitionProfileFor(binding, { providerBindingSha256: h("3") }) });
  await refused("host_setup_recognition_profile_mismatch", { binding, profile: recognitionProfileFor(binding, { namespace: h("5") }) });
  await refused("host_setup_recognition_profile_mismatch", { binding: { ...binding, bucketId: "710009" }, profile });
  await refused("recognition_profile_hash_changed", { binding, profile: { ...profile, signer: "0x" + "9".repeat(40) } });
  const foreign = recognitionBinding({ catalogOrigin: "https://catalog.example" });
  await refused("host_setup_recognition_binding_invalid", { binding: foreign, profile: recognitionProfileFor(foreign) });

  // The composed file names the profile twice. Both must be the checked one.
  const composedFile = (policy: object, bound: object) => ({ wizard: { configuration: { policies: { recognition: policy } } },
    bindingPolicyBody: { graph: { applicationBindings: [{ name: "RECOGNITION_PROFILE_JSON", text: JSON.stringify(bound) }] } } });
  assert.equal((await recognition(base, { binding, provision: composedFile(profile, profile) }, "fd:0", key)).code, 0);
  const other = recognitionProfileFor(binding, { origin: "https://other.example" });
  await refused("host_setup_recognition_policy_mismatch", { binding, provision: composedFile(profile, other) });

  // The access secret, damaged JSON, a stray newline and the key itself as a source.
  const invalid = "host_setup_recognition_credentials_invalid";
  await refused(invalid, { binding, profile }, { ...key, accessSecret: "not-needed" });
  await refused(invalid, { binding, profile }, recognitionKey);
  await refused(invalid, { binding, profile }, { accessKey: recognitionKey + "\n" });
  await refused(invalid, { binding, profile }, {}, "env");
  await refused("host_setup_recognition_credentials_source_invalid", { binding, profile }, key, recognitionKey);
  await writeFile(join(base, "open.json"), JSON.stringify(key));
  await chmod(join(base, "open.json"), 0o644);
  await refused("backend_private_file_required", { binding, profile }, key, "file:" + join(base, "open.json"));
});

test("the composed host file carries the profile that the recognition check reads", async t => {
  const { base, compose, services } = await composed(t, []);
  const { provision } = await compose();
  await folders(base, "check");
  const done = await recognition(join(base, "check"), { binding: recognitionBinding(), provision }, "fd:0", { accessKey: recognitionKey });
  assert.deepEqual([done.code, done.stderr], [0, ""]);
  assert.equal(JSON.parse(done.stdout).profileSha256, services.recognition.sha256);
});

// Runs the real program. Only the steps after the key are replaced, by one that
// ends in the requested way. `reading` also pauses while the file is open.
const EXITS = `
import importlib.util, os, sys, time
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
way, choices = sys.argv[2:4]
class Machine(m.Host):
    def check(self): pass
class Ends(m.Setup):
    def main(self, *args):
        assert self.key and not os.path.lexists(self.c["recognition"]["credentials"])
        if way == "pause": raise m.Stop("some_pause", 3)
        if way == "earlier": self.done = {"recognition": {"checkedSha256": "0" * 64}}
        if way == "checked": self.checked = True
        if way == "signed": self.done = {"signed": True}
        if way in ("refusal", "earlier", "checked", "signed"): raise m.Stop("some_refusal")
        if way == "crash": raise ValueError(self.key)
        if way == "running": print("ready", flush=True); time.sleep(30)
if way == "reading":
    real = os.path.samestat
    def slow(*args): print("ready", flush=True); time.sleep(0.7); return real(*args)
    os.path.samestat = slow
if way != "root": m.Setup = Ends
sys.exit(m.main([choices, "--without-comments"], m.Host() if way == "root" else Machine()))
`;

test("setup removes the provider key file on every exit", async t => {
  const base = await root(t), choices = join(base, "choices.json"), credentials = join(base, "recognition-key.json");
  const chosen = { schema: "pirate.web2-host-setup/1", hostname: "a.example", serverIpv4: "203.0.113.10",
    shipment: { directory: base, sha256: "0".repeat(64) }, features: [], recognition: { binding: join(base, "binding.json"), credentials } };
  await writeFile(choices, JSON.stringify(chosen));
  const attempt = async (way: string, signal?: NodeJS.Signals, content = JSON.stringify({ accessKey: recognitionKey }), mode = 0o600) => {
    await writeFile(credentials, content);
    await chmod(credentials, mode);
    const child = spawn("/usr/bin/python3", ["-I", "-B", "-c", EXITS, join(linux, "web2-host-setup-cli.py"), way, choices],
      { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", data => {
      output += data;
      if (signal && output.includes("ready")) child.kill(signal);
    });
    child.stderr.on("data", data => output += data);
    const [code, killed] = await new Promise<[number | null, NodeJS.Signals | null]>(resolve => child.on("close", (a, b) => resolve([a, b])));
    await missing(credentials);
    assert(!output.includes(recognitionKey), way);
    return { code, killed, output };
  };
  assert.deepEqual(await attempt("finish"), { code: 0, killed: null, output: "" });
  // A run that stops says that the key has to be sent again.
  const again = { recognitionKey: "Every run removes recognition-key.json, also one that stops. The server removes it too when the last login of the account that sent it ends, so keep one open. Send the key again, then run setup again." };
  const paused = await attempt("pause"), refused = await attempt("refusal");
  assert.deepEqual([paused.code, JSON.parse(paused.output)], [3, { status: "some_pause", ...again }]);
  assert.deepEqual([refused.code, JSON.parse(refused.output)], [1, { error: "some_refusal", ...again }]);
  // An earlier check can be for another services file. One of this run, or a signature, makes the key unnecessary.
  assert.deepEqual(JSON.parse((await attempt("earlier")).output), { error: "some_refusal", ...again });
  for (const way of ["checked", "signed"]) assert.deepEqual(JSON.parse((await attempt(way)).output), { error: "some_refusal" });
  assert.deepEqual(await attempt("crash"), { code: 1, killed: null, output: '{"error": "setup_failed", "type": "ValueError"}\n' });
  if (process.getuid!() !== 0) assert.match((await attempt("root")).output, /root_required/); // The unmodified program.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) for (const way of ["reading", "running"]) {
    const { code, killed } = await attempt(way, signal);
    assert(killed === signal || (signal === "SIGINT" && code !== 0), signal + " " + way);
  }
  assert.equal((await attempt("running", "SIGKILL")).killed, "SIGKILL");
  // A file that is refused is removed too, because it may still hold the key.
  assert.match((await attempt("finish", undefined, undefined, 0o640)).output, /credentials_not_private/);
  assert.match((await attempt("finish", undefined, "x".repeat(20_000))).output, /credentials_not_private/);

  // Without a file the program goes on. A path with another name is never removed.
  const other = join(base, "keep.json");
  await writeFile(other, "{}", { mode: 0o600 });
  await writeFile(choices, JSON.stringify({ ...chosen, recognition: { ...chosen.recognition, credentials: other } }));
  await assert.rejects(run("/usr/bin/python3", ["-I", "-B", join(linux, "web2-host-setup-cli.py"), choices]),
    { stderr: '{"error": "choices_recognition_key_name_invalid"}\n' });
  assert.equal(await readFile(other, "utf8"), "{}");
});

test("downloads resume, and accept only the pinned bytes over HTTPS", async t => {
  const base = await root(t), body = Buffer.alloc(300_000, "shipment");
  await run("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", join(base, "key"), "-out", join(base, "cert")]);
  const ranges: (string | undefined)[] = [];
  const server = createServer({ key: readFileSync(join(base, "key")), cert: readFileSync(join(base, "cert")) }, (req, res) => {
    if (req.url === "/redirect") return void res.writeHead(302, { location: "http://localhost/file" }).end();
    ranges.push(req.headers.range);
    const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(from ? 206 : 200, { "content-length": body.length - from });
    // The first reply breaks part way through.
    if (ranges.length === 1) return void res.write(body.subarray(0, 100_000), () => setTimeout(() => res.destroy(), 50));
    res.end(body.subarray(from));
  });
  await new Promise<void>(resolve => server.listen(0, "localhost", resolve));
  t.after(() => server.close());
  const origin = "https://localhost:" + (server.address() as AddressInfo).port;
  const get = (path: string, pin: string, size: number) => run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, pathlib, sys
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
download = sys.modules["web2_host_setup_download"].download
try: download(sys.argv[2], pathlib.Path(sys.argv[3]), sys.argv[4], int(sys.argv[5]))
except m.Stop as stop: print(stop); sys.exit(1)
`, join(linux, "web2-host-setup-cli.py"), origin + path, join(base, "file"), pin, String(size)],
  { env: { SSL_CERT_FILE: join(base, "cert"), PATH: "/usr/bin:/bin" } });
  await get("/file", hash(body), body.length);
  assert.deepEqual(await readFile(join(base, "file")), body);
  assert.deepEqual(ranges, [undefined, "bytes=100000-"]);
  await rm(join(base, "file"));
  await assert.rejects(get("/file", "0".repeat(64), body.length), { stdout: "download_digest_mismatch\n" });
  await assert.rejects(get("/file", hash(body), body.length - 1), { stdout: "download_too_large\n" });
  await assert.rejects(get("/redirect", hash(body), body.length), { stdout: "download_redirect_refused\n" });
  await missing(join(base, "file"));
});

test("a refused release command is reported by its code and nothing else it wrote", async () => {
  const child = 'import sys; print(\'{"error":"some_fixed_code"} private detail\', file=sys.stderr); sys.exit(1)';
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
try:
    setup.Host().run(["/usr/bin/python3", "-I", "-c", sys.argv[2]])
except setup.Stop as stop:
    print(json.dumps(stop.report))`, join(linux, "web2-host-setup-cli.py"), child]);
  assert.deepEqual(JSON.parse(stdout), { error: "command_failed", command: "python3", exit: 1, reason: "some_fixed_code" });
});

// The real program up to its first step that needs the shipment. Only the account list is invented.
const ACCOUNTS = `
import importlib.util, json, sys
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
import pathlib, types
base, users, made = pathlib.Path(sys.argv[2]), json.loads(sys.argv[3]), []
class Accounts:
    def getpwuid(self, number):
        if number not in users.values(): raise KeyError(number)
        return types.SimpleNamespace(pw_name=next(name for name in users if users[name] == number), pw_gid=number)
sys.modules["web2_host_setup_host"].pwd = Accounts()
class Machine(m.Host):
    updates = type(m.Host.updates)(base / "system")
    setup = base / "s"
    def check(self): pass
    def own(self, path): pass
    def identity(self): return {}
    def run(self, argv, **options):
        made.append(argv[0].split("/")[-1] + " " + argv[-1])
        if argv[0].endswith("useradd"): users[argv[-1]] = 1000
        return 0, ""
class Begins(m.Setup):
    def space(self): pass
    def together(self, *names): raise m.Stop("reached_shipment", user=self.fixed["serviceUser"], made=made)
m.Setup = Begins
sys.exit(m.main([str(base / "choices.json"), "--without-comments"], Machine()))
`;

test("setup uses the account that has user ID 1000, and creates one only if there is none", async t => {
  const start = async (users: Record<string, number>, named: object = {}, base?: string) => {
    base ??= await root(t);
    await writeFile(join(base, "choices.json"), JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: "a.example",
      serverIpv4: "203.0.113.10", shipment: { directory: base, sha256: "0".repeat(64) }, features: [], ...named }));
    const { stderr } = await run("/usr/bin/python3", ["-I", "-B", "-c", ACCOUNTS, join(linux, "web2-host-setup-cli.py"), base,
      JSON.stringify(users)]).then(() => assert.fail("it must stop"), (error: { stderr: string }) => error);
    return JSON.parse(stderr) as object;
  };
  const reached = (user: string, ...made: string[]) => ({ error: "reached_shipment", user, made });
  const wrong = { error: "service_user_must_be_uid_1000", existing: "ubuntu" };
  assert.deepEqual(await start({ root: 0, ubuntu: 1000 }), reached("ubuntu"));
  assert.deepEqual(await start({ ubuntu: 1000 }, { serviceUser: "ubuntu" }), reached("ubuntu"));
  assert.deepEqual(await start({ ubuntu: 1000 }, { serviceUser: "pirate" }), wrong);
  assert.deepEqual(await start({ "first.last": 1000 }), { error: "choices_service_user_invalid" });
  assert.deepEqual(await start({}, { serviceUser: null }), { error: "choices_service_user_invalid" });
  // The next run finds the account that this one made.
  const base = await root(t);
  assert.deepEqual(await start({ root: 0 }, {}, base), reached("pirate", "groupadd pirate", "useradd pirate"));
  assert.deepEqual(await start({ root: 0, pirate: 1000 }, {}, base), reached("pirate"));
  assert.deepEqual(await start({ root: 0, pirate: 1000 }, { serviceUser: "pirate" }, base), reached("pirate"));
});

// The real check before setup first uses Docker. The package tools' replies are
// invented, in their real formats, and the next command shows that it passed.
const HOLDS = `
import importlib.util, json, sys
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
says, seen, step, real = json.loads(sys.argv[2]), [], sys.argv[3], m.os.path.exists
m.os.path.exists = lambda p: says["present"] if p == "/usr/bin/dpkg-query" else p == "/usr/bin/docker" or real(p)
class Machine(m.Host):
    def run(self, argv, *, allow=(0,), **options):
        seen.append(argv)
        name = argv[0].split("/")[-1] + (" " + argv[1] if argv[0].endswith("systemctl") else "")
        if name == "systemctl enable": raise m.Stop("reached_docker")
        code, text = says[name]
        if code not in allow: raise m.Stop("command_failed")
        return code, text
    def tools(self, release): raise m.Stop("reached_preflight")
setup = m.Setup(Machine(), {"hostname": "a.example", "installDocker": False})
setup.release, setup.host = m.Path("/r"), m.Path("/h")
try: getattr(setup, step)()
except m.Stop as stop: print(json.dumps({"report": stop.report, "seen": seen}))
`;

test("setup refuses Docker packages that automatic updates could replace, and changes none that were there", async () => {
  const packages = (...names: string[]) => [1, names.map(name => name + " installed\n").join("") + "runc not-installed\n"];
  const ubuntu = {
    present: true, "dpkg-query": packages("unattended-upgrades", "docker.io", "containerd"),
    "apt-config": [0, 'APT "";\nAPT::Periodic "";\nAPT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n'],
    "systemctl is-enabled": [0, "enabled\n"], "systemctl is-active": [0, "active\n"],
    "apt-mark": [0, ""],
  };
  const owner = (name: string) => [0, name + ": /usr/bin/docker\n"];
  const check = async (change: object, owned: unknown = owner("docker.io"), step = "engine") => {
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", HOLDS,
      join(linux, "web2-host-setup-cli.py"), JSON.stringify({ ...ubuntu, dpkg: owned, ...change }), step]);
    const { report, seen } = JSON.parse(stdout) as { report: Record<string, unknown>; seen: string[][] };
    for (const [program, action] of seen)
      assert(["dpkg-query", "dpkg", "apt-config"].some(name => program === "/usr/bin/" + name) || action === "showhold" ||
        action!.startsWith("is-") || report.error === "reached_docker", program + " " + action);
    return report;
  };
  const passed = { error: "reached_docker" };
  const loose = (...names: string[]) => ({ error: "docker_packages_not_held", packages: names, remedy: "sudo apt-mark hold " + names.join(" ") });

  assert.deepEqual(await check({}), loose("containerd", "docker.io"));
  assert.deepEqual(await check({ "apt-mark": [0, "docker.io\n"] }), loose("containerd"));
  assert.deepEqual(await check({ "apt-mark": [0, "containerd\ndocker.io\n"] }), passed);
  assert.deepEqual(await check({}, undefined, "preflight"), loose("containerd", "docker.io"));
  assert.deepEqual(await check({ "apt-mark": [0, "containerd\ndocker.io\n"] }, undefined, "preflight"), { error: "reached_preflight" });

  // Docker's own packages split the client from the daemon.
  const upstream = { "dpkg-query": packages("unattended-upgrades", "docker-ce", "docker-ce-cli", "containerd.io") };
  assert.deepEqual(await check({ ...upstream, "apt-mark": [0, "docker-ce\n"] }, owner("docker-ce-cli:amd64")), loose("containerd.io", "docker-ce-cli"));
  assert.deepEqual(await check({ ...upstream, "apt-mark": [0, "containerd.io\ndocker-ce\ndocker-ce-cli\n"] }, owner("docker-ce-cli")), passed);
  // The owner counts even when setup does not know its name.
  assert.deepEqual(await check({ "apt-mark": [0, "containerd\ndocker.io\n"] }, owner("another-docker")), loose("another-docker"));
  for (const reply of [[1, ""], [0, "diversion by other from: /usr/bin/docker\ndocker.io: /usr/bin/docker\n"]])
    assert.deepEqual(await check({}, reply), { error: "docker_package_owner_unknown", path: "/usr/bin/docker",
      remedy: "Use a Docker client that a package manages, from docker.io or docker-ce-cli. Verify its owner with: " +
        "dpkg -S /usr/bin/docker. Leave unattended-upgrades on for the other packages." });
  assert.deepEqual(await check({ "apt-config": [100, ""] }), { error: "command_failed" });

  // Nothing updates Docker here, so nothing has to be held.
  const off = (name: string, value: string) => ({ "apt-config": [0, ubuntu["apt-config"][1] + `APT::Periodic::${name} "${value}";\n`] });
  for (const change of [{ present: false }, { "dpkg-query": packages("docker.io", "containerd") }, off("Unattended-Upgrade", "0"),
    off("Enable", "0"), { "systemctl is-enabled": [1, "disabled\n"], "systemctl is-active": [3, "inactive\n"] }])
    assert.deepEqual(await check(change), passed, JSON.stringify(change));
  // A timer that is disabled but still running can fire once more.
  assert.equal((await check({ "systemctl is-enabled": [1, "disabled\n"] })).error, "docker_packages_not_held");
});

// Docker is missing at first. The package tools' replies are invented and change with the installation.
const INSTALLS = `
import importlib.util, json, sys
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
before, seen, held, real = sys.argv[2].split(), [], [], m.os.path.exists
installed = lambda: any("install" in argv for argv in seen)
m.os.path.exists = lambda p: installed() if p == "/usr/bin/docker" else p == "/usr/bin/dpkg-query" or real(p)
class Machine(m.Host):
    def run(self, argv, **options):
        seen.append(argv)
        name, action = argv[0].split("/")[-1], argv[1]
        if name == "dpkg-query":
            return 1, "".join(p + " installed\\n" for p in {*before, *(["docker.io", "containerd", "runc"] if installed() else [])})
        if name == "dpkg": return 0, "docker.io: /usr/bin/docker\\n"
        if name == "apt-config": return 0, 'APT::Periodic::Unattended-Upgrade "1";\\n'
        if name == "apt-mark" and action == "hold": held.extend(argv[2:])
        if name == "apt-mark": return 0, "".join(p + "\\n" for p in held)
        if name == "systemctl" and action == "enable": raise m.Stop("reached_docker")
        return 0, "enabled\\n" if action == "is-enabled" else "active\\n" if action == "is-active" else ""
setup = m.Setup(Machine(), {"hostname": "a.example", "installDocker": True})
setup.write = lambda path, data: journal.append(json.loads(data))
journal, cut = [], sys.argv[3:] == ["cut"]
if cut:  # The first run is gone while APT goes on and finishes.
    real_packages, setup.packages = setup.packages, lambda *names: set() if installed() else real_packages(*names)
    run = setup.h.run
    def stopped(argv, **options):
        run(argv, **options)
        if "install" in argv: raise KeyboardInterrupt
        return run(argv, **options)
    setup.h.run = stopped
    try: setup.engine()
    except KeyboardInterrupt: pass
    del setup.h.run, setup.packages
    setup.done = journal[-1]
try: setup.engine()
except m.Stop as stop: print(json.dumps({"report": stop.report, "held": held}))
`;

test("setup holds the Docker packages it installed, says so, and holds no package that was there before", async () => {
  const install = async (before: string[] = [], ...cut: string[]) => {
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", INSTALLS, join(linux, "web2-host-setup-cli.py"),
      ["unattended-upgrades", ...before].join(" "), ...cut]);
    return stdout.trim().split("\n").map(row => JSON.parse(row) as object);
  };
  const all = ["containerd", "docker.io", "runc"], some = ["docker.io", "runc"];
  assert.deepEqual(await install(), [{ dockerPackagesHeld: all }, { report: { error: "reached_docker" }, held: all }]);
  const refused = { held: some,
    report: { error: "docker_packages_not_held", packages: ["containerd"], remedy: "sudo apt-mark hold containerd" } };
  assert.deepEqual(await install(["containerd"]), [{ dockerPackagesHeld: some }, refused]);
  // Stopped while APT installs: the next run still knows what was there before.
  assert.deepEqual(await install([], "cut"), [{ dockerPackagesHeld: all }, { report: { error: "reached_docker" }, held: all }]);
  assert.deepEqual(await install(["containerd"], "cut"), [{ dockerPackagesHeld: some }, refused]);
});

// A power cut can only be seen as an order: contents first, then the name, then the finished step.
const SETTLES = `
import hashlib, importlib.util, json, os, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base, seen = Path(sys.argv[2]), []
from web2_host_setup_space import FILES
source = base / "shipment"; source.mkdir()
files = {}
for name in sorted(FILES):
    data = name.encode() * 1000
    (source / name).write_bytes(data)
    files[name] = dict(sha256=hashlib.sha256(data).hexdigest(), size=len(data))
index = json.dumps(dict(schema="pirate.web2-release-shipment/1", files=files)).encode()
(source / "shipment.json").write_bytes(index)
real_sync, real_link = os.fsync, os.link
def fsync(fd):
    info = os.fstat(fd); seen.append(("sync", info.st_ino, info.st_size)); real_sync(fd)
def link(src, target, **rest):
    info = os.stat(src); seen.append(("name", info.st_ino, info.st_size, Path(target).name)); real_link(src, target, **rest)
os.fsync, os.link = fsync, link
class Machine(m.Host):
    def __init__(self): super().__init__(); self.setup = base / "setup"
    def identity(self): return {}
    def own(self, path): pass
setup = m.Setup(Machine(), dict(hostname="a.example", shipment=dict(directory=str(source), sha256=hashlib.sha256(index).hexdigest())))
setup.root.mkdir(parents=True)
record = sys.modules["web2_host_setup_record"]
real_settle = record.settle
def settle(path): seen.append(("settled",)); real_settle(path)
record.settle = settle
real_save = setup.save
setup.save = lambda *args: (seen.append(("done",)), real_save(*args))[1]
setup.step("shipment", setup.shipment)
named = [i for i, row in enumerate(seen) if row[0] == "name"]
print(json.dumps(dict(names=sorted(seen[i][3] for i in named), early=[seen[i][3] for i in named if ("sync", *seen[i][1:3]) not in seen[:i]],
                      end=[row[0] for row in seen if row[0] in ("settled", "done")])))
`;

test("a shipment file gets its name, and a step counts as done, only after the disk has the contents", async t => {
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", SETTLES, join(linux, "web2-host-setup-cli.py"), await root(t)]);
  const seen = JSON.parse(stdout.trim().split("\n").at(-1)!) as { names: string[]; early: string[]; end: string[] };
  assert.deepEqual(seen, { early: [], end: ["settled", "done"], names: ["bootstrap-body.json", "image.tar", "release-build-manifest.json",
    "release-primary.tar", "shipment.json", "web2-release-shipment-cli.py"] });
});

test("funding is read from the right chain and never sent", async t => {
  const base = await root(t), methods = new Set<string>();
  let chain = "0x18c7";
  let blockTimestamp = () => "0x" + Math.floor(Date.now() / 1000).toString(16);
  let failSafeBlock = false;
  const server = createHttpServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    const { id, method, params } = JSON.parse(text);
    methods.add(method);
    if (method === "eth_getBlockByNumber") {
      if (failSafeBlock) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "safe unavailable" } }));
        return;
      }
      const block = { number: "0x10", hash: "0x" + "ab".repeat(32), timestamp: blockTimestamp() };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: block }));
      return;
    }
    const result = method === "eth_chainId" ? chain : params[0].endsWith("1") ? "0x64" : "0x63";
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const request = join(base, "funding.json");
  await writeFile(request, JSON.stringify({ rpcUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    accounts: ["1", "2"].map(n => ({ name: "account-" + n, address: "0x" + n.repeat(40), minimumWei: "100" })) }), { mode: 0o600 });
  const read = () => run(process.execPath, [join(linux, "web2-host-compose-cli.ts"), "--action", "funding", "--request", request]);
  assert.deepEqual(JSON.parse((await read()).stdout).map((r: { balanceWei: string; funded: boolean }) => [r.balanceWei, r.funded]),
    [["100", true], ["99", false]]);
  assert.deepEqual([...methods].sort(), ["eth_chainId", "eth_getBalance", "eth_getBlockByNumber"]);
  failSafeBlock = true;
  await assert.rejects(read(), { stderr: '{"error":"host_setup_funding_unreadable"}\n' });
  failSafeBlock = false;
  blockTimestamp = () => "0x" + (Math.floor(Date.now() / 1000) - 3600).toString(16);
  await assert.rejects(read(), { stderr: '{"error":"host_setup_funding_unreadable"}\n' });
  blockTimestamp = () => "0x" + Math.floor(Date.now() / 1000).toString(16);
  chain = "0x1";
  await assert.rejects(read(), { stderr: '{"error":"host_setup_funding_unreadable"}\n' });
});

function sharedFixture(baseServices: Awaited<ReturnType<typeof hostServicesFixture>>,
  identities: Awaited<ReturnType<typeof createHostIdentities>>, facts: HostFacts) {
  const keys = generateKeyPairSync("ed25519");
  const trust = { keyId: "offline-settings", spki: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  const key = keys.privateKey.export({ type: "pkcs8", format: "der" });
  const validFrom = baseServices.publishingWindow.validFrom;
  const services = {
    ...baseServices,
    managedInputsTrust: trust,
    publishingWindow: { validFrom, expiresAt: validFrom + 315_360_000 },
    enrollment: {
      ...baseServices.enrollment,
      policy: { ...baseServices.enrollment.policy, registrarRevision: "10" },
    },
  };
  const binding = recognitionBinding();
  const recognition = checkRecognitionBinding(services.recognition, binding, { accessKey: recognitionKey, host: binding.identifyHost });
  const input = { trust, origin: services.enrollment.policy.serviceOrigin, intent: {
    origin: "https://" + facts.hostname, installationId: facts.installationId, communityId: identities.communityId,
    hostnameMode: "web2", communityKey: identities.communityKey,
    issuerDigest: "4".repeat(64), addresses: identities.addresses, rewardsProgramId: identities.rewardsProgramId,
    features: facts.features, controller: services.controller, discussion: false, shipmentSha256: "2".repeat(64),
    serviceInterfaceSha256: hash(serviceInterfaceBytes),
  } };
  const issue = (body: object) => signRecord(body, trust, key);
  const sign = (text: string) => {
    const issuedAt = Math.floor(Date.now() / 1000);
    return issue({ schema: "pirate.web2-host-settings/1", requestSha256: hash(text), issuedAt, expiresAt: issuedAt + 120,
      services, recognition });
  };
  return { input, issue, sign, recognition, key, services };
}

// A shared reply can be unsigned, expired, addressed to another installation,
// or valid for different choices or provider credentials. None may reach review.
test("shared setup authenticates the exact request and provider evidence before composition", async t => {
  const { services, identities, facts } = await composed(t, []);
  const fixture = sharedFixture(services, identities, facts), { input, sign, recognition } = fixture;
  const other = sharedFixture(services, identities, facts);
  let prior: ReturnType<typeof sign>;
  const verify = (change: (record: ReturnType<typeof sign>) => unknown) => sharedSettings(input, async (url, options) => {
    assert.equal(url, input.origin + "/v1/host-settings");
    assert.equal(options?.redirect, "error");
    const request = JSON.parse(String(options?.body));
    assert.equal(request.chainId, 6343);
    assert.equal(request.origin, "https://" + facts.hostname);
    assert.equal(request.addresses.publisher, identities.addresses.publisher);
    assert.equal(request.serviceInterfaceSha256, hash(serviceInterfaceBytes));
    return Response.json(change(sign(String(options?.body))));
  });
  const good = await verify(record => prior = record);
  assert.deepEqual(JSON.parse(good.services), fixture.services);
  assert.equal(good.recognition.profileSha256, fixture.services.recognition.sha256);
  // Stale registrar revision 9, mismatched single issuer, and non-10-year windows must be refused.
  for (const broken of [
    {
      ...fixture.services,
      enrollment: {
        ...fixture.services.enrollment,
        policy: { ...fixture.services.enrollment.policy, registrarRevision: "9" },
      },
    },
    {
      ...fixture.services,
      managedInputsTrust: other.input.trust,
    },
    {
      ...fixture.services,
      publishingWindow: {
        validFrom: fixture.services.publishingWindow.validFrom,
        expiresAt: fixture.services.publishingWindow.validFrom + 86_400,
      },
    },
  ]) {
    await assert.rejects(
      sharedSettings(input, async (_, options) => {
        const record = sign(String(options?.body));
        return Response.json(fixture.issue({ ...record.body, services: broken }));
      }),
      /shared_settings_mismatch/,
    );
  }
  // Only the central site denial may trigger a fresh proof. Never relay arbitrary error text.
  const denial = { error: "site_not_approved" };
  await assert.rejects(sharedSettings(input, async () => Response.json(denial, { status: 403 })),
    { message: "site_not_approved" });
  for (const response of [
    Response.json(denial, { status: 503 }),
    Response.json({ error: "site_evidence_expired" }, { status: 403 }),
    Response.json({ ...denial, extra: true }, { status: 403 }),
    new Response(JSON.stringify(denial), { status: 403 }),
    new Response('{"error":', { status: 403, headers: { "content-type": "application/json" } }),
    Object.defineProperty(Response.json(denial, { status: 403 }), "redirected", { value: true }),
  ]) {
    await assert.rejects(sharedSettings(input, async () => response), { message: "shared_settings_unavailable" });
  }
  await assert.rejects(sharedSettings(input, async () => new Response(null, { status: 503 })), /shared_settings_unavailable/);
  await assert.rejects(sharedSettings(input, async () => Response.json(prior)), /shared_request_mismatch/);
  const discussion = { ...input, intent: { ...input.intent, discussion: true } };
  await assert.rejects(sharedSettings(discussion, async (_, options) => Response.json(sign(String(options?.body)))),
    /shared_discussion_mismatch/);
  const enabled = await sharedSettings(discussion, async (_, options) => {
    const record = sign(String(options?.body));
    return Response.json(fixture.issue({ ...record.body, services: { ...fixture.services,
      songEngagement: { requested: true, veryAppId: "offline" } } }));
  });
  assert.equal(JSON.parse(enabled.services).songEngagement.veryAppId, "offline");
  await assert.rejects(verify(record => record.body));
  await assert.rejects(verify(record => other.issue(record.body)));
  await assert.rejects(verify(record => ({ ...record, body: { ...record.body, expiresAt: 0 } })));
  for (const change of [
    { recognition: undefined }, { recognition: { ...recognition, providerBindingSha256: h("7") } },
    { recognition: { ...recognition, profileSha256: h("7") } }, { recognition: { ...recognition, identifyHostChecked: false } },
    { issuedAt: 1, expiresAt: 100 }, { issuedAt: 4_000_000_000, expiresAt: 4_000_000_060 },
    { expiresAt: 4_000_000_000 }, { requestSha256: "0".repeat(64) },
    { services: { ...services, communityId: h("3") } }, { services: { ...services, controller: identities.addresses.publisher } },
    { services: { ...services, songEngagement: { requested: true, veryAppId: "offline" } } },
    { services: { ...services, enrollment: { ...services.enrollment, notice: "changed" } } },
  ]) await assert.rejects(verify(record => fixture.issue(JSON.parse(JSON.stringify({ ...record.body, ...change })))));
  await assert.rejects(sharedSettings({ ...input, intent: { ...input.intent, origin: "https://second.example" } },
    async () => Response.json(prior)));
});

for (const bound of [false, true]) test(bound
  ? "shared setup opens registration with a zero publisher after verified settings and consent"
  : "shared setup resumes review with fresh proof and keeps one approval across an interruption after approval", async t => {
  const { base, services, identities, facts, bootstrap } = await composed(t, []);
  const { input, recognition, key, services: sharedServices } = sharedFixture(services, identities, facts);
  const { trust, origin } = input;
  const file = join(base, "choices.json"), site = join(base, facts.installationId);
  await folders(base, facts.installationId + "/requests", facts.installationId + "/inbox", facts.installationId + "/public");
  await writeFile(join(site, "public/identities.json"), JSON.stringify(identities), { mode: 0o600 });
  await writeFile(join(site, "inbox/bootstrap-body.json"), JSON.stringify(bootstrap), { mode: 0o600 });
  const machine = join(base, "machine.json"), provider = join(base, "offline.mjs");
  await writeFile(machine, JSON.stringify({ facts, origin, trust, bound }));
  await writeFile(provider, `
import { signRecord } from "${linux}/installed-records.ts";
import { createHash } from "node:crypto";
globalThis.fetch = async (url, options) => {
  if (url !== "${origin}/v1/host-settings") throw Error("offline");
  const issuedAt = Math.floor(Date.now() / 1000);
  return Response.json(signRecord({ schema: "pirate.web2-host-settings/1",
    requestSha256: createHash("sha256").update(options.body).digest("hex"),
    issuedAt, expiresAt: issuedAt + 120, services: ${JSON.stringify(sharedServices)}, recognition: ${JSON.stringify(recognition)}
  }, ${JSON.stringify(trust)}, Buffer.from("${key.toString("base64")}", "base64")));
};`, { mode: 0o600 });
  const choice = { controller: services.controller, discussion: false };
  const setup = async (shared: object, args: string[] = [], extra: object = {}) => {
    await writeFile(file, JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: facts.hostname, serverIpv4: facts.serverIpv4,
      serviceUser: "pirate", shipment: { directory: base, sha256: "2".repeat(64) }, features: [], shared, ...extra }));
    const result = await run("/usr/bin/python3", ["-I", "-B", join(import.meta.dirname, "fixtures/web2-host-setup-shared.py"),
      join(linux, "web2-host-setup-cli.py"), process.execPath, machine, provider, file, ...args])
      .then(o => ({ ...o, code: 0 }), (e: { stdout: string; stderr: string; code: number }) => e);
    assert(!(result.stdout + result.stderr).includes(key.toString("base64")));
    return { ...result, last: JSON.parse(result.stderr || result.stdout.trim().split("\n").at(-1)!) };
  };
  assert.equal((await setup({ controller: services.controller })).last.error, "choices_fields_invalid");
  assert.equal((await setup(choice, [], { services: { file, sha256: "1".repeat(64) } })).last.error, "shared_choices_invalid");
  assert.equal((await setup(choice, ["--without-comments"])).last.error, "shared_choices_invalid");
  await assert.rejects(run("/usr/bin/python3", ["-I", "-B", join(linux, "web2-host-setup-cli.py"), file]),
    { code: 1, stderr: '{"error": "shared_service_unavailable"}\n' });
  const typo = await setup(choice, [], { hostname: "typo.example" });
  assert.equal(typo.last.status, "awaiting_site_consent");
  assert.equal(typo.last.choices.hostname, "typo.example");
  await missing(join(base, "typo-example"));
  const corrected = await setup(choice);
  assert.equal(corrected.last.status, "awaiting_site_consent");
  assert.equal(corrected.last.choices.hostname, facts.hostname);
  assert.equal((await setup(choice, ["--confirm-site", typo.last.confirmation])).last.error, "site_consent_mismatch");
  await missing(join(site, "steps.json"));
  const first = await setup(choice, ["--confirm-site", corrected.last.confirmation]);
  assert.equal(first.last.status, "awaiting_setup_consent", first.stderr);
  assert.equal((await setup({ ...choice, discussion: true })).last.error, "choices_changed");
  assert.equal(first.last.choices.discussion, false);
  assert.equal(first.last.choices.controller, services.controller);
  assert.equal((await setup(choice, ["--approve", first.last.confirmation])).last.error, "shared_choices_invalid");
  assert.equal((await setup(choice, ["--confirm-setup", "0".repeat(64)])).last.error, "setup_consent_mismatch");
  const approved = await setup(choice, ["--confirm-setup", first.last.confirmation]);
  assert.equal(approved.last.error, "interrupted", approved.stderr);
  const recovered = await setup(choice);
  const expected = bound ? "attended_wizard_ready" : "awaiting_funding";
  assert.equal(recovered.last.status, expected, recovered.stderr);
  if (bound) {
    const start = recovered.stdout.trim().split("\n").map((line: string) => JSON.parse(line))
      .find((row: { status?: string }) => row.status === "attended_wizard_starting");
    assert.deepEqual(start.funding, [{ name: "publisher", address: identities.addresses.publisher,
      minimumWei: services.funding.publisherMinimumWei, balanceWei: "0", chainId: 6343, funded: false }]);
  }
  await writeFile(provider, 'globalThis.fetch = async () => { throw Error("offline"); };');
  const again = await setup(choice);
  assert.equal(again.last.status, expected, again.stderr);
  assert.equal(await readFile(join(base, "events"), "utf8"), "check preflight prepare review review review sign ");
  const journal = JSON.parse(await readFile(join(site, "steps.json"), "utf8"));
  assert.equal(journal.review, journal.prepare.commitment);
  assert.equal(journal.recognition.profileSha256, services.recognition.sha256);
  const bytes = await readFile(join(journal.prepare.host, "provision.json"));
  assert.equal(journal.recognition.checkedSha256, hash(bytes));
  const provision = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(provision.wizard.configuration.policies.recognition, services.recognition);
  assert.deepEqual(provision.bindingPolicyBody.graph.applicationBindings
    .filter((item: { name: string }) => item.name === "RECOGNITION_PROFILE_JSON")
    .map((item: { text: string }) => JSON.parse(item.text)), [services.recognition]);
});
