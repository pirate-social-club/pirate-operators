// The names page of host setup and of an upgrade. Ways this can fail:
// 1. The link in the access file does not pair, or somebody without it can read or save.
// 2. A bad name, a name that choices.json holds, or an ENS name with a key in use is saved.
// 3. An interrupted or unfinished visit counts as the owner's choice.
// 4. Root takes a name that the service account wrote without checking it again.
// 5. The chosen names do not reach the files that are signed, or reach them with other records
//    than the page showed. Without names something changes.
// 6. A rerun points to the link of a page that was killed, or a slow ENS answer cuts off a save.
// 7. Names can change after the policy was prepared, or setup goes on with closed ports.
// 8. An upgrade forgets that the owner was asked, takes a name for one that the site has, or signs
//    other names in the place of records that an earlier choice left.
// Only the root account, the network and the ENS reader are stand-ins.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { serveHostNames, type HostNamesConfiguration } from "../deploy/linux/web2-host-names.ts";
import type { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";
import { availablePorts } from "./fixtures/linux-web2-installation.ts";
import { pairBrowser } from "./fixtures/wizard-pairing.ts";

const repo = join(import.meta.dirname, ".."), program = join(repo, "deploy/linux/web2-host-setup-cli.py");
const serverIpv4 = "203.0.113.10", hostname = "a.example";

async function root(t: TestContext, ...names: string[]) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "names-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  for (const name of names) await mkdir(join(path, name), { recursive: true, mode: 0o700 });
  return path;
}

/** The owner's browser: it knows only the access file. */
async function owner(accessFile: string) {
  const link = /^Then open (http:\/\/localhost:\d+)\/#([A-Za-z0-9_-]{43})$/m.exec(await readFile(accessFile, "utf8"));
  assert(link, "the access file has no link");
  const origin = link[1]!, reply = await pairBrowser(origin, link[2]!);
  assert.equal(reply.status, 303);
  assert.equal(reply.headers.get("location"), "/?setup=web2-names");
  const cookie = reply.headers.get("set-cookie")!.split(";")[0]!;
  const read = async (): Promise<any> => (await fetch(origin + "/api/names/state", { headers: { cookie } })).json();
  const { csrf } = await read();
  const send = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const answer = await fetch(origin + "/api/names/" + path, { method: "POST", body: JSON.stringify(body),
      headers: { cookie, origin, "content-type": "application/json", "x-wizard-token": csrf, ...headers } });
    const value: any = await answer.json();
    return answer.ok ? value.view : { status: answer.status, code: value.code };
  };
  return { origin, read, send };
}

async function page(t: TestContext, change: Partial<HostNamesConfiguration> = {}, readEns?: typeof hostEnsName, base?: string) {
  base ??= await root(t, "names", "redirects", "dist");
  await writeFile(join(base, "dist/index.html"), "<title>page</title>");
  const [frontPort, innerPort] = await availablePorts(2);
  const cfg: HostNamesConfiguration = { schema: "pirate.web2-host-names/1", installationId: "a-example", hostname, serverIpv4,
    offer: ["hns", "ens"], portsClosed: false, directory: join(base, "names"), redirects: join(base, "redirects"),
    dist: join(base, "dist"), frontPort: frontPort!, innerPort: innerPort!, ...change };
  const served = await serveHostNames(cfg, { readEns });
  t.after(() => served.close());
  return { base, served, saved: () => readFile(join(base, "names/names.json"), "utf8").then(JSON.parse, () => null) };
}
const free = (async ({ ensName }: { ensName: string }) => ({ state: "ready", ensName, content: "none" })) as unknown as typeof hostEnsName;

test("the link pairs once, and nobody without it reads or saves a name", async t => {
  const { served, saved } = await page(t, {}, free);
  for (const request of [fetch(served.origin + "/api/names/state"), fetch(served.origin + "/api/names/save", { method: "POST",
    headers: { origin: served.origin, "content-type": "application/json" }, body: '{"hns":null,"ens":null}' })])
    assert.equal((await request).status, 403);
  // The code is not in the request that opens the link, so the page itself must send it.
  assert.match(await (await fetch(served.origin + "/")).text(), /<form method="post" action="\/pair">/);
  const { origin, send, read } = await owner(served.accessFile);
  assert.equal(origin, served.origin);
  assert.equal((await send("save", { hns: "club.18p", ens: null }, { "x-wizard-token": "0".repeat(64) })).status, 403);
  assert.equal(await saved(), null);
  assert.deepEqual(await read().then(({ view }) => view), { schema: "pirate.web2-host-names-view/1", state: "choose", hostname,
    offer: ["hns", "ens"], hns: null, ens: null, records: [], portsClosed: false });
  await assert.rejects(owner(served.accessFile));
});

test("both names are saved with the records to set, can change, and end the page only when the owner finishes", async t => {
  const asked: string[] = [];
  const { base, served, saved } = await page(t, { portsClosed: true }, (async (request) => {
    asked.push(request.ensName);
    return free(request);
  }) as typeof hostEnsName);
  let ended = false;
  void served.done.then(() => { ended = true; });
  const { send } = await owner(served.accessFile);
  const both = await send("save", { hns: " Club.18P. ", ens: "My-Songs.eth " });
  assert.deepEqual([both.state, both.hns, both.ens, both.portsClosed], ["saved", "club.18p", "my-songs.eth", true]);
  assert.deepEqual(both.records.map((r: { type: string; at: string }) => [r.type, r.at]), [["A", "club.18p"], ["TLSA", "_443._tcp.club.18p"]]);
  assert.equal(both.records[0].value, serverIpv4);
  assert.match(both.records[1].value, /^3 1 1 [0-9a-f]{64}$/);
  assert.deepEqual(asked, ["my-songs.eth"]);

  const other = await send("save", { hns: "club.77c", ens: null });
  assert.notEqual(other.records[1].value, both.records[1].value);
  // The first name still has the certificate whose record may be published already.
  assert.deepEqual((await send("save", { hns: "club.18p", ens: null })).records, both.records);
  assert.deepEqual((await readdir(join(base, "redirects"))).sort(), ["club.18p", "club.77c"]);

  assert.deepEqual(await send("finish", { hns: "club.77c", ens: null }), { status: 409, code: "host_names_changed" });
  assert.equal(ended, false);
  assert.equal((await send("finish", { hns: "club.18p", ens: null })).state, "done");
  await served.done;
  assert.deepEqual(await saved(), { schema: "pirate.web2-host-names-choice/1", hostname, hns: "club.18p", ens: null });
  assert.deepEqual(await send("save", { hns: null, ens: null }), { status: 409, code: "host_names_done" });
});

test("a wrong name and an ENS name that is unread or has a key are refused, and the saved names stay", async t => {
  let state = "ready";
  const { served, saved } = await page(t, {}, (async ({ ensName }: { ensName: string }) => ({ state, ensName })) as unknown as typeof hostEnsName);
  const { send } = await owner(served.accessFile);
  await send("save", { hns: "club.18p", ens: "my-songs.eth" });
  const before = await saved();
  for (const hns of ["club", "a.club.18p", "club.77", "club.localhost", "https://club.18p", "clüb.18p", hostname, 7])
    assert.deepEqual(await send("save", { hns, ens: null }), { status: 400, code: "host_names_hns_invalid" }, String(hns));
  for (const ens of ["my-songs", "my-songs.com", ".eth", "söngs.eth", "a b.eth", 7])
    assert.deepEqual(await send("save", { hns: null, ens }), { status: 400, code: "host_names_ens_invalid" }, String(ens));
  for (const [found, status, code] of [["rpc_unavailable", 503, "host_names_ens_unread"], ["key_not_named", 409, "host_names_ens_key_in_use"]] as const) {
    state = found;
    assert.deepEqual(await send("save", { hns: null, ens: "other-songs.eth" }), { status, code });
  }
  assert.deepEqual(await saved(), before);
});

test("an ENS-only upgrade still checks the name before saving", async t => {
  const { served, saved } = await page(t, { upgrade: true, offer: ["ens"] }, async ({ ensName }) =>
    ({ state: "rpc_unavailable" as const, ensName, reason: "ens_rpc_unavailable" }));
  const { send } = await owner(served.accessFile);
  assert.deepEqual(await send("save", { hns: null, ens: "site.eth" }), { status: 503, code: "host_names_ens_unread" });
  assert.equal(await saved(), null);
});

test("a name that the choices file holds is not offered, and an unfinished visit is shown again but not finished", async t => {
  const first = await page(t, { offer: ["hns"] });
  const one = await owner(first.served.accessFile);
  assert.deepEqual(await one.send("save", { hns: null, ens: "my-songs.eth" }), { status: 400, code: "host_names_ens_invalid" });
  await one.send("save", { hns: "club.18p", ens: null });
  await first.served.close();
  await assert.rejects(readFile(first.served.accessFile), { code: "ENOENT" });
  const second = await page(t, { offer: ["hns"] }, undefined, first.base);
  const two = await owner(second.served.accessFile), { view } = await two.read();
  assert.deepEqual([view.state, view.hns], ["choose", "club.18p"]);
  assert.deepEqual(await two.send("finish", { hns: "club.18p", ens: null }), { status: 409, code: "host_names_changed" });
});

/** Reads the program's lines, and opens the page that it names. */
function follow(t: TestContext, base: string, child: ReturnType<typeof spawn>) {
  t.after(() => { child.kill("SIGKILL"); });
  const rows: any[] = [];
  let text = "";
  child.stdout!.setEncoding("utf8").on("data", chunk => {
    text += chunk;
    for (let end; (end = text.indexOf("\n")) >= 0; text = text.slice(end + 1)) rows.push(JSON.parse(text.slice(0, end)));
  });
  const ended = new Promise<void>(resolve => child.once("close", () => resolve()));
  const until = async <T>(read: () => Promise<T>) => {
    for (const deadline = performance.now() + 30_000;;) {
      try { return await read(); } catch (error) {
        if (performance.now() > deadline || child.exitCode !== null) throw new Error("the program said " + JSON.stringify(rows), { cause: error });
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  };
  const last = async () => { await ended; return rows.at(-1); };
  return { base, rows, child, last, visit: () => until(async () => owner(rows[0].readThisFile)) };
}

/** The shipped step with the shipped page. `state` is what earlier steps recorded. */
async function setup(t: TestContext, options: { choices?: object; done?: object; low?: boolean; base?: string } = {}) {
  const base = options.base ?? await root(t, "k/a-example", "release/wizard", "s/a-example/inbox", "s/a-example/requests");
  await chmod(join(base, "s/a-example"), 0o755);
  await writeFile(join(base, "release/wizard/index.html"), "<title>page</title>");
  await writeFile(join(base, "s/a-example/inbox/bootstrap-body.json"), JSON.stringify({ files: { "listener/inventory.json": "1" } }));
  const [front, inner] = await availablePorts(2);
  const child = spawn("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base, node, repo, more, done, low = Path(sys.argv[2]), sys.argv[3], Path(sys.argv[4]), json.loads(sys.argv[5]), json.loads(sys.argv[6]), sys.argv[7] == "true"
class Machine(m.Host):
    setup, keys, library = base / "s", base / "k", base / "lib"
    def own(self, path): pass
    def identity(self): return {}
    def tools(self, release): return [node, "--import", str(repo / "apps/community-wizard/node_modules/tsx/dist/loader.mjs")], repo / "deploy/linux"
    def low_ports_restricted(self): return low
s = m.Setup(Machine(), {"hostname": "${hostname}", "serverIpv4": "${serverIpv4}", "features": [], "drawingSender": False, "serviceUser": "u",
    "ports": {"front": ${front}, "inner": ${inner}, "upstream": 3}, "shipment": {"sha256": "1"}, **more})
s.release, s.state, s.name = base / "release", base / "state", "site"
s.done = {"verify": {"plans": "/p"}, "engine": {"daemonId": "e"}, "measure": {"network": "n", "config": {}}, "caddy": "c", "tools": "t",
          "identities": {}, **done}
try:
    s.ask_names()
    s.check_names()
    print(json.dumps({"names": s.done["names"], "ens": s.ens_choice(), "redirect": s.facts().get("redirect")}))
except m.Stop as stop: print(json.dumps(stop.report))
`, program, base, process.execPath, repo, JSON.stringify(options.choices ?? {}), JSON.stringify(options.done ?? {}), String(options.low ?? false)],
  { stdio: ["ignore", "pipe", "inherit"] });
  return follow(t, base, child);
}

test("a rerun after a killed page never points to the old link", { timeout: 90_000 }, async t => {
  const base = await root(t, "k/a-example/names", "release/wizard", "s/a-example/inbox", "s/a-example/requests");
  const access = join(base, "k/a-example/names/owner-access.txt"), dead = "Then open http://127.0.0.1:1/#" + "A".repeat(43) + "\n";
  await writeFile(access, dead, { mode: 0o600 });
  const s = await setup(t, { base });
  for (const end = performance.now() + 30_000; !s.rows.length && performance.now() < end;) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(s.rows[0].readThisFile, access);
  assert.notEqual(await readFile(access, "utf8").catch(() => null), dead);
  await s.visit();
});

test("a save that waits for a slow ENS answer still reaches the owner", { timeout: 60_000 }, async t => {
  const { served } = await page(t, {}, (async (request) => {
    await new Promise(resolve => setTimeout(resolve, 33_000)); // Longer than other requests may take.
    return free(request);
  }) as typeof hostEnsName);
  const { send } = await owner(served.accessFile);
  assert.equal((await send("save", { hns: null, ens: "my-songs.eth" })).ens, "my-songs.eth");
});

test("setup waits for the owner and takes the Handshake name into the facts that are signed", { timeout: 90_000 }, async t => {
  const s = await setup(t), { send } = await s.visit();
  assert.equal(s.rows[0].status, "names_page_opening");
  const { records } = await send("save", { hns: "club.18p", ens: null });
  await send("finish", { hns: "club.18p", ens: null });
  const { names, ens, redirect } = await s.last();
  assert.deepEqual(s.rows[1], { status: "names_saved", hns: "club.18p", ens: null });
  assert(!JSON.stringify(s.rows).includes("#"), "the link reaches only the private file");
  assert.deepEqual(redirect, names.redirect.tls);
  assert.equal(redirect.hnsHostname, "club.18p");
  assert.equal(ens, null);
  // The same two records that the owner saw.
  assert.deepEqual(names.redirect.records, [`club.18p. A ${records[0].value}`, `_443._tcp.club.18p. TLSA ${records[1].value}`]);
  assert.deepEqual(JSON.parse(await readFile(join(s.base, "s/a-example/steps.json"), "utf8")).names, names);
});

test("no name leaves the site as it was, and a page closed early leaves no choice", { timeout: 90_000 }, async t => {
  const none = await setup(t), first = await none.visit();
  await first.send("save", { hns: null, ens: null });
  await first.send("finish", { hns: null, ens: null });
  assert.deepEqual(await none.last(), { names: { hns: null, ens: null }, ens: null, redirect: null });

  const s = await setup(t), { send } = await s.visit();
  await send("save", { hns: "club.18p", ens: null });
  s.child.kill("SIGINT");
  assert.equal((await s.last()).status, "awaiting_names");
  await assert.rejects(readFile(join(s.base, "s/a-example/steps.json")), { code: "ENOENT" });
});

test("setup refuses closed ports, a late change, a second source and a file that the page did not write", { timeout: 120_000 }, async t => {
  const closed = await setup(t, { low: true }), { send } = await closed.visit();
  assert.equal((await send("save", { hns: "club.18p", ens: null })).portsClosed, true);
  await send("finish", { hns: "club.18p", ens: null });
  assert.deepEqual(await closed.last(), { error: "hns_unprivileged_ports_required" });
  // The names are kept, so opening the ports and running setup again is enough.
  assert.equal(JSON.parse(await readFile(join(closed.base, "s/a-example/steps.json"), "utf8")).names.hns, "club.18p");

  const late = await (await setup(t, { done: { prepare: { host: "/h" } } })).last();
  assert.equal(late.error, "names_fixed_after_prepare");
  assert.match(late.next, /only together with a new release/);
  assert.deepEqual(await (await setup(t, { choices: { hnsHostname: "club.18p", ensName: "my-songs.eth" } })).last(), { error: "names_already_in_choices" });

  const swapped = await setup(t), visit = await swapped.visit();
  await visit.send("save", { hns: "club.18p", ens: null });
  await writeFile(join(swapped.base, "k/a-example/names/names.json"), JSON.stringify({ schema: "pirate.web2-host-names-choice/1", hostname,
    hns: "../../club.18p", ens: null }), { mode: 0o600 });
  await visit.send("finish", { hns: "club.18p", ens: null });
  assert.deepEqual(await swapped.last(), { error: "names_file_invalid" });
});

/** The names of an upgrade, with the shipped page. steps.json carries one run to the next. */
async function upgrade(t: TestContext, base: string, options: { ask?: boolean; low?: boolean; has?: object; names?: object } = {}) {
  const child = spawn("/usr/bin/python3", ["-I", "-B", "-c", `
import json, os, sys
from pathlib import Path
base, node, repo, o = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]), json.loads(sys.argv[4])
parts = repo / "deploy/linux/web2-upgrade-host"
sys.path.insert(0, str(parts))
import host, names, owner, prepare
from base import PYTHON, Stop
names.KEYS = prepare.KEYS = base / "k"
AS_THIS_USER = "import os, sys; sys.path.insert(0, sys.argv.pop(1)); import base; base.UID = os.getuid(); import account; sys.stdout.buffer.write(account.files(sys.argv[1:]))"
class Machine(host.Host):
    low_ports_restricted = staticmethod(lambda: o["low"])
    def as_service(self, args, data=b"", limit=65536, **_):
        return self.run([PYTHON, "-I", "-B", "-c", AS_THIS_USER, parts, *args], feed=data, limit=limit).stdout
    def release_tool(self, script, *args, **options):
        loader = repo / "apps/community-wizard/node_modules/tsx/dist/loader.mjs"
        return self.run([node, "--import", loader, repo / "deploy/linux" / script, *args], **options)
class Approved(owner.Approved):
    ssh = staticmethod(lambda: {"destination": "operator@203.0.113.9", "port": 22})
    def compose(self, action, **request):
        if action != "ens": return super().compose(action, **request)
        self.h.put(base / "w/admission.json", json.dumps(request))
        return {"state": "ready", "admissionFile": str(base / "w/admission.json")}
h = Machine("a-example", "0" * 64)
h.state, h.work = base / "s", base / "w"
steps = h.state / "steps.json"
h.done = json.loads(steps.read_bytes()) if steps.exists() else {"place": {"root": str(base / "release")}, "verify": {"imageId": "i"},
    "measure": [], "window": {"issuedAt": 1, "expiresAt": 4102444800000}, **({"names": o["names"]} if o["names"] else {})}
h.facts = {"origin": "https://${hostname}", "serverIpv4": "${serverIpv4}", "communityId": "0x" + "b" * 64, "telegram": None,
           "nextGeneration": 2, "priorExpiresAt": 4102444800000, "names": {"hns": False, "ens": False, **o["has"]}}
a = Approved(h, base)
try:
    chosen = a.names(o["ask"])
    print(json.dumps({"attempt": h.attempt(), **h.step("candidate", lambda: a.candidate(chosen))}))
except Stop as stop: print(json.dumps({"error": stop.reason, "exit": stop.status}))
`, base, process.execPath, repo, JSON.stringify({ ask: false, low: false, has: {}, names: null, ...options })], { stdio: ["ignore", "pipe", "inherit"] });
  return follow(t, base, child);
}
async function upgradeFolder(t: TestContext) {
  const base = await root(t, "k/a-example", "release/wizard", "s", "w");
  await writeFile(join(base, "release/wizard/index.html"), "<title>page</title>");
  return base;
}
const without = (rows: any[]) => rows.filter(row => !row.step);

test("an upgrade adds the names that the owner finished, and asks again until then", { timeout: 120_000 }, async t => {
  const base = await upgradeFolder(t), closed = await upgrade(t, base, { ask: true }), early = await closed.visit();
  assert.equal((await early.read()).view.upgrade, true);
  assert.match(await readFile(closed.rows[0].readThisFile, "utf8"), /ssh -L localhost:\d+:127\.0\.0\.1:\d+ operator@203\.0\.113\.9/);
  await early.send("save", { hns: "club.18p", ens: null });
  closed.child.kill("SIGINT");
  assert.deepEqual(await closed.last(), { error: "awaiting_names", exit: 3 });

  // The operator repeats the printed command, which has no --names.
  const again = await upgrade(t, base), { read, send } = await again.visit();
  assert.equal((await read()).view.hns, "club.18p");
  const { records } = await send("save", { hns: "club.18p", ens: null });
  await send("finish", { hns: "club.18p", ens: null });
  const first = await again.last();
  assert.deepEqual(first.names, { hns: "club.18p" });
  assert.equal(first.value.hnsRedirect.hnsHostname, "club.18p");
  // The certificate that the records name, so the owner can set them before the upgrade.
  assert.equal(records[1].value, "3 1 1 " + first.value.hnsRedirect.allowedSpkiSha256[0]);
  assert.equal(first.value.ensMirrorAdmission, undefined);

  const repeated = await upgrade(t, base);
  assert.deepEqual(await repeated.last(), first);
  assert.equal(without(repeated.rows).length, 1, "a finished choice opens no page");

  // Other names are another policy, so the records that the host may have signed stay untouched.
  const changed = await upgrade(t, base, { ask: true }), other = await changed.visit();
  await other.send("save", { hns: "songs.18p", ens: null });
  await other.send("finish", { hns: "songs.18p", ens: null });
  const second = await changed.last();
  assert.equal(second.value.hnsRedirect.hnsHostname, "songs.18p");
  assert.notEqual(second.keys, first.keys);
  assert.equal(second.attempt, first.attempt + 1);
});

test("an upgrade offers only a name that the site lacks, and refuses closed ports and a changed file", { timeout: 120_000 }, async t => {
  assert.deepEqual(await (await upgrade(t, await upgradeFolder(t), { ask: true, has: { hns: true, ens: true } })).last(), { error: "names_already_installed", exit: 1 });
  assert.deepEqual(await (await upgrade(t, await upgradeFolder(t), { names: { hns: "club.18p", ens: null }, has: { hns: true } })).last(),
    { error: "name_already_installed", exit: 1 });

  const closed = await upgrade(t, await upgradeFolder(t), { ask: true, low: true, has: { ens: true } }), visit = await closed.visit();
  assert.deepEqual((await visit.read()).view.offer, ["hns"]);
  assert.equal((await visit.send("save", { hns: "club.18p", ens: null })).portsClosed, true);
  await visit.send("finish", { hns: "club.18p", ens: null });
  assert.deepEqual(await closed.last(), { error: "hns_unprivileged_ports_required", exit: 1 });
  assert.deepEqual((await (await upgrade(t, closed.base)).last()).names, { hns: "club.18p" }, "open ports are enough");

  const swapped = await upgrade(t, await upgradeFolder(t), { ask: true }), page = await swapped.visit();
  await page.send("save", { hns: "club.18p", ens: null });
  await writeFile(join(swapped.base, "w/names/names.json"), JSON.stringify({ schema: "pirate.web2-host-names-choice/1", hostname,
    hns: "../../club.18p", ens: null }), { mode: 0o600 });
  await page.send("finish", { hns: "club.18p", ens: null });
  assert.deepEqual(await swapped.last(), { error: "names_file_invalid", exit: 1 });

  const base = await upgradeFolder(t), { value, names } = await (await upgrade(t, base, { names: { hns: null, ens: "my-songs.eth" } })).last();
  assert.deepEqual(names, { ens: "my-songs.eth" });
  const admission = await readFile(value.ensMirrorAdmission.file);
  assert.equal(value.ensMirrorAdmission.sha256, createHash("sha256").update(admission).digest("hex"));
  // What the release needs to make this page for this community.
  const request = JSON.parse(admission.toString("utf8"));
  assert.deepEqual([request.ensName, request.communityId, request.hostname], ["my-songs.eth", "0x" + "b".repeat(64), hostname]);
  const plain = await (await upgrade(t, await upgradeFolder(t))).last();
  assert.deepEqual([plain.names, plain.value.hnsRedirect, plain.value.ensMirrorAdmission], [{}, undefined, undefined]);
});
