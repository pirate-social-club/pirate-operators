// The six release files must be enough. This packs the real operator source,
// packages and Node, copies only those six files to a folder without a
// checkout, and runs the setup program that they contain. Docker, systemd and
// the network check are simulated. No service or container starts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { appendFileSync, chmodSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { hash } from "../deploy/linux/backend-state.ts";
import { installationEntryPoints } from "../harness/linux-full-target/build-local-installation.ts";
import { hashText } from "../packages/community/common.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { h, hostServicesFixture, recognitionBinding, recognitionKey, recognitionProfileFor } from "./fixtures/web2-host-setup.ts";
import { provisionRuntime } from "./fixtures/web2-provision-runtime.ts";
import { packShippedRelease } from "./fixtures/web2-shipped-release.ts";
import { restoreWritable } from "./fixtures/web2-upgrade-installation.ts";

const run = promisify(execFile);
/** Optional timing file. Each line is written at once, so a run that times out
 * still shows the phase that had started and not ended. */
const timing = process.env.WEB2_HOST_SETUP_TIMING;
async function timed<T>(phase: string, action: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const note = (row: object) => timing && appendFileSync(timing, JSON.stringify({ at: new Date().toISOString(), scope: "test", phase, ...row }) + "\n");
  note({ event: "start" });
  let ok = false;
  try {
    const value = await action();
    ok = true;
    return value;
  } finally {
    note({ event: "end", ok, ms: Math.round(performance.now() - started) });
  }
}
const lines = (text: string) => text.trim().split("\n").filter(Boolean);

test("the six release files alone take a bare host to the attended Wizard", { timeout: 800_000,
  skip: process.getuid!() === 0 && "needs an ordinary service account" }, async t => {
  const base = await mkdtemp(join(tmpdir(), "h-"));
  const work = join(base, "build"), host = join(base, "host");
  let imports: Promise<unknown> = Promise.resolve();
  t.after(async () => {
    await imports.catch(() => undefined);
    await restoreWritable(base);
    await rm(base, { recursive: true, force: true });
  });
  for (const path of [work, host, join(host, "tmp"), join(host, "bin"), join(host, "download"), join(host, "home")]) await mkdir(path, { mode: 0o700 });
  const release = join(host, "opt/release"), state = join(host, "site");
  const { shipment, packed } = await timed("pack-release", () => packShippedRelease(work, release, join(state, "plans")));

  // Only these files cross to the host. No parent can supply a package.
  const names = (await readdir(shipment)).sort();
  assert.equal(names.length, 6);
  for (const name of names) await rename(join(shipment, name), join(host, "download", name));
  await rm(work, { recursive: true, force: true });
  for (let path = host; path !== "/"; path = dirname(path))
    assert.deepEqual((await readdir(join(path, "node_modules")).catch(() => [])).filter(name => !name.startsWith(".")), [], path);

  // The operator takes the setup program out of the verified archive.
  const program = join(host, "web2-host-setup-cli.py");
  const { stdout: code } = await run("/usr/bin/tar", ["-xOf", join(host, "download/release-primary.tar"),
    "release/source/deploy/linux/web2-host-setup-cli.py"], { encoding: "buffer" });
  assert.equal(hash(code), packed.setupSha256);
  await writeFile(program, code);
  // Its parts come from the same archive. It checks them itself.
  await run("/usr/bin/tar", ["-xf", join(host, "download/release-primary.tar"), "--strip-components=4", "-C", host,
    "release/source/deploy/linux/web2-host-setup"]);

  const runner = join(host, "bin/machine.py"), settings = join(host, "settings.json"), choices = join(host, "choices.json");
  await copyFile(join(import.meta.dirname, "fixtures/web2-host-setup-host.py"), runner);
  for (const name of ["docker", "caddy"]) await writeFile(join(host, "bin", name), name);
  const engine = createServer(peer => peer.destroy());
  await new Promise<void>(resolve => engine.listen(join(host, "docker.sock"), resolve));
  chmodSync(join(host, "docker.sock"), 0o660);
  t.after(() => new Promise(resolve => engine.close(resolve)));
  const machine = { root: host, runtime: await provisionRuntime(t), caddySha256: hash("caddy"), ...(timing ? { timing } : {}) };
  const communityKey = h("a"), site = "a.example";
  const chosen = { schema: "pirate.web2-host-setup/1", hostname: site, serverIpv4: "203.0.113.10", communityKey,
    shipment: { directory: join(host, "download"), sha256: packed.shipmentSha256 }, features: [], serviceUser: userInfo().username,
    caddy: join(host, "bin/caddy") };
  let seen = "", runs = 0;
  async function setup(change: object, args: string[] = [], stand: object = {}, from = program) {
    await writeFile(choices, JSON.stringify({ ...chosen, ...change }));
    await writeFile(settings, JSON.stringify({ ...machine, ...stand }));
    const done = await timed("setup-run-" + ++runs, () => run("/usr/bin/python3", ["-I", "-B", runner, settings, from, choices, ...args],
      { cwd: host, env: { HOME: join(host, "home"), PATH: "/usr/bin:/bin", TMPDIR: join(host, "tmp") } }))
      .then(o => ({ ...o, code: 0 }), (e: { stdout: string; stderr: string; code: number }) => e);
    seen += done.stdout + done.stderr;
    assert.equal(await readFile(join(host, "traceback.txt"), "utf8").catch(() => ""), "");
    const rows = lines(done.stdout);
    return { code: done.code, rows, error: done.stderr && JSON.parse(done.stderr), last: rows.length ? JSON.parse(rows.at(-1)!) : undefined,
      steps: rows.filter(r => r.startsWith('{"step"')).map(r => JSON.parse(r).step as string) };
  }

  // A changed program stops before Node or anything else from the release runs.
  const other = join(host, "other.py");
  await writeFile(other, code + "\n");
  assert.deepEqual((await setup({}, ["--without-comments"], {}, other)).error, { error: "setup_program_not_from_this_release" });
  // One failed step leaves the finished ones alone, and the same command continues.
  const broken = await setup({}, [], { fail: "image.tar" });
  assert.deepEqual(broken.error, { error: "injected_failure" });
  const waiting = await setup({});
  assert.equal(waiting.code, 3, JSON.stringify(waiting.error));
  assert.equal(waiting.last.status, "awaiting_services");
  assert.deepEqual(waiting.steps.filter(s => broken.steps.includes(s)), ["image"]);
  // Everything that needs no service, including the import, is already done.
  assert((await lstat(join(release, "toolchain/node"))).isFile());
  assert.equal(waiting.last.public.communityId, directoryInstanceId(6343, communityKey));

  // Each shipped entry point loads from the installed files, while setup goes on.
  imports = Promise.all(installationEntryPoints("web2-first-song/1").map(entry => run(join(release, "toolchain/node"),
    entry.importArgs(release, "toolchain/node_modules/tsx/dist/loader.mjs"), { cwd: host, env: { HOME: join(host, "home"), TMPDIR: join(host, "tmp") } })));
  imports.catch(() => undefined);

  const services = join(host, "services.json");
  const published = await hostServicesFixture(waiting.last.public.communityId as Hex, []);
  await writeFile(services, JSON.stringify(published));
  const binding = join(host, "binding.json"), credentials = join(host, "recognition-key.json");
  await writeFile(binding, JSON.stringify(recognitionBinding()));
  const giveKey = (mode = 0o600) => writeFile(credentials,
    JSON.stringify({ accessKey: recognitionKey, host: recognitionBinding().identifyHost }), { mode });
  const keyGone = () => assert.rejects(lstat(credentials), { code: "ENOENT" });
  const complete = { services: { file: services, sha256: hash(await readFile(services)) }, recognition: { binding, credentials } };
  assert.deepEqual((await setup({ services: { ...complete.services, sha256: "0".repeat(64) } })).error, { error: "services_digest_mismatch" });
  assert.deepEqual((await setup({ ...complete, hostname: "b.example" })).code, 1);
  await rm(join(host, "s/b-example"), { recursive: true, force: true });
  assert.deepEqual((await setup({ ...complete, communityKey: h("b") })).error, { error: "choices_changed" });

  // Nothing is prepared or signed until the provider key matches the profile.
  const journal = join(host, "s/a-example/steps.json");
  const again = { recognitionKey: "Every run removes recognition-key.json, also one that stops. The server removes it too when the last login of the account that sent it ends, so keep one open. Send the key again, then run setup again." };
  const unsigned = async () => {
    const done = JSON.parse(await readFile(journal, "utf8"));
    for (const step of ["recognition", "attempts", "prepare", "signed"]) assert(!(step in done), step);
    assert.deepEqual(await readdir(join(host, "k/a-example/signed")), []);
  };
  const unchecked = await setup({ services: complete.services });
  assert.deepEqual([unchecked.code, unchecked.last], [3, { status: "awaiting_recognition_check", ...again }]);
  await unsigned();
  await giveKey(0o640);
  assert.deepEqual((await setup(complete)).error, { error: "recognition_credentials_not_private", ...again });
  await keyGone();
  // The digest of the key alone, in an otherwise consistent set of files.
  const raw = recognitionBinding({ accessKeySha256: hashText(recognitionKey) });
  const rawFiles = { services: join(host, "raw-services.json"), binding: join(host, "raw-binding.json") };
  await writeFile(rawFiles.services, JSON.stringify({ ...published, recognition: recognitionProfileFor(raw) }));
  await writeFile(rawFiles.binding, JSON.stringify(raw));
  const refusal = (reason: string) => ({ error: "command_failed", command: "web2-host-compose-cli.ts", exit: 1, reason, ...again });
  const rawServices = { file: rawFiles.services, sha256: hash(await readFile(rawFiles.services)) };
  await giveKey();
  assert.deepEqual((await setup({ services: rawServices, recognition: { binding: rawFiles.binding, credentials } })).error,
    refusal("host_setup_recognition_access_key_raw_sha256"));
  await keyGone();
  await unsigned();
  // A correct binding does not excuse a profile that names another one.
  await giveKey();
  assert.deepEqual((await setup({ services: rawServices, recognition: { binding, credentials } })).error,
    refusal("host_setup_recognition_profile_mismatch"));
  await unsigned();

  await giveKey();
  const review = await setup(complete);
  // The result is recorded, so the later runs work without the key.
  await keyGone();
  assert.equal(review.code, 3, JSON.stringify(review.error));
  assert.equal(review.last.status, "awaiting_review");
  const { commitment } = review.last;
  const shown = JSON.parse(review.rows.slice(review.rows.indexOf("{"), -1).join("\n")).recognition;
  assert.equal(shown.accessKeySha256, recognitionBinding().accessKeySha256);
  assert.equal(shown.identifyHostChecked, true);
  assert.deepEqual((await setup(complete, ["--approve", "0".repeat(64)])).error, { error: "approved_commitment_mismatch" });
  await assert.rejects(lstat(join(host, "k/a-example/signed/bootstrap.json")), { code: "ENOENT" });

  // The stock check accepts only units in the real system folder, so a staged
  // test must stop here, with that as the only reason.
  const staged = await setup(complete, ["--approve", commitment]);
  assert.deepEqual(staged.error, { error: "host_not_ready", reasons: ["systemd_unit_staged_only"] });
  // The first command checks the installed release for all that follow. Only the key agent checks again, for itself.
  const checks = async () => lines(await readFile(join(host, "s/a-example/timing-parts.jsonl"), "utf8"))
    .map(row => JSON.parse(row) as { step: string; command: string; part: string }).filter(row => row.part === "tree_check").map(row => [row.step, row.command]);
  const during = (await checks()).filter(([step]) => ["signed", "temporary_agent", "provisioned", "agent_unit", "units", "ready"].includes(step!));
  assert.deepEqual(during, [["signed", "web2-host-issuer-cli.ts"], ["temporary_agent", "web2-host-agent-cli.ts"]]);
  // A continued setup has nothing to rely on, so its first command checks again.
  const earlier = (await checks()).length;
  assert.deepEqual((await setup(complete, ["--approve", commitment])).error, staged.error);
  assert.deepEqual((await checks()).slice(earlier), [["ready", "web2-host-provision-cli.ts"]]);
  // That check refuses a changed file.
  const changed = join(release, "asset-index.json"), kept = await readFile(changed), mode = (await lstat(changed)).mode & 0o7777;
  chmodSync(changed, 0o600);
  await writeFile(changed, Buffer.concat([kept, Buffer.from("\n")]));
  chmodSync(changed, mode);
  const altered = await setup(complete, ["--approve", commitment]);
  assert.deepEqual([altered.error.error, altered.error.command], ["command_failed", "web2-host-provision-cli.ts"]);
  chmodSync(changed, 0o600);
  await writeFile(changed, kept);
  chmodSync(changed, mode);
  await writeFile(journal + ".new", JSON.stringify({ ...JSON.parse(await readFile(journal, "utf8")), ready: true }), { mode: 0o600 });
  await rename(journal + ".new", journal);
  // Registration gives the publisher no gas, so an unfunded one stops here.
  const unfunded = await setup(complete);
  assert.equal(unfunded.last.status, "awaiting_funding");
  assert.equal(unfunded.last.accounts[0].address, waiting.last.public.addresses.publisher);
  const opened = (await setup(complete, [], { funded: true })).last;
  assert.equal(opened.status, "attended_wizard_ready");
  const attended = JSON.parse(await readFile(join(host, "attended.json"), "utf8")) as string[];
  assert(attended.includes("--property=StandardOutput=file:" + opened.output) && !attended.includes("--pty"));
  assert(!seen.includes("A".repeat(43)));
  await timed("entrypoint-imports", () => imports);
  assert.deepEqual(await readdir(join(host, "home")), []);
  for (const folder of [state, join(host, "s/a-example")])
    assert.deepEqual((await readdir(folder)).filter(name => name.startsWith(".")), [], folder);
  assert.deepEqual(attended.slice(-5), [join(release, "toolchain/node"), "--import",
    join(release, "toolchain/node_modules/tsx/dist/loader.mjs"), join(release, "source/deploy/linux/web2-service-boot.ts"),
    join(state, "service/web2-local-installation.json")]);
  assert((await lstat(attended.at(-1)!)).isFile());

  // No key, token or credential reached the output, an argument or the record.
  const commands = await readFile(join(host, "commands.jsonl"), "utf8");
  assert(!commands.includes("retained-dependencies") && !commands.includes('"start", "pirate-web2-a-example.service"'));
  const visible = seen + commands + await readFile(journal, "utf8");
  assert(!visible.includes(recognitionKey) && !visible.includes(recognitionBinding().projectId));
  await assert.rejects(run("/usr/bin/grep", ["-rlF", recognitionKey, state, join(host, "s"), join(host, "k")]), { code: 1, stdout: "" });
  assert(!(await readdir(join(host, "s/a-example/requests"))).includes("recognition-binding.json"));
  for (const folder of [join(state, "inputs"), join(host, "k/a-example/roles"), join(host, "k/a-example/issuer")])
    for (const name of await readdir(folder)) {
      const bytes = await readFile(join(folder, name));
      if (!/\.(hex|bin|der|key|txt)$/.test(name) || name === "server.key") continue;
      for (const form of [bytes.toString("latin1").replace(/^0x/, ""), bytes.toString("hex"), bytes.toString("base64")])
        assert(!visible.includes(form), name);
    }
});
