import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { acceptPrimaryApproval, primaryAdmission } from "../deploy/linux/primary-admission.ts";
import { requireCanonicalTrust } from "../deploy/linux/shared-ingress.ts";
import { publicIngressFrom, renderPublicIngress, type PublicIngress } from "../deploy/linux/public-ingress.ts";
import { runHostCompose } from "../deploy/linux/web2-host-compose-cli.ts";
import { composeHost, composeHostIngress, composeLayout, type HostFacts } from "../deploy/linux/web2-host-compose.ts";
import { handshakeRecords } from "../apps/community-wizard/server/web2-handshake-records.ts";
import { createHostIdentities, createRedirectLeaf, redirectRecords } from "../deploy/linux/web2-host-keys.ts";
import { writeSongPlan } from "./fixtures/web2-song-migrations.ts";
import { h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";
import { primaryRegistrarKeys } from "../packages/community-setup/primary-registrar.ts";

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const serverIpv4 = "203.0.113.10";

async function root(t: TestContext, ...names: string[]) {
  const path = await mkdtemp(join(tmpdir(), "setup-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  for (const name of names) await mkdir(join(path, name), { recursive: true, mode: 0o700 });
  return path;
}

/** Run `code` with the shipped setup program loaded as `m`. */
async function python(code: string, ...args: string[]) {
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
${code}`, program, ...args]);
  return JSON.parse(stdout);
}

function readChoices(file: string) {
  return python(`
try: print(json.dumps(m.load_choices(sys.argv[2])))
except m.Stop as stop: print(json.dumps(stop.report))`, file);
}

test("the choices accept one optional Handshake name and refuse anything else", async t => {
  const base = await root(t), file = join(base, "choices.json");
  const chosen = { schema: "pirate.web2-host-setup/1", hostname: "community.example", serverIpv4, features: [],
    shipment: { directory: "/srv/shipment", sha256: "1".repeat(64) } };
  const load = async (change: object) => {
    await writeFile(file, JSON.stringify({ ...chosen, ...change }));
    return readChoices(file);
  };
  const plain = await load({});
  assert(!("error" in plain) && !("hnsHostname" in plain));
  for (const hnsHostname of ["club.18p", "club.77c", "club.c22"])
    assert.deepEqual(await load({ hnsHostname }), { ...plain, hnsHostname });
  for (const hnsHostname of [null, 7, "", "club", "a.club.18p", "Club.18p", "club.18p.", ".18p", "club.18p\n", " club.18p", "club.18p:443",
    "https://club.18p", "club.18p/", "club.18p?x", "user@club.18p", "*.18p", "-club.18p", "club-.18p", "ab--c.18p", "192.0.2.1", "club.77",
    "club.0x7", "club.0xff", "::1", "[::1]", "club.localhost", "clüb.18p", "x".repeat(64) + ".18p", "community.example"])
    assert.deepEqual(await load({ hnsHostname }), { error: "choices_hns_hostname_invalid" }, String(hnsHostname));
});

const primaryChoice = { schema: "pirate.web2-host-setup/1", hostname: "site.hnstest", hostnameMode: "hns-primary",
  serverIpv4, features: [], shipment: { directory: "/srv/shipment", sha256: "1".repeat(64) } };

test("primary Handshake choices preserve one explicit origin without admitting it", async t => {
  const base = await root(t), file = join(base, "choices.json");
  const load = async (change: object) => {
    await writeFile(file, JSON.stringify({ ...primaryChoice, ...change }));
    return readChoices(file);
  };
  const plain = await load({ hostnameMode: undefined });
  assert.equal(plain.hostname, "site.hnstest");
  assert(!("hostnameMode" in plain || "hnsHostname" in plain));
  const selected = await load({});
  assert.deepEqual(selected, { ...plain, hostnameMode: "hns-primary" });

  // Supply only synthetic leaf metadata to the structural composer. No key or listener exists.
  const caddy = join(base, "caddy");
  await writeFile(caddy, "fixture");
  const { hostname, features, ports, serverIpv4: address } = selected;
  const primary = { hnsHostname: hostname, tlsCertFile: "/manual/leaf", tlsKeyFile: "/manual/key",
    tlsCertSha256: "2".repeat(64), allowedSpkiSha256: ["3".repeat(64)] };
  const described = await composeHostIngress({ schema: "pirate.web2-host-facts/1", hostname, features, ports,
    serverIpv4: address, paths: { state: base, caddy }, primary }, { hostname, upstreamCaSha256: "4".repeat(64) });
  const ingress = publicIngressFrom(JSON.parse(JSON.stringify(described)));
  assert.equal(ingress.origin, "https://site.hnstest");
  assert.equal(ingress.upstreamServerName, "site.hnstest");
  assert.deepEqual(ingress.tls, { kind: selected.hostnameMode, entrance: primary });
  assert(!("hnsRedirect" in ingress));
  assert.throws(() => requireCanonicalTrust(ingress), /hns_primary_trust_unavailable/);

  for (const field of ["schema", "hostname", "serverIpv4", "shipment", "features"])
    assert.equal((await load({ [field]: undefined })).error, "choices_fields_invalid", field);
  for (const hostname of ["site", "sub.site.hnstest", "Site.hnstest", "site.hnstest.", "site.77", "site.0xff",
    "site.localhost", "ab--c.hnstest", "site.xn--test", "site.hnstest:443", "https://site.hnstest"])
    assert.ok((await load({ hostname })).error, hostname);
  for (const change of [{ hostnameMode: true }, { hostnameMode: null }, { hostnameMode: "public-acme" },
    { hnsHostname: hostname }, { hnsHostname: "other.hnstest" }, { ensMirrorAdmissionFile: "/manual/admission" }, { primary }])
    assert.ok((await load(change)).error, JSON.stringify(change));
  const both = { ensName: "other.eth", features: ["live"] };
  for (const change of [{ hnsHostname: "other.hnstest" }, { ensMirrorAdmissionFile: "/manual/admission" }])
    assert.deepEqual(await load({ ...both, ...change }), { error: "hns_primary_selection_invalid" });
  for (const change of [{ primary }, { verified: true }])
    assert.deepEqual(await load({ ...both, ...change }), { error: "choices_fields_invalid" });
  assert.deepEqual(await load({ ...both, ensName: "other.example" }), { error: "choices_ens_name_invalid" });
  assert.deepEqual(await load({ ...both, features: ["live", "live"] }), { error: "choices_features_invalid" });
  assert.deepEqual(await load({ ensRpcUrl: "https://rpc.example" }), { error: "choices_ens_name_missing" });
  await writeFile(file, JSON.stringify(primaryChoice).replace("{", '{"hostname":"other.hnstest",'));
  assert.ok((await readChoices(file)).error);
});

for (const [label, selection] of [
  ["", {}],
  [" with .eth only", { ensName: "other.eth" }],
  [" with Live only", { features: ["live"] }],
  [" with .eth and Live", { ensName: "other.eth", features: ["live"] }],
] as const) {
  test(`primary Handshake choices${label} stop the setup command before it takes the recognition file`, async t => {
    const base = await root(t), file = join(base, "choices.json"), marker = join(base, "recognition-key.json");
    const choices = { ...primaryChoice, ...selection, recognition: { binding: join(base, "binding"), credentials: marker } };
    await writeFile(marker, "untouched", { mode: 0o600 });
    await writeFile(file, JSON.stringify(choices));
    assert.deepEqual(await readChoices(file), { ...choices, drawingSender: false, installDocker: false,
      ports: { front: 8789, inner: 8790, upstream: 29443 } });
    for (const args of [[], ["--names"], ["--approve", "1".repeat(64)], ["--stop-attended"]]) {
      await assert.rejects(run("/usr/bin/python3", ["-I", "-B", program, file, ...args]),
        (failure: { code: number; stderr: string; stdout: string }) => {
          assert.equal(failure.code, 1);
          assert.equal(failure.stdout, "");
          assert.deepEqual(JSON.parse(failure.stderr), { error: "hns_primary_trust_unavailable" });
          return true;
        });
      assert.equal(await readFile(marker, "utf8"), "untouched");
    }
  });
}

test("only a pinned primary release may take credentials and prepare the host", async t => {
  const base = await root(t), file = join(base, "choices.json"), marker = join(base, "recognition-key.json");
  const services = { file: join(base, "services"), sha256: "2".repeat(64) };
  // A setup that has begun, so that it is not asked about comments first.
  await mkdir(join(base, primaryChoice.hostname.replaceAll(".", "-")));
  await writeFile(join(base, primaryChoice.hostname.replaceAll(".", "-"), "steps.json"), "{}");
  for (const recognition of [undefined, { binding: join(base, "binding"), credentials: marker }]) {
    await writeFile(file, JSON.stringify({ ...primaryChoice, services, recognition }));
    for (const args of [[], ["--names"], ["--approve", "1".repeat(64)], ["--stop-attended"]]) {
      const attempt = async (pin: string) => {
        await writeFile(marker, "untouched", { mode: 0o600 });
        return python(`
import contextlib, io
class Machine(m.Host):
    setup = keys = library = runtime = Path(sys.argv[2]).parent
    def check(self): raise m.Stop("host_preparation_started")
${pin}
with contextlib.redirect_stderr(io.StringIO()) as output:
    code = m.main(sys.argv[2:], Machine())
print(json.dumps([code, json.loads(output.getvalue())["error"], Path(sys.argv[2]).with_name("recognition-key.json").exists()]))`, file, ...args);
      };
      assert.deepEqual(await attempt("m.PRIMARY_REGISTRAR_SHA256 = None"), [1, "hns_primary_trust_unavailable", true]);
      assert.equal(await readFile(marker, "utf8"), "untouched");
      assert.deepEqual(await attempt(""), [1, "host_preparation_started", !recognition]);
    }
  }
});

// The pin could name another file, a release could carry a changed one, or a
// site could accept an approval that only claims the pinned key ID.
test("the shipped registrar pin is exact and trusts no other key", async t => {
  const module = "packages/community-setup/primary-registrar.ts";
  const actual = createHash("sha256").update(await readFile(join(import.meta.dirname, "..", module))).digest("hex");
  const verify = (mode: string | null, digest: string | null) => python(`
mode, path, digest = json.loads(sys.argv[2])
s = object.__new__(m.Setup)
s.c = {"drawingSender": False, **({"hostnameMode": mode} if mode else {})}
s.inbox = Path(sys.argv[3])
own = {name: pin for name, pin in s.program().items() if name != path}
(s.inbox / "bootstrap-body.json").write_text(json.dumps({"root": "/release", "files": {**own, **({path: digest} if digest else {})}}))
(s.inbox / "release-build-manifest.json").write_text(json.dumps({"oci": {"planDirectory": "/plans"}}))
s.receiver = lambda action: (None, "{}")
try: print(json.dumps(s.verify()))
except m.Stop as stop: print(json.dumps(stop.report))`, JSON.stringify([mode, "source/" + module, digest]), base);
  const base = await root(t, "wizard"), verified = { release: "/release", plans: "/plans" };
  const refused = { error: "setup_program_not_from_this_release" };
  assert.deepEqual(await verify("hns-primary", actual), verified);
  assert.deepEqual(await verify("hns-primary", "0".repeat(64)), refused);
  assert.deepEqual(await verify("hns-primary", null), refused);
  assert.deepEqual(await verify(null, "0".repeat(64)), verified);
  assert.deepEqual(await runHostCompose("primary-trust", join(base, "unused")), { state: "challenge-only" });

  const ids = { communityId: h("1"), installationId: h("2"), enrollmentId: h("3") };
  const placement = { ipv4: serverIpv4, ipv6: null, hostFingerprint: "4".repeat(64) };
  const entrance = await createRedirectLeaf(base, primaryChoice.hostname), origin = "https://" + primaryChoice.hostname;
  const ingress = { origin, configurationFile: join(base, "Caddyfile"),
    tls: { kind: "hns-primary", entrance, placement } } as unknown as PublicIngress;
  assert.deepEqual(requireCanonicalTrust(ingress), placement);
  const body = { schema: "pirate.hns-primary-approval/1", origin, ...ids, ...placement,
    spkiSha256: entrance.allowedSpkiSha256[0], issuedAt: 1, sequence: 1 };
  for (const { keyId } of primaryRegistrarKeys) {
    const other = generateKeyPairSync("ed25519");
    const approval = signRecord(body, { keyId, spki: other.publicKey.export({ type: "spki", format: "der" }).toString("base64") },
      other.privateKey.export({ type: "pkcs8", format: "der" }));
    await assert.rejects(acceptPrimaryApproval(ingress, ids, approval), /signature/);
  }
  assert.equal(await primaryAdmission(ingress, ids), "hns_primary_approval_missing");
});

// An emptied list, a third key or a successor that repeats the first one
// could leave a release without the trust that its checksum appears to give.
test("a release trusts one registrar key or two different ones and nothing else", async () => {
  const spki = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const [first, second, third] = ["first", "second", "third"].map(keyId => ({ keyId, spki: spki() }));
  const admitted = async (keys: object[]) => JSON.parse((await run(process.execPath, ["--input-type=module", "-e", `
import { registerHooks } from "node:module";
registerHooks({ load: (url, context, next) => url.endsWith("/primary-registrar.ts") ? { shortCircuit: true, format: "module",
  source: "export const primaryRegistrarKeys = " + process.argv[1] } : next(url, context) });
const { requireRegistrarPins } = await import(process.argv[2]);
try { console.log(JSON.stringify(requireRegistrarPins().length)); }
catch (error) { console.log(JSON.stringify(error.message)); }`, JSON.stringify(keys),
    new URL("../deploy/linux/primary-admission.ts", import.meta.url).href])).stdout);
  const cases: [object[], unknown][] = [[[first], 1], [[first, second], 2]];
  for (const keys of [[], [first, second, third], [first, { ...second, keyId: "first" }], [first, { ...first, keyId: "second" }]])
    cases.push([keys, "hns_primary_trust_unavailable"]);
  assert.deepEqual(await Promise.all(cases.map(([keys]) => admitted(keys))), cases.map(([, expected]) => expected));
});

test("interrupted setup keeps the exact hostname and mode and treats old records as ordinary", async t => {
  const base = await root(t, "site-hnstest"), file = join(base, "site-hnstest/steps.json");
  const ordinary = { hostname: primaryChoice.hostname, serverIpv4, features: [], drawingSender: false,
    serviceUser: "operator", ports: { front: 8789, inner: 8790, upstream: 29443 },
    shipment: primaryChoice.shipment.sha256, communityKey: null };
  const primary = { ...ordinary, hostnameMode: "hns-primary" };
  const redirect = { ...ordinary, hnsHostname: "other.hnstest" };
  // Synthetic interruptions only. Read the fixed choices without running setup or granting trust.
  const resume = async (saved: object, selection: object) => {
    const bytes = JSON.stringify({ choices: saved });
    await writeFile(file, bytes);
    const result = await python(`
class Machine(m.Host):
    setup = Path(sys.argv[2])
s = m.Setup(Machine(), json.loads(sys.argv[3]))
try:
    s.recorded()
    print(json.dumps(s.fixed))
except m.Stop as stop:
    print(json.dumps(stop.report))`, base, JSON.stringify({ ...ordinary, ...selection, shipment: primaryChoice.shipment }));
    assert.equal(await readFile(file, "utf8"), bytes);
    return result;
  };
  assert.deepEqual(await resume(ordinary, {}), ordinary);
  assert.deepEqual(await resume(redirect, { hnsHostname: redirect.hnsHostname }), redirect);
  assert.deepEqual(await resume(primary, { hostnameMode: "hns-primary" }), primary);
  const changed = { error: "choices_changed" };
  assert.deepEqual(await resume(primary, {}), changed);
  assert.deepEqual(await resume(primary, { hostnameMode: "public-acme" }), changed);
  assert.deepEqual(await resume(ordinary, { hostnameMode: "hns-primary" }), changed);
  assert.deepEqual(await resume({ ...primary, hostname: "other.hnstest" }, { hostnameMode: "hns-primary" }), changed);
  assert.deepEqual(await resume(redirect, {}), changed);
});

test("setup records, requests and shows the name only when it was chosen", async t => {
  const base = await root(t);
  const steps = async (chosen: object, low: boolean) => {
    await rm(join(base, "state"), { recursive: true, force: true });
    return python(`
class Checked(m.Setup):
    def node(self, script, *args, **options): return json.loads(Path(args[3]).read_text())
    def write(self, path, data, *args, **options): path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data if type(data) is bytes else data.encode())
    def directory(self, path, *args, **options): made.append(Path(path).name); return Path(path)
    def claim(self): pass  # No folder is made here.
class Machine(m.Host):
    setup = keys = library = tmpfiles = Path(sys.argv[2]); roots = ()
    def root(self, *args): return 0, ""
    def port_free(self, port): return True
    def low_ports_restricted(self): return sys.argv[4] == "true"
made, c = [], {"hostname": "a.example", "serverIpv4": "203.0.113.10", "features": [], "drawingSender": False, "serviceUser": "u",
     "ports": {"front": 1, "inner": 2, "upstream": 3}, "shipment": {"sha256": "1"}, **json.loads(sys.argv[3])}
s = Checked(Machine(), c)
s.recorded()
s.place({"release": sys.argv[2] + "/release/r", "plans": sys.argv[2] + "/state/plans"})
s.done = {"verify": {"plans": str(s.state / "plans")}, "engine": {"daemonId": "e"}, "measure": {"network": "n", "config": {}},
          "caddy": "c", "tools": "t", "identities": {"redirect": {"tls": {"hnsHostname": "club.18p"}, "records": ["r"]}}}
try: s.clear(); clear = "ok"
except m.Stop as stop: clear = stop.report
s.folders()
print(json.dumps({"fixed": s.fixed, "made": made, "request": s.identities(), "facts": s.facts(), "clear": clear}))`,
    base, JSON.stringify(chosen), String(low));
  };
  const plain = await steps({}, true);
  assert(!/hns|redirect/i.test(JSON.stringify(plain)));
  const named = await steps({ hnsHostname: "club.18p" }, false);
  assert.equal(named.fixed.hnsHostname, "club.18p");
  assert.deepEqual(named.made.filter((name: string) => !plain.made.includes(name)), ["redirect"]);
  assert.deepEqual(named.request.redirect, { directory: join(base, "a-example/redirect"), hnsHostname: "club.18p", serverIpv4 });
  assert.deepEqual(named.facts.redirect, { hnsHostname: "club.18p" });
  assert.equal(named.clear, "ok");
  // A return can stop before its copy is in place. A name that is added then finds its folder.
  const returning = await steps({ returning: { copySha256: "2" } }, false);
  assert.deepEqual(returning.made.filter((name: string) => !plain.made.includes(name)), ["redirect"]);
  // The shared listener gives Caddy no capability, so ports 80 and 443 must be open to it.
  assert.deepEqual((await steps({ hnsHostname: "club.18p" }, true)).clear, { error: "hns_unprivileged_ports_required" });
});

test("the permanent unit gets the low port capability only for a Handshake name or a restricted host", async t => {
  const base = await root(t), system = join(base, "system");
  const settings = async (chosen: object, low: boolean) => {
    await rm(system, { recursive: true, force: true });
    await mkdir(system);
    const calls = await python(`
class Checked(m.Setup):
    def write(self, path, data, *args, **options): path.write_bytes(data if type(data) is bytes else data.encode())
    def directory(self, path, *args, **options): path.mkdir(exist_ok=True); return path
    def agent(self, action): calls.append(action)
class Machine(m.Host):
    setup = keys = library = tmpfiles = Path(sys.argv[2]); system = Path(sys.argv[2]) / "system"; commands = Path(sys.argv[2]); roots = ()
    def root(self, argv, **options): calls.append(argv[1:])
    def low_ports_restricted(self): return sys.argv[4] == "true"
calls = []
s = Checked(Machine(), {"hostname": "a.example", "serverIpv4": "203.0.113.10", "features": [], "drawingSender": False, "serviceUser": "u",
     "ports": {"front": 1, "inner": 2, "upstream": 3}, "shipment": {"sha256": "1"}, **json.loads(sys.argv[3])})
s.state, s.release = Path("/srv/state"), Path(sys.argv[2])
if not (s.release / "source").exists(): (s.release / "source").symlink_to(Path(sys.argv[1]).parents[2])
import hashlib
def unit(name):
    path = Path(sys.argv[2]) / name; path.write_text("[Service]\\nUser=u\\n")
    return {"unitName": name, "emittedUnitPath": str(path), "unitSha256": hashlib.sha256(path.read_bytes()).hexdigest()}
s.done = {"agent_unit": unit(s.units["agent"]), "provisioned": unit(s.units["web"])}
s.install_units()
print(json.dumps(calls))`, base, JSON.stringify(chosen), String(low));
    assert.equal(calls.at(-1), "verify-unit");
    assert.deepEqual(await readFile(join(base, "community-open")), await readFile(join(program, "../web2-upgrade-host/open.py")));
    const [folder] = (await readdir(system)).filter(name => name.endsWith(".d"));
    assert.deepEqual(await readdir(join(system, folder!)), ["site.conf"]);
    assert.equal(await readFile(join(system, folder!.slice(0, -2)), "utf8"), "[Service]\nUser=u\n");
    return readFile(join(system, folder!, "site.conf"), "utf8");
  };
  const plain = "[Service]\nEnvironment=HOME=/srv/state\n";
  const capable = plain + "AmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\n";
  assert.equal(await settings({}, false), plain);
  assert.equal(await settings({}, true), capable);
  assert.equal(await settings({ hnsHostname: "club.18p" }, false), capable);
  assert.equal(await settings({ hnsHostname: "club.18p" }, true), capable);
});

test("the redirect leaf names exactly one host for thirty years and its records match its key", async t => {
  const base = await root(t, "redirect", "partial");
  const made = await createRedirectLeaf(join(base, "redirect"), "club.77c");
  const pem = await readFile(made.tlsCertFile), cert = new X509Certificate(pem);
  assert.equal(cert.subjectAltName, "DNS:club.77c");
  assert(!cert.ca && cert.verify(cert.publicKey));
  const years = (Date.parse(cert.validTo) - Date.now()) / (365 * 86_400_000);
  assert(years > 29.9 && years < 30.1, String(years));
  for (const file of [made.tlsCertFile, made.tlsKeyFile]) assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal(made.tlsCertSha256, createHash("sha256").update(pem).digest("hex"));
  // Independently of the program: OpenSSL extracts the key and Node only hashes it.
  const { stdout: spkiPem } = await run("openssl", ["x509", "-in", made.tlsCertFile, "-noout", "-pubkey"]);
  const spki = createHash("sha256").update(Buffer.from(spkiPem.replace(/-----[^-]+-----|\s/g, ""), "base64")).digest("hex");
  assert.deepEqual(made.allowedSpkiSha256, [spki]);
  assert.deepEqual(redirectRecords(made, serverIpv4), [
    "club.77c. A 203.0.113.10", "_443._tcp.club.77c. TLSA 3 1 1 " + spki]);
  // The Wizard shows the same records, without the final dots.
  assert.deepEqual(handshakeRecords(made, serverIpv4), { hostname: "club.77c", records: [
    { type: "A", at: "club.77c", value: serverIpv4 },
    { type: "TLSA", at: "_443._tcp.club.77c", value: "3 1 1 " + spki }] });

  // Repeating reports the same leaf. Setup never replaces a published key.
  assert.deepEqual(await createRedirectLeaf(join(base, "redirect"), "club.77c"), made);
  assert.deepEqual((await readdir(join(base, "redirect"))).sort(), ["leaf.key", "leaf.pem"]);
  await assert.rejects(createRedirectLeaf(join(base, "redirect"), "club.c22"));
  // A key whose certificate never appeared was never reported, so it can go.
  await writeFile(join(base, "partial/leaf.key"), "partial", { mode: 0o600 });
  await writeFile(join(base, "partial/leaf.pem.new"), "partial", { mode: 0o600 });
  const again = await createRedirectLeaf(join(base, "partial"), "club.77c");
  assert.notDeepEqual(again.allowedSpkiSha256, made.allowedSpkiSha256);
  assert.deepEqual((await readdir(join(base, "partial"))).sort(), ["leaf.key", "leaf.pem"]);
  await writeFile(made.tlsKeyFile, await readFile(again.tlsKeyFile));
  await assert.rejects(createRedirectLeaf(join(base, "redirect"), "club.77c"), /key_mismatch/);
  await mkdir(join(base, "bad"), { mode: 0o700 });
  await assert.rejects(createRedirectLeaf(join(base, "bad"), "192.0.2.1"));
  assert.deepEqual(await readdir(join(base, "bad")), []);
});

test("a chosen name composes into the signed ingress, and without one nothing changes", async t => {
  const base = await root(t, "public", "state/inputs", "state/plans", "keys/roles", "keys/redirect", "bin", "tools");
  const at = (path: string) => join(base, path), request = at("request.json");
  await writeFile(request, JSON.stringify({ record: at("public"), inputs: at("state/inputs"), roles: at("keys/roles"), hostname: "community.example",
    communityKey: h("a"), redirect: { directory: at("keys/redirect"), hnsHostname: "club.18p", serverIpv4 } }), { mode: 0o600 });
  const { identities, redirect } = await runHostCompose("identities", request) as {
    identities: Awaited<ReturnType<typeof createHostIdentities>>; redirect: { tls: NonNullable<HostFacts["redirect"]>; records: string[] } };
  assert.deepEqual(redirect.records, redirectRecords(redirect.tls, serverIpv4));
  for (const name of ["docker", "caddy", "ca"]) await writeFile(join(base, "bin", name), name);
  const facts: HostFacts = {
    schema: "pirate.web2-host-facts/1", installationId: "community-example", hostname: "community.example", serverIpv4,
    serviceUser: "pirate", features: [],
    paths: { state: at("state"), plans: at("state/plans"), keys: at("keys"), runtime: "/run/pirate-test", issuer: at("keys/issuer"),
      signed: at("keys/signed"), systemd: "/etc/systemd/system", canonicalCa: at("bin/ca"), caddy: at("bin/caddy"),
      docker: at("bin/docker"), dockerSocket: "/run/docker.sock", tools: at("tools") },
    ports: { front: 8789, inner: 8790, upstream: 31443 }, units: { web: "web.service", agent: "agent.service" },
    containerName: "pirate-a", network: "n".repeat(64), daemonId: "ENGINE", containerConfig: { User: "1000:1000" },
  };
  const services = await hostServicesFixture(identities.communityId, []);
  const inventory = await writeSongPlan(at("tools"));
  const bootstrap = { root: at("release"), sourceHead: "a".repeat(40), sourceTree: "b".repeat(40), imageId: "sha256:" + "3".repeat(64),
    files: { ...inventory, ...Object.fromEntries(["application.mjs", "source/services/community-application.ts"].map(name => [name, "4".repeat(64)])) },
    artifactDigest: h("1"), sourceDigest: h("2") } as unknown as Web2BootstrapRelease;
  const now = Date.now();
  const compose = (change: Partial<HostFacts>) => composeHost({ facts: { ...facts, ...change }, services, identities, bootstrap, now,
    issuer: { issuerDigest: "4".repeat(64), trust: { keyId: "host", spki: "spki" } } });
  // The pin admits only the leaf of this hostname, and only at this server.
  await assert.rejects(compose({ primary: redirect.tls }), /hns_primary_selection_invalid/);
  await mkdir(at("keys/primary"), { mode: 0o700 });
  const chosen = await compose({ primary: await createRedirectLeaf(at("keys/primary"), facts.hostname) });
  const { tls } = chosen.provision.bindingPolicyBody.ingress!;
  assert(tls.kind === "hns-primary");
  assert.equal(tls.placement?.ipv4, serverIpv4);
  const plain = await compose({}), named = await compose({ redirect: redirect.tls });
  const ingress = named.provision.bindingPolicyBody.ingress!;
  assert.deepEqual(ingress.hnsRedirect, redirect.tls);
  assert.match(renderPublicIngress(ingress), /https:\/\/club\.18p \{[^]*redir https:\/\/community\.example\/ 302/);
  // The release is imported before a name can be chosen on the names page. The
  // shipped receiver must accept that early file and the later one with a name.
  const early = await composeLayout(facts, bootstrap);
  assert(!/hns|redirect/i.test(JSON.stringify(early)));
  assert.deepEqual(await composeLayout({ ...facts, redirect: redirect.tls }, bootstrap), early);
  await writeFile(at("receiver.json"), JSON.stringify({ files: [early, named.provision], body: bootstrap, plan: at("state/plans"),
    expected: { Id: bootstrap.imageId, User: "1000:1000", Entrypoint: [at("release/toolchain/node")],
      Cmd: [at("release/full-launch.mjs"), at("state/plans/web2-launch.json")] } }));
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
s = importlib.util.spec_from_file_location("receiver", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
v = json.load(open(sys.argv[2]))
def answer(cfg, expected):
    try: m.target(cfg, v["body"], v["plan"], expected); return "accepted"
    except Exception as error: return str(error)
print(json.dumps([*(answer(cfg, v["expected"]) for cfg in v["files"]), answer(v["files"][1], {**v["expected"], "User": "0:0"})]))`,
    join(import.meta.dirname, "../deploy/linux/web2-release-shipment-cli.py"), at("receiver.json")]);
  assert.deepEqual(JSON.parse(stdout), ["accepted", "accepted", "target_image_mismatch"]);

  delete ingress.hnsRedirect;
  assert.deepEqual(named, plain);
  // Composition is strict: only a restart tolerates a damaged leaf.
  await writeFile(redirect.tls.tlsCertFile, "damaged");
  await assert.rejects(compose({ redirect: redirect.tls }), /hns_tls_cert_changed/);
});
