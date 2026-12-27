// `community-open`: root gets a fresh link to the owner's page of a site that runs.
// Ways this can fail:
// 1. The command needs a restart, or works only once.
// 2. The code reaches an argument, an output, the journal or a file that others can read.
// 3. Somebody without root gets a link accepted: with an own file, with root's file in an own
//    folder, through a symbolic link, for another site, or with a request that was used before.
// 4. An earlier unused link still works.
// 5. Asking, or somebody who only looks at the page, disconnects the paired browser.
// 6. Two browsers are connected after the link was used.
// 7. A stopped site or an older version looks like a success.
// 8. Another program that took the port of a stopped site gets the owner's link.
// 9. Wrong codes from another account end a fresh link.
// 10. A question that was held up brings an earlier link back.
// 11. A killed command leaves a request that is accepted later.
// 12. The page of a refused code names the setup file, which only the first setup has.
// The real service and the real program run in an own mount namespace, with an own
// /run and an own folder of units. As root, as in CI, the service is another account
// in a real control group. An ordinary account gets a folder that looks like one.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sshForwardingHint } from "../deploy/linux/operator-forwarding.ts";
import { allocateDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";
import { checkoutAccount } from "./fixtures/web2-shipment-root.ts";
import { pairBrowser } from "./fixtures/wizard-pairing.ts";

const INSIDE = "PIRATE_OWNER_LINK_ACCOUNT", SITE = "pairing-renewal"; // The site of the fixture service.
const program = fileURLToPath(new URL("../deploy/linux/web2-upgrade-host/open.py", import.meta.url));
/** Listens in place of the service. It says what it can see of the request. */
const LISTENER = `const { createServer } = require("node:http"), { readFileSync, statSync } = require("node:fs");
const [how, port, request] = process.argv.slice(1);
const server = createServer((_, reply) => {
  const info = statSync(request);
  console.log(JSON.stringify([info.uid, info.gid, info.mode & 0o777]));
  if (how === "silent") return;
  if (how === "older") return reply.writeHead(403).end("{}");
  const { codeSha256 } = JSON.parse(readFileSync(request, "utf8"));
  if (how === "leaves") server.close();
  reply.end(JSON.stringify({ codeSha256, expiresAt: Date.now() + 1000 }));
}).listen(Number(port), "127.0.0.1", () => console.log("listening"));`;
const here = `/run/pirate-web2-open/${SITE}`;

process.umask(0o022);
if (process.env[INSIDE] === undefined) {
  test("root opens the owner's page of a running site, and nobody else does", { timeout: 120_000 }, async () => {
    const root = process.getuid!() === 0, account = root ? checkoutAccount() : null;
    const env: NodeJS.ProcessEnv = { ...process.env, [INSIDE]: JSON.stringify(account) };
    delete env.NODE_TEST_CONTEXT; // This run reports for itself.
    await promisify(execFile)("unshare", [root ? "-m" : "-rm", "sh", "-c",
      'mount -t tmpfs -o mode=755 none /run && mount -t tmpfs -o mode=755 none /etc/systemd/system && ' +
        (root ? "" : "mount -t tmpfs none /sys/fs/cgroup && ") + 'exec "$@"', "sh",
      process.execPath, fileURLToPath(import.meta.url)], { env, maxBuffer: 1 << 24 })
      .catch((error: { stdout: string; stderr: string }) => assert.fail(error.stdout + error.stderr));
  });
} else {
  test("inside", { timeout: 100_000 }, async (t) => {
    const account = JSON.parse(process.env[INSIDE]!) as { uid: number; gid: number } | null;
    const base = await realpath(await mkdtemp(join(account ? "/tmp" : tmpdir(), "web2-owner-link-")));
    t.after(() => rm(base, { recursive: true, force: true }));
    if (account) await chown(base, account.uid, account.gid);
    const [front, inner] = await allocateDistinctLoopbackPorts(2) as [number, number], origin = `http://localhost:${front}`;

    const service = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/pairing-renewal-service.ts", import.meta.url)),
      base, String(front), String(inner), "50"], { stdio: ["ignore", "ignore", "pipe", "ipc"], ...account });
    const exited = once(service, "exit");
    t.after(() => { if (service.exitCode === null) service.kill("SIGKILL"); });
    // Only systemd puts processes there. What is not in it is not the site.
    const group = `/sys/fs/cgroup/system.slice/pirate-web2-${SITE}.service`;
    await mkdir(group, { recursive: true });
    if (account) t.after(async () => {
      for (const end = performance.now() + 5_000; ; await new Promise((resolve) => setTimeout(resolve, 25)))
        try { return await rmdir(group); } catch (error) { if (performance.now() > end) throw error; }
    });
    const admit = (pid: number) => writeFile(join(group, "cgroup.procs"), `${pid}\n`);
    await admit(service.pid!);
    let journal = "";
    service.stderr!.setEncoding("utf8").on("data", (text) => { journal += text; });
    const status = async (path = "/", cookie = "") =>
      (await fetch(origin + path, { headers: { cookie } }).catch(() => null))?.status;
    for (const end = performance.now() + 20_000; await status() !== 200;) {
      assert(performance.now() < end && service.exitCode === null, "the service did not start: " + journal);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const user = (await promisify(execFile)("id", ["-un", String(account?.uid ?? 0)])).stdout.trim();
    const unit = (config: string) => writeFile(`/etc/systemd/system/pirate-web2-${SITE}.service`, [
      "[Service]", `User=${user}`,
      `ExecStart=/r/toolchain/node --import /r/loader.mjs /r/source/deploy/linux/web2-service-boot.ts ${config}`, ""].join("\n"));
    await unit(join(base, "web2-local-installation.json"));
    await writeFile(`/etc/systemd/system/pirate-web2-agent-${SITE}.service`, "");
    // An ordinary account's own namespace cannot change groups. Only that is left out there.
    const start = account ? [program] : ["-c", `import runpy, subprocess, sys
real = subprocess.run
subprocess.run = lambda *a, extra_groups=None, **o: real(*a, **o)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")`, program];
    let outputs = "";
    const open = async (...args: string[]) => {
      const done = await promisify(execFile)("/usr/bin/python3", ["-I", "-B", ...start, ...args],
        { env: { PATH: "/usr/bin:/bin", SUDO_USER: "operator", SSH_CONNECTION: "198.51.100.7 50000 203.0.113.9 2222" } })
        .catch((error: { stdout: string; stderr: string }) => error);
      outputs += done.stdout + done.stderr;
      return JSON.parse(done.stdout || done.stderr) as Record<string, string>;
    };
    const codes: string[] = [];
    const link = async (...args: string[]) => {
      const row = await open(...args);
      assert.equal(row.status, "owner_page_open", JSON.stringify(row));
      assert.equal(row.readThisFile, `${here}/owner-access.txt`);
      const info = await lstat(row.readThisFile), text = await readFile(row.readThisFile, "utf8");
      assert.deepEqual([info.uid, info.mode & 0o777], [0, 0o600]);
      const ssh = sshForwardingHint(front, { PIRATE_SSH_DESTINATION: "operator@203.0.113.9", PIRATE_SSH_PORT: "2222" }).command;
      assert.equal(row.ssh, ssh);
      assert(text.includes(`\n  ${ssh}\n`));
      const code = new RegExp(`^  ${origin}/#([A-Za-z0-9_-]{43})$`, "m").exec(text)![1]!;
      codes.push(code);
      assert.deepEqual((await readdir(here)).sort(), ["lock", "owner-access.txt"], "the request must not stay");
      return code;
    };
    const pair = async (code: string) => {
      const reply = await pairBrowser(origin, code);
      return reply.status === 303 ? reply.headers.get("set-cookie")!.split(";")[0]! : reply.status;
    };
    const page = "/?setup=linux-web2";

    /** What a browser shows, unlike fetch, which gets JSON. */
    const shown = (method: string, path: string, text = "") => new Promise<string>((resolve, reject) => {
      httpRequest(origin + path, { method, headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
        "sec-fetch-site": "same-origin", accept: "text/html", ...(text ? { origin } : {}) } }, (reply) => {
        let html = "";
        reply.setEncoding("utf8").on("data", (part) => { html += part; }).on("end", () => resolve(html));
      }).on("error", reject).end(text);
    });
    // The first code of a running site is shown nowhere, so only root can replace it.
    const move = (advance: number) => { service.send({ advance }); return once(service, "message"); };
    const day = 24 * 60 * 60_000;
    await move(day);
    const expired = await shown("GET", "/");
    assert.match(expired, /<h1>Code expired<\/h1>.*sudo community-open/);
    assert.doesNotMatch(expired, /setup file/);
    await move(-day);

    // As often as needed, without a restart. The earlier link ends.
    const first = await link(), second = await link("--site", SITE);
    assert.equal(await pair(first), 403);
    const browser = await pair(second) as string;
    assert.equal(await status(page, browser), 200);
    assert.equal(await status("/"), 403, "a used link must close the page for others");
    assert.equal(await pair(second), 403);

    // A paired browser stays connected until the link is used, whoever looks or guesses.
    const third = await link();
    assert.equal(await status("/"), 200);
    for (let guess = 0; guess < 25; guess++) assert.equal(await pair("A".repeat(43)), 403);
    assert.match(await shown("POST", "/pair", "code=" + "A".repeat(43)), /<h1>That code didn’t work<\/h1>/);
    assert.equal(await status("/"), 200, "wrong codes must not end the link");
    assert.equal(await status(page, browser), 200);
    assert.match(await (await fetch(origin + page, { headers: { cookie: browser } })).text(), /^\{\}$/, "its page is the Wizard, not the form");
    const other = await pair(third) as string;
    assert.equal(await status(page, other), 200);
    assert.equal(await status(page, browser), 403);

    // Only a new request that root alone can have written counts.
    const digest = (text: string) => createHash("sha256").update(Buffer.from(text, "base64url")).digest("hex");
    const mine = "B".repeat(42) + "A", request = join(here, "request.json");
    const body = (code: string, installationId = SITE) => JSON.stringify({ schema: "pirate.web2-owner-link/1", installationId, codeSha256: digest(code) });
    const knock = async () => (await fetch(origin + "/owner-link", { method: "POST" })).status;
    const refused = async (why: string) => {
      assert.equal(await knock(), 409, why);
      assert.equal(await status("/"), 403, why);
      assert.equal(await pair(mine), 403, why);
      assert.equal(await status(page, other), 200, why);
    };
    const put = async (text: string) => {
      await writeFile(request, text);
      await chown(request, 0, account?.gid ?? 0);
      await chmod(request, 0o640);
    };
    await refused("no request");
    await put(body(third));
    assert.equal(await knock(), 200);
    assert.equal(await status("/"), 403, "a request that was used must not open the page again");
    assert.equal(await pair(third), 403);
    await put(body(mine, "other-site"));
    await refused("another site");
    await put(body(mine));
    await chmod(request, 0o660);
    await refused("a file that others can write");
    await chmod(request, 0o644);
    await refused("a file that everybody can read");
    await chmod(request, 0o640);
    const old = Date.now() / 1000 - 61;
    await utimes(request, old, old);
    await refused("a request that a killed command left");
    await utimes(request, Date.now() / 1000, Date.now() / 1000);
    await chmod(here, 0o777);
    await refused("a folder that others can write");
    await chmod(here, 0o755);
    await rename(request, join(here, "elsewhere"));
    await symlink(join(here, "elsewhere"), request);
    await refused("a symbolic link");
    await rename(join(here, "elsewhere"), request);
    if (account) {
      await chown(request, account.uid, account.gid);
      await refused("a file of the service account");
      await chown(request, 0, account.gid);
      await chown(here, account.uid, account.gid);
      await refused("a folder of the service account");
      assert.equal((await open()).error, "directory_unsafe");
      await chown(here, 0, 0);
      // The service account cannot put a request there, nor read the link.
      await rm(request);
      for (const act of [`echo > ${request}`, `cat ${here}/owner-access.txt`])
        await assert.rejects(promisify(execFile)("sh", ["-c", act], account), /[Pp]ermission denied/);
      await put(body(mine));
    }
    // The same file is accepted when nothing is wrong with it.
    assert.equal(await knock(), 200);
    assert.equal(typeof await pair(mine), "string");

    // A question that was held up while root made a new link does not bring the earlier one back.
    const tell = (message: object) => { service.send(message); return once(service, "message"); };
    const earlier = "C".repeat(42) + "A";
    await put(body(earlier));
    await tell({ holdLease: true, letThrough: 1 });
    const waiting = once(service, "message"), late = knock();
    assert.deepEqual((await waiting)[0], { leaseWaiting: true });
    await tell({ holdLease: false });
    const newest = await link();
    await tell({ release: true });
    assert.equal(await late, 409);
    assert.equal(await pair(earlier), 403);
    assert.equal(typeof await pair(newest), "string");

    // Nothing that is not a success looks like one.
    assert.equal((await open("--site", "unknown")).error, "site_not_found");
    service.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    assert.equal((await open()).error, "site_not_running");
    // Other programs on the same port, with the account of the service.
    const listen = async (how: string, inUnit: boolean) => {
      const child = spawn(process.execPath, ["-e", LISTENER, how, String(front), request], { stdio: ["ignore", "pipe", "inherit"], ...account });
      t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
      const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
      assert.equal((await lines.next()).value, "listening");
      if (inUnit) await admit(child.pid!);
      const gone = once(child, "exit");
      return { asked: async () => JSON.parse((await lines.next()).value as string) as unknown,
        async end() { child.kill("SIGKILL"); await gone; } };
    };

    const earlierAccess = await readFile(join(here, "owner-access.txt"), "utf8");
    const thief = await listen("answers", false);
    assert.equal((await open()).error, "port_not_held_by_site");
    await thief.end();
    // It answers well, but no longer holds the port when the link would be written.
    const leaves = await listen("leaves", true);
    assert.equal((await open()).error, "site_not_running");
    assert.deepEqual(await leaves.asked(), [0, account?.gid ?? 0, 0o640], "only root and the service read the request");
    await leaves.end();
    const older = await listen("older", true);
    assert.equal((await open()).error, "version_cannot_open_the_page");
    await older.end();
    assert.equal(await readFile(join(here, "owner-access.txt"), "utf8"), earlierAccess);
    // A release with owner links but without localhost support returns only the original fields.
    const legacy = await listen("answers", true);
    assert.equal((await open()).status, "owner_page_open");
    const legacyAccess = await readFile(join(here, "owner-access.txt"), "utf8");
    assert(legacyAccess.includes("http://127.0.0.1:" + front + "/#"));
    await legacy.end();
    const before = await readFile(join(here, "owner-access.txt"), "utf8");
    const silent = await listen("silent", true);
    const killed = spawn("/usr/bin/python3", ["-I", "-B", ...start], { stdio: "ignore", env: { PATH: "/usr/bin:/bin" } });
    await silent.asked();
    killed.kill("SIGHUP");
    await once(killed, "exit");
    await silent.end();
    assert.deepEqual((await readdir(here)).sort(), ["lock", "owner-access.txt"], "a hangup must remove the request");
    assert.equal(await readFile(join(here, "owner-access.txt"), "utf8"), before, "no link without the site");
    for (const code of codes) assert(!outputs.includes(code) && !journal.includes(code), "a code was printed");
  });
}
