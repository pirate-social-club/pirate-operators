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
// The real service and the real program run in an own mount namespace, with an own
// /run and an own folder of units. As root, as in CI, the service is another account.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sshForwardingHint } from "../deploy/linux/operator-forwarding.ts";
import { allocateDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";
import { checkoutAccount } from "./fixtures/web2-shipment-root.ts";
import { pairBrowser } from "./fixtures/wizard-pairing.ts";

const INSIDE = "PIRATE_OWNER_LINK_ACCOUNT", SITE = "pairing-renewal"; // The site of the fixture service.
const program = fileURLToPath(new URL("../deploy/linux/web2-upgrade-host/open.py", import.meta.url));
const here = `/run/pirate-web2-open/${SITE}`;

process.umask(0o022);
if (process.env[INSIDE] === undefined) {
  test("root opens the owner's page of a running site, and nobody else does", { timeout: 120_000 }, async () => {
    const root = process.getuid!() === 0, account = root ? checkoutAccount() : null;
    const env: NodeJS.ProcessEnv = { ...process.env, [INSIDE]: JSON.stringify(account) };
    delete env.NODE_TEST_CONTEXT; // This run reports for itself.
    await promisify(execFile)("unshare", [root ? "-m" : "-rm", "sh", "-c",
      'mount -t tmpfs -o mode=755 none /run && mount -t tmpfs -o mode=755 none /etc/systemd/system && exec "$@"', "sh",
      process.execPath, fileURLToPath(import.meta.url)], { env, maxBuffer: 1 << 24 })
      .catch((error: { stdout: string; stderr: string }) => assert.fail(error.stdout + error.stderr));
  });
} else {
  test("inside", { timeout: 100_000 }, async (t) => {
    const account = JSON.parse(process.env[INSIDE]!) as { uid: number; gid: number } | null;
    const base = await realpath(await mkdtemp(join(account ? "/tmp" : tmpdir(), "web2-owner-link-")));
    t.after(() => rm(base, { recursive: true, force: true }));
    if (account) await chown(base, account.uid, account.gid);
    const [front, inner] = await allocateDistinctLoopbackPorts(2) as [number, number], origin = `http://127.0.0.1:${front}`;

    const service = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/pairing-renewal-service.ts", import.meta.url)),
      base, String(front), String(inner), "50"], { stdio: ["ignore", "ignore", "pipe", "ipc"], ...account });
    const exited = once(service, "exit");
    t.after(() => { if (service.exitCode === null) service.kill("SIGKILL"); });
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
    assert.equal(await pair("A".repeat(43)), 403);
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
    await refused("no request");
    await writeFile(request, body(third));
    assert.equal(await knock(), 200);
    assert.equal(await status("/"), 403, "a request that was used must not open the page again");
    assert.equal(await pair(third), 403);
    await writeFile(request, body(mine, "other-site"));
    await refused("another site");
    await writeFile(request, body(mine));
    await chmod(request, 0o666);
    await refused("a file that others can write");
    await chmod(request, 0o644);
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
      await chown(request, 0, 0);
      await chown(here, account.uid, account.gid);
      await refused("a folder of the service account");
      assert.equal((await open()).error, "directory_unsafe");
      await chown(here, 0, 0);
      // The service account cannot put a request there, nor read the link.
      await rm(request);
      for (const act of [`echo > ${request}`, `cat ${here}/owner-access.txt`])
        await assert.rejects(promisify(execFile)("sh", ["-c", act], account), /[Pp]ermission denied/);
      await writeFile(request, body(mine));
    }
    // The same file is accepted when nothing is wrong with it.
    assert.equal(await knock(), 200);
    assert.equal(typeof await pair(mine), "string");

    // Nothing that is not a success looks like one.
    assert.equal((await open("--site", "unknown")).error, "site_not_found");
    const older = createServer((_request, reply) => reply.writeHead(403).end('{"error":"operator_authorization_required"}')).listen(0, "127.0.0.1");
    await once(older, "listening");
    await writeFile(join(base, "older-profile.json"), JSON.stringify({ frontPort: (older.address() as AddressInfo).port }), { mode: 0o644 });
    await writeFile(join(base, "older.json"), JSON.stringify({ runtimeProfileFile: join(base, "older-profile.json") }), { mode: 0o644 });
    await unit(join(base, "older.json"));
    assert.equal((await open()).error, "version_cannot_open_the_page");
    older.close();
    await unit(join(base, "web2-local-installation.json"));
    service.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    assert.equal((await open()).error, "site_not_running");
    for (const code of codes) assert(!outputs.includes(code) && !journal.includes(code), "a code was printed");
  });
}
