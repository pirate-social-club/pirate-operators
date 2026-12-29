// The emitted units of private Live under the systemd of Ubuntu 24.04. Ways this can fail:
// 1. systemd ignores a line of the unit, and the program refuses for want of a namespace.
// 2. A capability, a group or root itself reaches the program.
// 3. The reader sees the site's inputs, or the author sees the site.
// 4. A stop hangs because the first process of a namespace ignores SIGTERM.
// 5. A start that failed stays behind in systemd.
// 6. The author refuses because it cannot even look at the masked release, below the folder that setup closes.
// 7. A program refuses, and its one line of reason reaches nobody.
// Both programs are the real isolation check, behind the real sockets and start lines.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, chown, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { authorUid, authorUnits, playbackUnits } from "../deploy/linux/private-live-service.ts";
import { authorPaths, authorStore } from "../deploy/linux/web2-live-release.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { copyAuthorFiles, listedAuthorFiles } from "./fixtures/private-live-author-copy.ts";

const run = promisify(execFile), system = "/run/systemd/system", id = "unit-test", proxy = "pirate-writer-proxy.service";
/** Python with the setup program loaded. */
const withSetup = async (code: string, argument: string) => (await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, subprocess, sys
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location("setup", "deploy/linux/web2-host-setup-cli.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
${code}`, argument], { cwd: join(import.meta.dirname, "..") })).stdout.trim();
const hosted = process.geteuid!() === 0 && process.env.HOME === "/home/runner" && existsSync(system);

test("systemd starts both programs of private Live isolated and without any right", {
  skip: !hosted && "It changes accounts and units, so it runs only on a hosted runner.", timeout: 90_000,
}, async t => {
  const base = "/var/lib/pirate-unit-test", runtime = "/run/pirate-unit-test", release = join(base, "releases/one"), state = join(base, "state");
  const stamp = "/var/lib/pirate-writer-setup", author = authorPaths(id), config = join(state, "private-playback/private-live.json");
  const made = [base, runtime, stamp, authorStore, author.root, dirname(author.config), author.control];
  for (const path of [...made, join(system, proxy)]) assert(!existsSync(path), path);
  const opt = (await stat("/opt")).mode;
  const names = ["pirate-live", "pirate-live-author"];
  t.after(async () => {
    await run("systemctl", ["stop", ...names.map(name => name + ".socket"), proxy]).catch(() => {});
    for (const name of names) for (const end of [".socket", "@.service"]) await rm(join(system, name + end), { force: true });
    await rm(join(system, proxy), { force: true });
    for (const path of made) await rm(path, { recursive: true, force: true });
    await chmod("/opt", opt);
    await run("systemctl", ["daemon-reload"]);
  });
  await chmod("/opt", 0o755);  // The runner's folder is open to everybody, and the author refuses that.
  for (const [name, uid] of [["pirate-unit-site", 1000], ["pirate-live-author", authorUid]] as const)
    await run("getent", ["passwd", String(uid)]).catch(() => run("useradd",
      ["--system", "--uid", String(uid), "--user-group", "--no-create-home", "--shell", "/usr/sbin/nologin", name]));

  const policy = { installationId: id, nativeRuntimeDirectory: runtime, target: { stateRoot: state,
    containers: [{ key: "application", user: "1000:1000", mounts: [{ source: author.control, target: author.control, readOnly: true }] }] }, graph: { releaseRoot: release },
    live: { enabled: true, paidOwner: "0x" + "1".repeat(40), privateWriter: {}, feedKeyFile: join(state, "inputs/feed") },
  } as unknown as Web2RuntimeBindingPolicy;
  const files: Record<string, string> = {};
  async function put(path: string, data: string, mode = 0o644, uid = 0) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data, { mode });
    await chown(path, uid, uid);
    return createHash("sha256").update(data).digest("hex");
  }
  // The release's own files. Only the first file of each process is another one.
  await mkdir(base);
  const listed = await listedAuthorFiles(join(base, "list"));
  // Setup's own function makes the folder above the release, so its rights here are the real ones.
  await withSetup(`
host = object.__new__(sys.modules["web2_host_setup_host"].Host)
sys.modules["web2_host_setup_record"].Record.directory(SimpleNamespace(h=host), sys.argv[1])
`, dirname(release));
  const above = await stat(dirname(release));
  assert.deepEqual([above.uid, above.gid, above.mode & 0o777], [1000, 1000, 0o700]);
  for (const [role, root, program] of [["reader", release, "service"], ["author", author.root, "author"]] as const) {
    await copyAuthorFiles(listed.release, root, listed.files);
    await put(join(root, `source/deploy/bee-writer/private-live-${program}.ts`), `
      import { readFile } from "node:fs/promises";
      import { Socket } from "node:net";
      import { isolated } from "../linux/private-live-installed.ts";
      const socket = new Socket({ fd: 0, readable: true, writable: true });
      try {
        await isolated(JSON.parse(await readFile(process.argv[2]!, "utf8")).policy, "${role}");
        const oom = (await readFile("/proc/self/oom_score_adj", "utf8")).trim();
        socket.write(JSON.stringify([process.getuid!(), process.getgid!(), process.getgroups!(), oom]) + "\\n");
        socket.on("data", () => { process.stderr.write("one fixed line\\n"); process.exit(1); });
      } catch (error) {
        socket.end(String((error as Error).stack) + "\\n", () => process.exit(1));
      }
    `);
  }
  // A copy here keeps the runner as its owner, and new folders in its /opt are open too. Setup writes both as root.
  await run("chown", ["-R", "0:0", dirname(author.root)]);
  await run("chmod", ["-R", "u=rwX,go=rX", dirname(author.root)]);
  for (const path of listed.files) {
    const file = join(author.root, path);
    files[path] = createHash("sha256").update(await readFile(file)).digest("hex");
  }
  await put(join(state, "inputs/feed"), "secret", 0o600, 1000);
  await put(join(stamp, "started-pirate-writer-proxy.json"), "{}", 0o600);
  await mkdir(authorStore);
  await mkdir(runtime, { mode: 0o700 });
  await chown(runtime, 1000, 1000);
  const settings = JSON.stringify({ policy, files, bootstrap: { files } });
  const units = { "pirate-live": playbackUnits(policy, await put(config, settings, 0o600, 1000)),
    "pirate-live-author": authorUnits(policy, await put(author.config, settings)) };
  for (const [name, pair] of Object.entries(units)) {
    await writeFile(join(system, name + ".socket"), pair.socket);
    await writeFile(join(system, name + "@.service"), pair.service);
  }
  await writeFile(join(system, proxy), "[Service]\nExecStart=/usr/bin/sleep infinity\n");
  await run("systemctl", ["daemon-reload"]);
  await run("systemctl", ["start", proxy, ...names.map(name => name + ".socket")]);
  t.diagnostic((await run("systemctl", ["--version"])).stdout.split("\n")[0]!);

  function ask(path: string) {
    const socket = connect(path);
    let text = "";
    socket.setTimeout(20_000, () => socket.destroy());
    const closed = new Promise<void>(resolve => socket.on("error", () => {}).once("close", () => resolve()));
    const answer = new Promise<string>(resolve => {
      socket.on("data", data => { text += data; if (text.includes("\n")) resolve(text); });
      void closed.then(() => resolve(text || "closed without an answer"));
    });
    return { socket, closed, answer };
  }
  // Setup asks this before the review. It uses the staged start lines, so it cannot drift from them.
  await t.test("setup accepts this server and refuses a start without the namespace", async () => {
    const check = `
part, pairs = sys.modules["web2_host_setup_private"], json.loads(sys.argv[1])
class Staged(part.PrivateLiveSteps):
    def __init__(self): self.h = SimpleNamespace(root=lambda argv, allow: (subprocess.run(argv).returncode, ""))
    def staged(self, name): return json.dumps(pairs[{row[1]: row[0] for row in part.UNITS}[name]])
try:
    Staged().private_start()
    print("starts")
except setup.Stop as stop:
    print(str(stop), stop.report["unit"])
`;
    const verdict = (text: string) => withSetup(check, text);
    const text = JSON.stringify(units);
    assert.equal(await verdict(text), "starts");
    const bare = text.replaceAll("/usr/bin/unshare --pid --fork --mount-proc ", "");
    assert.notEqual(bare, text);
    assert.equal(await verdict(bare), "private_live_unsupported pirate-live");
  });
  const left = async (name: string) => (await run("systemctl", ["list-units", "--all", "--plain", "--no-legend", name + "@*"])).stdout.trim();
  for (const [name, path, uid] of [["pirate-live", join(runtime, "private-live.sock"), 1000], ["pirate-live-author", author.socket, authorUid]] as const) {
    await t.test(name, async () => {
      const first = ask(path), answer = await first.answer;
      const journal = answer.startsWith("[") ? "" : (await run("journalctl", ["-b", "--no-pager", "-n", "30", "-u", name + "@*"])).stdout;
      assert.equal(answer, `[${uid},${uid},[${uid}],"900"]\n`, answer + journal);
      first.socket.write("fail");
      await first.closed;
      for (let i = 0; i < 50 && await left(name); i++) await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(await left(name), "", "a failed start stays behind");
      const said = async () => (await run("journalctl", ["-b", "--no-pager", "-o", "cat", "-u", name + "@*"])).stdout;
      for (let i = 0; i < 50 && !(await said()).includes("one fixed line\n"); i++) await new Promise(resolve => setTimeout(resolve, 100));
      assert.match(await said(), /^one fixed line$/m, "the program's reason is lost");
      const second = ask(path);
      assert.equal(await second.answer, `[${uid},${uid},[${uid}],"900"]\n`);
      // The unit stops with the writer's proxy, and the proxy waits for that. This program has no handler for the stop.
      const began = performance.now();
      await run("systemctl", ["stop", proxy]);
      assert(performance.now() - began < 10_000, "the proxy waits too long");
      await second.closed;
      await run("systemctl", ["start", proxy]);
    });
  }
});
