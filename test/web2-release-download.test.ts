// The program that brings a public release to a server, against a real HTTPS server.
// Ways this can fail:
// 1. A broken line starts again from zero, or ends with half a file.
// 2. Someone edits the public release, and the server uses the other files.
// 3. A repeat needs the network although every file is there.
// 4. A dead line keeps the command waiting for ever.
//    A TLS or connection error counts as final, or is repeated without a pause.
// 5. A redirect leaves HTTPS, or another account can change the folder.
// 6. `community-upgrade` with a commit starts a program from another place than that release.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { type AddressInfo, connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile), python = "/usr/bin/python3";
const linux = join(import.meta.dirname, "../deploy/linux"), cli = "web2-upgrade-host-cli.py";
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const commit = "0123456789abcdef0123456789abcdef01234567";

async function publicRelease(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "web2-release-download-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  await run("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost", "-keyout", join(base, "key"), "-out", join(base, "cert")]);

  // A release whose upgrade program only says that it ran.
  const tree = join(base, "tree/release/source/deploy/linux"), program = "import sys; print('started', *sys.argv[1:])\n";
  await mkdir(join(tree, "web2-upgrade-host"), { recursive: true });
  await writeFile(join(tree, cli), program);
  await writeFile(join(tree, "web2-upgrade-host/base.py"), "");
  await run("tar", ["-C", join(base, "tree"), "-cf", join(base, "primary.tar"), "release"]);
  const files: Record<string, Buffer> = {
    "release-primary.tar": await readFile(join(base, "primary.tar")),
    "image.tar": Buffer.alloc(3_000_000, "image"),
    "release-build-manifest.json": Buffer.from("{}"),
    "bootstrap-body.json": Buffer.from(JSON.stringify({ files: {
      ["source/deploy/linux/" + cli]: sha256(program), "source/deploy/linux/web2-upgrade-host/base.py": sha256(""),
    } })),
    "web2-release-shipment-cli.py": Buffer.from("receiver"),
  };
  const list = (from: Record<string, Buffer>) => Buffer.from(JSON.stringify({ schema: "pirate.web2-release-shipment/1",
    files: Object.fromEntries(Object.entries(from).map(([name, data]) => [name, { size: data.length, sha256: sha256(data) }])) }));
  const index = list(files), digest = sha256(index);

  const offered: Record<string, Buffer> = { ...files, "shipment.json": index };
  const asked: string[] = [];
  // How many bytes of image.tar each connection brings before it breaks.
  const line = { breaksAfter: [] as number[], redirect: "" };
  // The free space of the disk, if it is not the real one.
  const disk = { free: undefined as number | undefined };
  // Node can look localhost up differently to listen and to connect, so the test's
  // own connection uses the address. The downloader tries every address of the name.
  const server = createServer({ key: await readFile(join(base, "key")), cert: await readFile(join(base, "cert")) }, (request, reply) => {
    const name = request.url!.split("/").at(-1)!, body = offered[name];
    asked.push(name + (request.headers.range ? " " + request.headers.range : ""));
    // GitHub too answers with a redirect to its storage.
    if (request.url === `/release-${commit}/${name}`) return void reply.writeHead(302, { location: line.redirect || `/storage/${name}` }).end();
    if (!body || !request.url!.startsWith("/storage/")) return void reply.writeHead(404).end();
    const from = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
    reply.writeHead(from ? 206 : 200, { "content-length": body.length - from });
    const cut = name === "image.tar" ? line.breaksAfter.shift() : undefined;
    if (cut === undefined) return void reply.end(body.subarray(from));
    reply.write(body.subarray(from, from + cut), () => setTimeout(() => reply.destroy(), 50));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const stop = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  t.after(stop);

  const home = join(base, "downloads"), folder = join(home, commit);
  // Only the address, the folder and the waits differ from a server.
  const start = (code: string, args: string[]) => run(python, ["-I", "-B", "-c", `
import importlib.util, sys, time
from pathlib import Path
def load(name, path):
    s = importlib.util.spec_from_file_location(name, path); m = sys.modules[name] = importlib.util.module_from_spec(s); s.loader.exec_module(m); return m
linux, base, address, *args = sys.argv[1:]
time.sleep = lambda seconds: None
d = load("download", linux + "/web2-upgrade-host/download.py")
${disk.free === undefined ? "" : `d.shutil.disk_usage = lambda folder: type("Usage", (), {"free": ${disk.free}})`}
d.RELEASES, d.HOME = address + "/release-", Path(base) / "downloads"
${code}`, linux, base, `https://localhost:${port}`, ...args],
  { env: { PATH: "/usr/bin:/bin", SSL_CERT_FILE: join(base, "cert") } });
  const download = (...args: string[]) => start("sys.exit(d.main(args))", args.length ? args : [commit, digest]);
  const refused = (code: string, ...args: string[]) =>
    assert.rejects(download(...args), (error: { stderr: string }) => JSON.parse(error.stderr).error === code);
  return { base, home, folder, files, index, digest, offered, asked, line, disk, list, port, stop, start, download, refused };
}

test("a broken line goes on where it stopped, and a complete folder needs no network", async t => {
  const r = await publicRelease(t);
  r.line.breaksAfter = [1_200_000, 1_100_000];
  const { stdout } = await r.download();
  assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)!), { status: "release_ready", folder: r.folder, digest: r.digest });
  for (const [name, data] of Object.entries(r.offered)) assert(data.equals(await readFile(join(r.folder, name))), name);
  assert.equal((await readdir(r.folder)).length, 6);
  const starts = r.asked.filter(row => row.startsWith("image.tar")).map(row => Number(/bytes=(\d+)-/.exec(row)?.[1] ?? 0));
  assert.deepEqual(starts, starts.toSorted((a, b) => a - b), "no try starts again");
  assert(starts.at(-1)! >= 2_000_000, `the last try asked only for the rest: ${starts}`);

  await r.stop();
  await r.download();
});

test("a dead line ends the command, and a repeat keeps what is there", async t => {
  const r = await publicRelease(t);
  r.line.breaksAfter = [1_500_000, ...Array(8).fill(0)];
  await r.refused("download_interrupted");
  assert.deepEqual((await readdir(r.folder)).filter(name => name.startsWith("image")), ["image.tar.part"]);
  r.asked.length = 0;
  await r.download();
  assert(r.asked.every(row => row.startsWith("image.tar bytes=1")), r.asked.join());
});

test("a download never takes from the 2 GiB of the running site, and is refused before it begins", async t => {
  const r = await publicRelease(t), reserve = 2 * 1024 ** 3;
  r.disk.free = 1.5 * 1024 ** 3;
  await r.refused("disk_space_insufficient");
  assert.deepEqual(r.asked, [], "nothing was asked for");

  // Room for the small list, but not for the files that it names.
  r.disk.free = reserve + 1024 ** 2;
  await r.refused("disk_space_insufficient");
  assert.deepEqual([...new Set(r.asked)], ["shipment.json"]);

  r.disk.free = reserve + Object.values(r.files).reduce((sum, data) => sum + data.length, 0);
  await r.download();
  // A complete folder needs no more room.
  r.disk.free = 0;
  await r.download();
});

test("TLS and connection errors are tried again after a growing pause", async t => {
  const r = await publicRelease(t);
  // A bad network in front of the server. Each fault takes one connection.
  const faults = ["reset", "no TLS", "silence"];
  let damaged = false;
  const network = createTcpServer(client => {
    client.on("error", () => {});
    const fault = faults.shift();
    if (fault === "reset") return void client.resetAndDestroy();
    if (fault === "no TLS") return void client.end("not a TLS answer");
    if (fault === "silence") return;
    const server = connect(r.port, "127.0.0.1");
    server.on("error", () => client.destroy()).on("end", () => client.end());
    client.on("close", () => server.destroy());
    client.pipe(server);
    let passed = 0;
    server.on("data", data => {
      passed += data.length;
      // Only image.tar is this long. Two more faults follow the damaged byte.
      if (!damaged && passed > 1_500_000) {
        damaged = true;
        data[data.length - 1] ^= 1;
        faults.push("silence", "reset");
      }
      client.write(data);
    });
  }).listen(0, "localhost");
  t.after(() => network.close());
  await once(network, "listening");
  const { stdout } = await r.start(`
import json
pauses, d.WAIT = [], 1
time.sleep = pauses.append
d.RELEASES = f"https://localhost:{args.pop()}/release-"
code = d.main(args)
print(json.dumps(pauses))
sys.exit(code)`, [commit, r.digest, String((network.address() as AddressInfo).port)]);
  assert(damaged);
  // New bytes start the pauses again from the shortest.
  assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)!), [2, 4, 8, 1, 2, 4]);
  assert(r.files["image.tar"].equals(await readFile(join(r.folder, "image.tar"))));
});

test("whoever edits the public release cannot change what the server accepts", async t => {
  const r = await publicRelease(t), other = Buffer.from(r.files["image.tar"]);
  other[2_999_999] ^= 1;

  // One file, with the size that the list says.
  r.offered["image.tar"] = other;
  await r.refused("release_file_changed");
  r.offered["image.tar"] = Buffer.concat([r.files["image.tar"], Buffer.from("more")]);
  await r.refused("release_file_changed");
  assert(!(await readdir(r.folder)).includes("image.tar"));

  // Every file and the list, as a complete other release.
  await rm(r.folder, { recursive: true });
  r.offered["image.tar"] = other;
  r.offered["shipment.json"] = r.list({ ...r.files, "image.tar": other });
  r.asked.length = 0;
  await r.refused("release_digest_mismatch");
  assert(r.asked.every(row => row === "shipment.json"), "nothing else was fetched");
  assert.deepEqual(await readdir(r.folder), []);

  // A file that changed on the server's own disk is fetched again.
  r.offered["image.tar"] = r.files["image.tar"];
  r.offered["shipment.json"] = r.index;
  await r.download();
  await writeFile(join(r.folder, "image.tar"), other);
  await r.download();
  assert(r.files["image.tar"].equals(await readFile(join(r.folder, "image.tar"))));
  await r.refused("folder_has_another_release", commit, "0".repeat(64));
});

test("an unknown commit, plain HTTP and a shared folder are refused", async t => {
  const r = await publicRelease(t);
  await r.refused("usage", commit.slice(1), r.digest);
  await r.refused("release_not_found", "f".repeat(40), r.digest);
  r.line.redirect = "http://localhost/file";
  await r.refused("download_redirect_refused");
  r.line.redirect = "";
  await chmod(r.folder, 0o777);
  await r.refused("download_folder_unsafe");
  await chmod(r.folder, 0o755);
  await symlink(r.folder, join(r.base, "link"));
  await r.refused("download_folder_unsafe", commit, r.digest, join(r.base, "link"));
});

test("community-upgrade with a commit starts the program of that release", { skip: process.getuid!() !== 0 && "needs root, as in CI" }, async t => {
  const r = await publicRelease(t);
  await mkdir(join(r.base, "sbin"));
  const upgrade = (...args: string[]) => r.start(`
c = load("cli", linux + "/${cli}")
c.LIBRARY, c.COMMAND = Path(base) / "library", Path(base) / "sbin/community-upgrade"
sys.exit(c.main(args))`, args);
  const last = async (...args: string[]) => (await upgrade(...args)).stdout.trim().split("\n").at(-1);
  assert.equal(await last(commit, r.digest, "--check", "--site", "one"), `started ${r.folder} ${r.digest} --check --site one`);
  // The folder that is now there works by its name, without the network.
  await r.stop();
  assert.equal(await last(r.folder, r.digest), `started ${r.folder} ${r.digest}`);
  await assert.rejects(upgrade("e".repeat(40), r.digest), (error: { stderr: string }) => JSON.parse(error.stderr).error === "download_interrupted");
});
