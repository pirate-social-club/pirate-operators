// A Swarm writer on the site's own server, behind the site's own Caddy.
// Ways this can fail:
// 1. A stranger who names the site's address in a header is taken for the site.
// 2. The site's own container is refused, because it arrives from its Docker address.
// 3. That address counts on the viewers' name too, or without the token.
// 4. A writer that is away takes the site with it.
// 5. A site without a writer gets another configuration than before.
// 6. Setup offers paid Live before the writer can sell one, or for another site.
// 7. A later run of setup changes what the reviewer approved.
// 8. A full writer disk is not told, or another site's or an old report counts.
// 9. A payment is taken while the writer beside the site is silent or cannot take an upload.
// 10. A site without a writer on its server is refused for want of a report.
// 11. The operator never hears that nobody can pay for a Live, or hears for ever.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { publicIngressFrom, renderPublicIngress, startPublicIngress } from "../deploy/linux/public-ingress.ts";
import { communityPinSocket } from "../deploy/linux/community-release-path.ts";
import { listenCommunityRelease } from "../deploy/linux/community-release-socket.ts";
import { requireLiveWriter } from "../services/community-live.ts";
import { ScheduledJobs } from "../services/scheduled-jobs.ts";
import { WRITER_PORT } from "../deploy/linux/writer-ingress.ts";
import { readMediaDisk } from "../packages/community-media/room.ts";
import { socketFetch } from "./fixtures/community-pin-socket.ts";
import { ingressFixture } from "./fixtures/linux-web2-installation.ts";

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const token = "synthetic-token-of-the-site-".repeat(2), siteIpv4 = "203.0.113.10";
const inside = "172.31.240.2", siteNetwork = "172.31.240.0/28";
const writer = { writerHost: "writer.test", gatewayHost: "gateway.test", siteNetwork, siteIpv4 };

async function folder(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "writer-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function listen(server: Server, port: number) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
}
const closed = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

test("only the site's own container network is the site, and only on the writer's name", { timeout: 60_000 }, async t => {
  // CI runs this as root of its own network. The address stands for the site's container.
  await run("ip", ["address", "add", inside + "/28", "dev", "lo"]);
  t.after(() => run("ip", ["address", "del", inside + "/28", "dev", "lo"]));
  const base = await folder(t), f = await ingressFixture();
  const bee: string[] = [];
  const node = createServer((req, res) => {
    bee.push(req.url!);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await listen(node, 0);
  await mkdir(join(base, "bindings"), { mode: 0o700 });
  await writeFile(join(base, "bindings/batches.json"), '{"schema":"pirate.bee-proxy-batch-bindings/1","bindings":{}}', { mode: 0o600 });
  const { startProxy } = await import(new URL("../deploy/bee-writer/bee-proxy.mjs", import.meta.url).href);
  const proxy: Server = startProxy({ writerHost: writer.writerHost, gatewayHost: writer.gatewayHost, deniedBatches: [],
    batchBindingsFile: join(base, "bindings/batches.json"),
    sites: [{ id: "site", serviceIP: siteIpv4, serviceHash: createHash("sha256").update(token).digest("hex"),
      feedOwner: "a".repeat(40), allowedOrigins: ["https://community.test"] }] },
  { beePort: (node.address() as { port: number }).port, listenPort: WRITER_PORT });
  await once(proxy, "listening");

  const edge = await startPublicIngress({ ...f.ingress, writer }, f.lease, () => f.lease.assertHeld());
  try {
    await f.ready();
    const ask = (host: string, localAddress: string, headers: Record<string, string> = {}, method = "GET", path = "/health") =>
      new Promise<number>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: f.ingress.httpsPort, servername: host, localAddress, method, path,
          rejectUnauthorized: false, agent: false, headers: { host, ...headers } }, res => { res.resume(); resolve(res.statusCode!); });
        req.on("error", reject).end();
      });
    // The certificate of a second name can take a moment longer than the first.
    const patient = async (...args: Parameters<typeof ask>) => {
      for (let left = 50; ; left--) {
        try { return await ask(...args); } catch (error) { if (!left) throw error; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    };
    const authorization = "Bearer " + token;
    assert.equal(await patient(writer.writerHost, inside, { authorization }), 200);
    assert.deepEqual(bee.splice(0), ["/health"]);
    // Authenticated binding-file write check succeeds through Caddy and never contacts Bee.
    assert.equal(await ask(writer.writerHost, inside, { authorization, "content-length": "0" }, "POST", "/pirate-writer/bindings-check"), 200);
    assert.equal(await ask(writer.writerHost, "127.0.0.2", { authorization, "content-length": "0" }, "POST", "/pirate-writer/bindings-check"), 403);
    assert.equal(await patient(writer.gatewayHost, inside, { authorization, "content-length": "0" }, "POST", "/pirate-writer/bindings-check"), 403);
    assert.deepEqual(bee, []);

    // Even with the right token, no header makes a stranger the site.
    for (const claimed of [siteIpv4, inside])
      for (const name of ["X-Real-IP", "X-Forwarded-For", "Forwarded", "CF-Connecting-IP"])
        assert.equal(await ask(writer.writerHost, "127.0.0.2", { authorization, [name]: name === "Forwarded" ? "for=" + claimed : claimed }), 403, name);
    assert.equal(await ask(writer.writerHost, "127.0.0.2", { authorization }), 403);
    // The address alone is not enough either, and the viewers' name serves no writer.
    assert.equal(await ask(writer.writerHost, inside), 403);
    assert.equal(await ask(writer.writerHost, inside, { authorization: "Bearer " + "x".repeat(40) }), 403);
    assert.equal(await patient(writer.gatewayHost, inside, { authorization }), 403);
    assert.deepEqual(bee, []);

    // Without the writer only its two names fail.
    await closed(proxy);
    assert.equal(await ask(writer.writerHost, inside, { authorization }), 502);
    assert.equal((await f.call("/api/public/community")).status, 200);

    // What each name tells the proxy about the same caller.
    const seen: IncomingHttpHeaders[] = [];
    const recorder = createServer((req, res) => { seen.push(req.headers); res.end(); });
    await listen(recorder, WRITER_PORT);
    try {
      await ask(writer.writerHost, inside, { "X-Real-IP": "192.0.2.1" });
      await ask(writer.gatewayHost, inside, { "X-Real-IP": siteIpv4 });
      assert.deepEqual(seen.map(row => row["x-real-ip"]), [siteIpv4, inside]);
    } finally {
      await closed(recorder);
    }
  } finally {
    await edge.stop();
    if (proxy.listening) await closed(proxy);
    await closed(node);
    await f.close();
  }
});

test("the real Caddy reads the public configuration, and a site without a writer keeps its own", async t => {
  const base = await folder(t), caddy = process.env.PIRATE_CADDY_BINARY;
  assert(caddy, "pinned_Caddy_required");
  const plain = {
    schema: "pirate.linux-public-ingress/1", origin: "https://community.example", upstream: "https://127.0.0.1:43443",
    upstreamServerName: "upstream.example", upstreamCaFile: "/config/root.pem", upstreamCaSha256: "0".repeat(64),
    executable: "/tools/caddy", executableSha256: "1".repeat(64), configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy",
    httpPort: 80, httpsPort: 443, tls: { kind: "public-acme", directory: "https://acme-v02.api.letsencrypt.org/directory" },
  };
  const names = { ...writer, writerHost: "writer.example", gatewayHost: "gateway.example" };
  const text = renderPublicIngress({ ...plain, writer: names });
  assert(text.startsWith(renderPublicIngress(plain)));
  await writeFile(join(base, "Caddyfile"), text);
  const { stdout } = await run(caddy, ["adapt", "--config", join(base, "Caddyfile"), "--adapter", "caddyfile"],
    { env: { HOME: base, PATH: "/usr/bin:/bin" } });
  for (const name of ["community.example", "writer.example", "gateway.example"]) assert(stdout.includes(`"${name}"`), name);
  for (const change of [{ writerHost: "community.example" }, { writerHost: "gateway.example" }, { writerHost: "a.example {" },
    { gatewayHost: "upstream.example" }, { siteNetwork: "0.0.0.0/0" }, { siteNetwork: "203.0.113.0/24" }, { siteNetwork: "172.18.0.1/16" },
    { siteNetwork: "10.0.0.0/8" }, { siteIpv4: "nowhere" }, { extra: true }])
    assert.throws(() => publicIngressFrom({ ...plain, writer: { ...names, ...change } }), JSON.stringify(change));
});

const DRIVER = `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base, seen, live, done = Path(sys.argv[2]), json.loads(sys.argv[3]), json.loads(sys.argv[4]), json.loads(sys.argv[5])
calls, entry = [], []
class Machine(m.Host):
    setup = keys = library = base
    writer = base / "install-writer.py"
    def root(self, argv, **options):
        if argv[0] == self.docker:
            return 0, json.dumps([{"IPAM": {"Config": [{"Subnet": "172.18.0.0/16"}]}}])
        calls.append(argv[4])
        if argv[4] == "--site":
            entry.append(json.loads(Path(argv[5]).read_text()))
            return 0, json.dumps({"status": "installed", "public": seen["public"]})
        return (0 if seen["status"] == "ready" else 3), json.dumps(seen)
setup = m.Setup(Machine(), {"hostname": "a.example", "serverIpv4": "${siteIpv4}", "features": ["live"]})
(setup.root / "requests").mkdir(parents=True, exist_ok=True)
setup.done = {"measure": {"network": "n"}, "identities": {"identities": {"swarmTokenSha256": "5" * 64, "addresses": {"live-feed": "0x" + "a" * 40}}}, **done}
try: result = setup.writer(json.dumps({"live": live}).encode())
except m.Stop as stop: result = stop.report
print(json.dumps({"result": result, "calls": calls, "entry": entry, "done": setup.done.get("writer")}))
`;

test("setup fills in the writer on this server only when a Live can be sold", async t => {
  const base = await folder(t), here = { hostWallet: "0x9", gnosisRpcUrls: [] };
  const publicValues = { swarmNodeUrl: "https://writer.example", swarmGatewayUrl: "https://gateway.example", paidOwner: "0x" + "7".repeat(40) };
  const ready = { status: "ready", site: "a.example", public: publicValues, say: "The writer is ready." };
  const setup = async (seen: object = ready, live: object = here, done: object = {}) =>
    JSON.parse((await run("/usr/bin/python3", ["-I", "-B", "-c", DRIVER, program, base, ...[seen, live, done].map(row => JSON.stringify(row))])).stdout);

  const absent = await setup();
  assert.equal(absent.result.error, "live_writer_missing");
  assert.match(absent.result.next, /Install it on this server first/);
  await writeFile(join(base, "install-writer.py"), "", { mode: 0o644 });

  const waiting = await setup({ ...ready, status: "synchronizing", say: "The writer is not ready. 900 blocks are left." });
  assert.equal(waiting.result.error, "live_writer_not_ready");
  assert.match(waiting.result.next, /^The writer is not ready\. 900 blocks are left\. .*Run setup again/);
  assert.deepEqual([waiting.calls, waiting.done], [["--status"], null]);
  assert.equal((await setup({ ...ready, site: "b.example" })).result.error, "live_writer_for_another_site");

  const joined = await setup();
  const facts = { writerHost: "writer.example", gatewayHost: "gateway.example", paidOwner: publicValues.paidOwner, siteNetwork: "172.18.0.0/16" };
  assert.deepEqual([joined.result, joined.done], [facts, facts]);
  assert.deepEqual(joined.entry, [{ site: "a.example", origin: "https://a.example", serviceIP: siteIpv4, serviceHash: "5".repeat(64), feedOwner: "0x" + "a".repeat(40) }]);

  // After the review a writer that is away changes nothing and is not asked.
  const later = await setup({ ...ready, status: "starting" }, here, { prepare: {}, writer: facts });
  assert.deepEqual([later.result, later.calls], [facts, []]);
  // A writer somewhere else, or storage already held, is named in the services file.
  for (const live of [{ ...here, ...publicValues }, { hostWallet: "0x9", postageBatchId: "4" }])
    assert.deepEqual([(await setup(ready, live)).result, (await setup(ready, live)).calls], [null, []]);
});

test("the writer beside the site must say that it can take a Live, and one that is not there is not asked", async t => {
  const base = await folder(t), file = join(base, "room.json"), origin = "https://a.example";
  const ask = async (beside: boolean) => {
    const key = join(await folder(t), "readback");
    const listener = await listenCommunityRelease(key, origin, async () => new Response(null, { status: 503 }), undefined, base, beside, file);
    t.after(() => listener.close());
    const host = { fetch: (request: Request) => socketFetch(communityPinSocket(key), request) };
    let clock = 0;
    const jobs = new ScheduledJobs(() => clock, () => {});
    const heard = async () => {
      for (let minute = 0; minute < 2; minute++) {
        clock += 60_000;
        await jobs.run("live_storage", () => requireLiveWriter({ COMMUNITY_PIN_SERVICE: host }, origin), () => ({ quick: 0, longestMs: 60_000 }));
      }
      return jobs.failing();
    };
    return async () => {
      const disk = await readMediaDisk(host, origin);
      const failing = await heard();
      assert.equal(failing.length > 0, disk?.writerUnknown === true || disk?.writerFull === true);
      if (disk?.writerFull) assert.equal(failing[0]?.code, "live_disk_full");
      else if (disk?.writerUnknown) assert.equal(failing[0]?.code, undefined);
      // The room of the site's own disk is told whatever the writer says. The start of a paid Live needs it.
      assert.equal(typeof disk?.bytes, "number");
      return disk?.writerFull ? "full" : disk?.writerUnknown ? "unknown" : "room";
    };
  };
  const beside = await ask(true), alone = await ask(false);
  const says = async (change: object) => {
    await writeFile(file, JSON.stringify({ schema: "pirate.writer-room/1", site: "a.example", full: false, records: true, at: Date.now(), ...change }));
    return [await beside(), await alone()];
  };
  assert.deepEqual([await beside(), await alone()], ["unknown", "room"]);
  assert.deepEqual(await says({}), ["room", "room"]);
  assert.deepEqual(await says({ full: true }), ["full", "full"]);
  // A watch installed before the check of the records or proxy does not name them.
  assert.deepEqual(await says({ records: undefined }), ["room", "room"]);
  assert.deepEqual(await says({ proxy: true }), ["room", "room"]);
  for (const change of [{ records: false }, { records: "yes" }, { proxy: false }, { proxy: "yes" }, { full: "no" }, { site: "b.example" }, { schema: "other" },
    { at: Date.now() - 3_600_000 }, { at: Date.now() + 3_600_000 }, { at: null }, { full: true, at: Date.now() - 3_600_000 }])
    assert.deepEqual(await says(change), ["unknown", "room"], JSON.stringify(change));
  await writeFile(file, "{");
  assert.deepEqual([await beside(), await alone()], ["unknown", "room"]);
});

test("a pending playback pair cannot serve as a site or survive a change of owner or proxy", async () => {
  const driver = `
import sys, json
sys.path.insert(0, sys.argv[1])
from one_server import PlaybackAdmission
from hashlib import sha256

name, ip = "site.example", "${siteIpv4}"
owner = "0x" + "4" * 40
pair = dict(site=name, serviceIP=ip, writerHost="writer.example", gatewayHost="gateway.example",
            paidOwner="0x" + "7" * 40, serviceHash="2" * 64, playbackHash="3" * 64,
            probeReference="5" * 64, probeSha256="6" * 64)
def raw(value):
    return json.dumps(value).encode()
def refused(call):
    try:
        call()
    except ValueError:
        return
    raise AssertionError("accepted incomplete or changed admission")

class Witness(PlaybackAdmission):
    def pending(self): return candidate
    def current(self): return observed

check = Witness()
for candidate in (None, raw([pair, pair]), raw(dict(pair, feedOwner=owner)), raw(dict(pair, site="other.example")),
                  raw(dict(pair, serviceIP="192.0.2.8")), raw(dict(pair, serviceHash="0" * 64)),
                  raw(dict(pair, playbackHash=pair["serviceHash"])), raw(dict(pair, probeSha256="")),
                  raw(dict(pair, playbackHash="0" * 64)), raw(dict(pair, extra="bad")),
                  raw(pair)[:-1] + b', "serviceHash":"' + b"2" * 64 + b'"}'):
    refused(lambda: check.reserve(name, ip))
candidate = raw(pair)
saved = check.reserve(name, ip)
assert saved == pair
site = dict(id="site-example", serviceIP=ip, allowedOrigins=["https://" + name], feedOwner=owner[2:],
            serviceHash="2" * 64, playbackHash="3" * 64)
probe = dict(probeReference="5" * 64, probeSha256="6" * 64)
proxy = raw(dict(writerHost="writer.example", gatewayHost="gateway.example", sites=[site]))
files = ("a" * 64, "b" * 64, "c" * 64, sha256(proxy).hexdigest(), "d" * 64)
stamp = sha256("".join(files).encode()).hexdigest()
bound = raw(dict(pair, feedOwner=owner))
def bind():
    return check.bind(name, ip, saved, "2" * 64, owner)
for observed in (None, (candidate, raw([site]), proxy, raw(probe), files, stamp),
                 (raw(dict(pair, feedOwner="0x" + "9" * 40)), raw([site]), proxy, raw(probe), files, stamp),
                 (bound, raw([site, site]), proxy, raw(probe), files, stamp),
                 (bound, raw([dict(site, allowedOrigins=[])]), proxy, raw(probe), files, stamp),
                 (bound, raw([site]), proxy, raw(dict(probe, probeReference="a" * 64)), files, stamp),
                 (bound, raw([site]), proxy, raw(probe), files, "1" * 64)):
    refused(bind)
other = raw(dict(writerHost="other.example", gatewayHost="gateway.example", sites=[site]))
changed = (*files[:3], sha256(other).hexdigest(), files[4])
observed = (bound, raw([site]), other, raw(probe), changed, sha256("".join(changed).encode()).hexdigest())
refused(bind)
for i in range(5):
    changed = (*files[:i], "e" * 64, *files[i+1:])
    observed = (bound, raw([site]), proxy, raw(probe), changed, stamp)
    refused(bind)
observed = (bound, raw([site]), proxy, raw(probe), files, stamp)
refused(lambda: check.bind(name, ip, saved, "9" * 64, owner))
refused(lambda: check.bind(name, ip, saved, "2" * 64, "0x" + "9" * 40))
assert bind()["privateWriter"] == dict(probe, feedOwner=owner, serviceIP=ip, serviceHash="2" * 64, playbackHash="3" * 64)
assert saved == pair
`;
  await run("/usr/bin/python3", ["-I", "-B", "-c", driver, join(import.meta.dirname, "../deploy/bee-writer")]);
});

const WRITER_STATUS_DRIVER = `
import contextlib, hashlib, importlib.util, io, json, os, subprocess, sys
from pathlib import Path
writer_dir, root, run_dir = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
sys.path.insert(0, str(writer_dir))
import one_server as osv, writer_binding as wb
spec = importlib.util.spec_from_file_location("install_writer", writer_dir / "install-writer.py")
iw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(iw)

real_pins = dict(iw.PROGRAMS)
small = root / "small"
small.mkdir()
for name in real_pins:
    if name != "caddy":
        (small / name).write_bytes(name.encode())
iw.PROGRAMS = {name: hashlib.sha256(name.encode()).hexdigest() for name in real_pins}

for folder in ("var/lib", "etc/systemd/system", "opt"):
    (root / folder).mkdir(parents=True)

class FakeBeside(iw.Host):
    def __init__(self, r):
        super().__init__(r)
        self.active, self.up, self.rules, self.port_up = set(), False, True, True
        self.stall_systemd, self.timeouts = False, []
        self.answers = {"/readiness": {"status": "ready"}, "/chainstate": {"block": 1000, "chainTip": 1005}, "/peers": {"peers": [{}]}}
    def check(self): pass
    def account(self, name): return os.geteuid(), os.getegid()
    def room(self, path): return 100 * osv.GIB
    def memory(self): return 8 * osv.GIB
    def mounted(self): return self.up
    def make_disk(self, path): Path(path).write_bytes(b"disk")
    def limited(self): return self.rules
    def limit(self): self.rules = True
    def ask(self, path): return self.answers.get(path)
    def initialize_node(self, argv, password):
        keys = self.data / "keys"
        keys.mkdir(mode=0o700, exist_ok=True)
        for name in iw.KEYS:
            p = keys / name
            if not p.exists():
                p.write_text(json.dumps({"address": "ab" * 20}, separators=(",", ":")))
                p.chmod(0o600)
    def check_settings(self, argv, ids): pass
    def systemctl(self, *args, allow=(0,), seconds=120):
        unit = args[-1].removesuffix(".service")
        if args[0] == "is-active":
            self.timeouts.append(seconds)
            if self.stall_systemd:
                raise subprocess.TimeoutExpired(["systemctl", *args], seconds)
            return "active" if unit in self.active else "inactive"
        if args[0] == "start" and args[1].endswith(".mount"):
            self.up = True
        if args[0] == "restart":
            self.active.add(unit)
        return ""
    def listening(self, port):
        if port == osv.PROXY_PORT:
            return self.port_up and iw.PROXY in self.active
        return {1633: iw.BEE, 443: iw.TLS}.get(port) in self.active

real_exists = os.path.exists
os.path.exists = lambda p: True if str(p) in ("/usr/sbin/nft", "/usr/sbin/mkfs.ext4", "/usr/bin/fallocate") else real_exists(p)

host = FakeBeside(root)
choices = {"writerHost": "writer.example.test", "gatewayHost": "gateway.example.test",
           "gnosisRpcUrl": "https://rpc.example.test/k", "site": "a.example", "lineMbit": 500}
try:
    iw.Setup(host, choices, small).main()
except wb.Stop as stop:
    assert stop.status == 3 and stop.report["status"] == "awaiting_site"

real_watch = osv.watch

def probe(label):
    seen = osv.watch(host, run_dir)
    room = json.loads((run_dir / "room.json").read_bytes())
    codes = None
    if os.geteuid() == 0:
        osv.watch = lambda h: real_watch(h, run_dir)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                codes = [osv.command(["--status"], host, iw.Setup, iw.load_choices),
                         osv.command(["--watch"], host, iw.Setup, iw.load_choices)]
        finally:
            osv.watch = real_watch
    return {"label": label, "status": seen["status"], "say": seen["say"], "room": room, "codes": codes}

out = [probe("before_admit")]
entry = root / "entry.json"
entry.write_text(json.dumps({"site": "a.example", "origin": "https://a.example", "serviceIP": "203.0.113.10",
                             "serviceHash": "5" * 64, "feedOwner": "0x" + "a" * 40}))
# Interrupted first admission: sites.json written before proxy starts; repeating setup can still finish it.
interrupted = iw.Setup(host, iw.load_choices(host.etc / osv.CHOICES), host.library)
interrupted.root = (os.geteuid(), os.getegid())
interrupted.admit(str(entry))
out.append(probe("interrupted_first_admit"))

with contextlib.redirect_stdout(io.StringIO()):
    assert osv.command(["--site", str(entry)], host, iw.Setup, iw.load_choices) == 0
out.append(probe("after_admit"))

# Lost sites.json after admission must not report ready, whether the proxy runs or not.
saved_sites = (host.etc / osv.SITES).read_bytes()
(host.etc / osv.SITES).unlink()
out.append(probe("sites_missing"))
host.active.discard(iw.PROXY)
out.append(probe("sites_missing_and_inactive"))
host.active.add(iw.PROXY)
(host.etc / osv.SITES).write_bytes(saved_sites)

host.active.discard(iw.PROXY)
out.append(probe("inactive"))
host.active.add(iw.PROXY)
host.port_up = False
out.append(probe("port_closed"))
host.port_up = True

host.stall_systemd = True
out.append(probe("systemd_timeout"))
host.stall_systemd = False

(host.library / "bee-proxy.mjs").write_bytes(b"new-proxy")
out.append(probe("outdated_file"))
(small / "bee-proxy.mjs").write_bytes(b"new-proxy")
iw.PROGRAMS["bee-proxy.mjs"] = hashlib.sha256(b"new-proxy").hexdigest()
iw.Setup(host, choices, small).main()
out.append(probe("restarted"))

print(json.dumps({"pins": real_pins, "timeouts": host.timeouts, "steps": out}))
`;

test("writer --status and --watch check the running proxy after admission and reflect it in room.json", async t => {
  const base = await folder(t), runDir = join(base, "run"), writerDir = join(import.meta.dirname, "../deploy/bee-writer");
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", WRITER_STATUS_DRIVER, writerDir, base, runDir]);
  const { pins, timeouts, steps } = JSON.parse(stdout) as {
    pins: Record<string, string>;
    timeouts: number[];
    steps: { label: string; status: string; say: string; room: Record<string, unknown>; codes: [number, number] | null }[];
  };
  // Verify install-writer.py pins match the shipped JS files and status/watch use the 5s systemd timeout.
  for (const name of ["bee-proxy.mjs", "viewer-pieces.mjs"]) {
    const actual = createHash("sha256").update(await readFile(join(writerDir, name))).digest("hex");
    assert.equal(pins[name], actual, `PROGRAMS[${name}] matches shipped file`);
  }
  assert(timeouts.length > 0 && timeouts.every(t => t === 5 || t === 120));
  assert(timeouts.includes(5));
  const byLabel = Object.fromEntries(steps.map(step => [step.label, step]));
  assert.deepEqual([byLabel.before_admit!.status, byLabel.before_admit!.room.proxy], ["ready", true]);
  assert.deepEqual([byLabel.interrupted_first_admit!.status, byLabel.interrupted_first_admit!.room.proxy], ["ready", true]);
  assert.deepEqual([byLabel.after_admit!.status, byLabel.after_admit!.room.proxy], ["ready", true]);
  assert.deepEqual([byLabel.sites_missing!.status, byLabel.sites_missing!.room.proxy], ["proxy_outdated", false]);
  assert(byLabel.sites_missing!.say.includes("--site /var/lib/pirate-web2-setup/a-example/requests/writer-site.json"));
  assert(byLabel.sites_missing!.say.includes("no Live is running and no replay is still being prepared"));
  assert.deepEqual([byLabel.sites_missing_and_inactive!.status, byLabel.sites_missing_and_inactive!.room.proxy], ["proxy_not_running", false]);
  assert(byLabel.sites_missing_and_inactive!.say.includes("--site /var/lib/pirate-web2-setup/a-example/requests/writer-site.json"));
  assert(byLabel.sites_missing_and_inactive!.say.includes("no Live is running and no replay is still being prepared"));
  assert.deepEqual([byLabel.inactive!.status, byLabel.inactive!.room.proxy], ["proxy_not_running", false]);
  assert(byLabel.inactive!.say.includes("no Live is running and no replay is still being prepared"));
  assert.deepEqual([byLabel.port_closed!.status, byLabel.port_closed!.room.proxy], ["proxy_not_running", false]);
  assert.deepEqual([byLabel.systemd_timeout!.status, byLabel.systemd_timeout!.room.proxy], ["proxy_not_running", false]);
  assert.deepEqual([byLabel.outdated_file!.status, byLabel.outdated_file!.room.proxy], ["proxy_outdated", false]);
  assert(byLabel.outdated_file!.say.includes("no Live is running and no replay is still being prepared"));
  assert.deepEqual([byLabel.restarted!.status, byLabel.restarted!.room.proxy], ["ready", true]);
  if (process.getuid!() === 0) {
    assert.deepEqual(byLabel.before_admit!.codes, [0, 0]);
    assert.deepEqual(byLabel.interrupted_first_admit!.codes, [0, 0]);
    assert.deepEqual(byLabel.after_admit!.codes, [0, 0]);
    assert.deepEqual(byLabel.sites_missing!.codes, [3, 3]);
    assert.deepEqual(byLabel.sites_missing_and_inactive!.codes, [3, 3]);
    assert.deepEqual(byLabel.inactive!.codes, [3, 3]);
    assert.deepEqual(byLabel.port_closed!.codes, [3, 3]);
    assert.deepEqual(byLabel.systemd_timeout!.codes, [3, 3]);
    assert.deepEqual(byLabel.outdated_file!.codes, [3, 3]);
    assert.deepEqual(byLabel.restarted!.codes, [0, 0]);
  }
  // Feed an outdated watch report through the real host socket and ScheduledJobs:
  // new offers and live_storage see writerUnknown, while disk.bytes stays readable so running/paid Lives proceed.
  const roomFile = join(base, "room.json"), origin = "https://a.example";
  const key = join(await folder(t), "readback");
  const listener = await listenCommunityRelease(key, origin, async () => new Response(null, { status: 503 }), undefined, base, true, roomFile);
  t.after(() => listener.close());
  const host = { fetch: (request: Request) => socketFetch(communityPinSocket(key), request) };
  await writeFile(roomFile, JSON.stringify(byLabel.outdated_file!.room));
  const outdatedDisk = await readMediaDisk(host, origin);
  assert.equal(outdatedDisk?.writerUnknown, true);
  assert.equal(outdatedDisk?.writerFull, undefined);
  assert.equal(typeof outdatedDisk?.bytes, "number");
  await assert.rejects(requireLiveWriter({ COMMUNITY_PIN_SERVICE: host }, origin), /live_storage_not_ready/);

  await writeFile(roomFile, JSON.stringify(byLabel.restarted!.room));
  const readyDisk = await readMediaDisk(host, origin);
  assert.equal(readyDisk?.writerUnknown, undefined);
  await requireLiveWriter({ COMMUNITY_PIN_SERVICE: host }, origin);
});
